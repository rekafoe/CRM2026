import { Request, Response } from 'express'
import { getDb } from '../../../config/database'
import { AuthenticatedRequest } from '../../../middleware'
import { hasColumn, getTableColumns } from '../../../utils/tableSchemaCache'
import { Item } from '../../../models'
import { itemRowSelect, mapItemRowToItem } from '../../../models/mappers/itemMapper'
import { EarningsService } from '../../../services/earningsService'
import { isArbitraryCalculatorItem } from '../../../services/earningsOperatorPercent'
import { getCustomCalculatorOperatorPercent } from '../../../services/customCalculatorPercentSettings'
import { UnifiedWarehouseService } from '../../warehouse/services/unifiedWarehouseService'
import { MaterialTransactionService } from '../../warehouse/services/materialTransactionService'
import { computeClicks } from '../../../utils/printing'
import { isWaitingStatusId } from '../../../utils/orderStatusCatalog'
import { logger } from '../../../utils/logger'
import { OrderPricingService } from '../services/orderPricingService'
import { OrderRepository } from '../../../repositories/orderRepository'
import { computeItemLineTotal, computeOrderAmounts, parseMoneyInput } from '../../../utils/orderAmounts'
import { shouldAutoFillCashPrepayment } from '../../../utils/legalOrderPrepayment'
import { UserInboxNotificationService } from '../../../services/userInboxNotificationService'
import { buildReplacedItemParams } from '../services/replaceOrderItemParams'
import { orderParamsDeclareUvPrintWithoutMaterial } from '../../pricing/uvPrintWithoutMaterial'
import { websiteWaitingItemDeleteBlock } from '../services/websiteWaitingItemDelete'
import { shouldShrinkPrepaymentOnItemDelete } from '../services/websiteWaitingItemDeletePolicy'
import { LegalDiscountOrderService } from '../../legal-discounts/legalDiscountOrderService'

function isMeterUnit(unitRaw: unknown): boolean {
  const unit = String(unitRaw || '').trim().toLowerCase();
  return unit === 'м' || unit === 'пог.м' || unit === 'пог. м' || unit.includes('метр');
}

type MaterialShortageItem = {
  materialId: number
  name: string
  available: number
  required: number
}

async function reserveComponentsForOrder(
  db: Awaited<ReturnType<typeof getDb>>,
  orderId: number,
  components: Array<{ materialId: number; qtyPerItem: number }>,
  quantity: number,
): Promise<{
  components: Array<{ materialId: number; qtyPerItem: number; reservationId?: number }>
  shortages: MaterialShortageItem[]
}> {
  if (components.length === 0) return { components: [], shortages: [] }
  const ids = components
    .map((component) => Number(component.materialId))
    .filter((id) => Number.isFinite(id) && id > 0)
  const rows = ids.length
    ? await db.all<Array<{ id: number; quantity: number; name: string; unit?: string | null }>>(
        `SELECT id, quantity, name, unit FROM materials WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids,
      )
    : []
  const byId = new Map(rows.map((row) => [Number(row.id), row]))
  const now = new Date().toISOString()
  const reserved: Array<{ materialId: number; qtyPerItem: number; reservationId?: number }> = []
  const shortages: MaterialShortageItem[] = []
  for (const component of components) {
    const materialId = Number(component.materialId)
    const qtyPerItem = Number(component.qtyPerItem) || 0
    const material = byId.get(materialId)
    if (!material) {
      const error = new Error(`Материал с ID ${materialId} не найден`)
      ;(error as any).status = 400
      throw error
    }
    const neededQty = computeRequiredQuantityForReservation(qtyPerItem, quantity, material.unit)
    if (neededQty <= 0) {
      reserved.push({ materialId, qtyPerItem })
      continue
    }
    const existing = await db.get<{ reserved: number }>(
      `SELECT COALESCE(SUM(quantity_reserved), 0) as reserved
         FROM material_reservations
        WHERE material_id = ? AND status = 'active'
          AND (expires_at IS NULL OR expires_at > ?)`,
      [materialId, now],
    )
    const available = Number(material.quantity) - Number(existing?.reserved || 0)
    if (available < neededQty) {
      shortages.push({
        materialId,
        name: material.name,
        available: Math.round(available * 100) / 100,
        required: neededQty,
      })
      reserved.push({ materialId, qtyPerItem })
      continue
    }
    const expiresAt = new Date()
    expiresAt.setHours(expiresAt.getHours() + 24)
    const inserted = await db.run(
      `INSERT INTO material_reservations
        (material_id, order_id, quantity_reserved, status, notes, expires_at)
       VALUES (?, ?, ?, 'active', ?, ?)`,
      materialId,
      orderId,
      neededQty,
      'reserve for order item replace',
      expiresAt.toISOString(),
    )
    reserved.push({ materialId, qtyPerItem, reservationId: inserted.lastID || undefined })
  }
  return { components: reserved, shortages }
}

function computeRequiredQuantityForReservation(
  qtyPerItemRaw: unknown,
  orderQtyRaw: unknown,
  unitRaw?: unknown
): number {
  const qtyPerItem = Math.max(0, Number(qtyPerItemRaw) || 0);
  const orderQty = Math.max(1, Number(orderQtyRaw) || 1);
  const total = qtyPerItem * orderQty;
  if (isMeterUnit(unitRaw)) {
    return Math.round(total * 100) / 100;
  }
  return Math.ceil(total);
}

export class OrderItemController {
  static async addItem(req: Request, res: Response) {
    try {
      const orderId = Number(req.params.id)
      const rawAddBody = req.body as Record<string, unknown>
      const printerIdAdd = rawAddBody?.printerId ?? rawAddBody?.printer_id
      const paramsRaw = rawAddBody?.params
      const paramsObjForTotal =
        paramsRaw != null && typeof paramsRaw === 'object' && !Array.isArray(paramsRaw)
          ? (paramsRaw as Record<string, unknown>)
          : null
      const totalCostFromClient = parseMoneyInput(rawAddBody?.totalCost)
        ?? (paramsObjForTotal ? parseMoneyInput(paramsObjForTotal.storedTotalCost) : null)
      const { type, params, price, quantity = 1, sides = 1, sheets = 0, waste = 0, components } = rawAddBody as {
        type: string
        params: { description: string }
        price: number
        quantity?: number
        printerId?: number
        printer_id?: number
        sides?: number
        sheets?: number
        waste?: number
        components?: Array<{ materialId: number; qtyPerItem: number }>
      }
      // Итог и цена считаются на бэкенде: при переданном totalCost округляем и выводим price и storedTotalCost
      const qtyForPrice = Math.max(1, Number(quantity) || 1)
      const effectiveTotal = totalCostFromClient
      const priceToStore = effectiveTotal != null ? effectiveTotal / qtyForPrice : Number(price)
      const printerId = printerIdAdd !== undefined && printerIdAdd !== null && printerIdAdd !== ''
        ? Number(printerIdAdd)
        : undefined
      const authUser = (req as AuthenticatedRequest).user as { id: number } | undefined
      
      //  Детальное логирование входящих данных для отладки
      logger.info('[addItem] Входящие данные', {
        orderId,
        type,
        price,
        quantity,
        hasParams: !!params,
        paramsKeys: params ? Object.keys(params) : [],
        paramsType: typeof params,
        hasComponents: Array.isArray(components),
        componentsCount: Array.isArray(components) ? components.length : 0,
        bodyKeys: Object.keys(req.body || {})
      })

      const db = await getDb()
      const orderRow = await db.get<{ status: number }>('SELECT status FROM orders WHERE id = ?', orderId)
      if (!orderRow) {
        res.status(404).json({ message: 'Заказ не найден' })
        return
      }
      const orderStatus = Number(orderRow.status)
      const skipPresetLookup =
        paramsObjForTotal?.customProduct === true ||
        paramsObjForTotal?.postprintProduct === true ||
        paramsObjForTotal?.plotterBareProduct === true ||
        orderParamsDeclareUvPrintWithoutMaterial(paramsObjForTotal)
      let needed = [] as Array<{ materialId: number; qtyPerItem: number; quantity: number; min_quantity: number | null; unit?: string | null }>
      if (Array.isArray(components) && components.length > 0) {
        const ids = components.map(c => Number(c.materialId)).filter(Boolean)
        if (ids.length) {
          const placeholders = ids.map(() => '?').join(',')
          const rows = await db.all<any>(`SELECT id as materialId, quantity, min_quantity, unit FROM materials WHERE id IN (${placeholders})`, ...ids)
          const byId: Record<number, { quantity: number; min_quantity: number | null; unit?: string | null }> = {}
          for (const r of rows) {
            byId[Number(r.materialId)] = {
              quantity: Number(r.quantity),
              min_quantity: r.min_quantity == null ? null : Number(r.min_quantity),
              unit: r.unit ?? null,
            }
          }
          needed = components.map(c => ({
            materialId: Number(c.materialId),
            qtyPerItem: Number(c.qtyPerItem),
            quantity: byId[Number(c.materialId)]?.quantity ?? 0,
            min_quantity: byId[Number(c.materialId)]?.min_quantity ?? null,
            unit: byId[Number(c.materialId)]?.unit ?? null,
          }))
        }
      } else if (!skipPresetLookup && params?.description && type) {
        needed = (await db.all<{
          materialId: number
          qtyPerItem: number
          quantity: number
          min_quantity: number | null
          unit?: string | null
        }>(
          `SELECT pm.materialId, pm.qtyPerItem, m.quantity, m.min_quantity as min_quantity, m.unit
             FROM product_materials pm
             JOIN materials m ON m.id = pm.materialId
             WHERE pm.presetCategory = ? AND pm.presetDescription = ?`,
          type,
          params.description
        )) as unknown as Array<{ materialId: number; qtyPerItem: number; quantity: number; min_quantity: number | null; unit?: string | null }>
      }

      // Транзакция: резервирование материалов и вставка позиции
      await db.run('BEGIN')
      try {
        const reservationsPayload = needed.map(n => ({
          material_id: n.materialId,
          quantity: computeRequiredQuantityForReservation(n.qtyPerItem, quantity, n.unit),
          order_id: orderId,
          reason: 'reserve for order add item'
        }))

        // Если материалов не требуется (нет пресетов/компонентов) — пропускаем резервирование
        // Резервируем материалы внутри текущей транзакции
        let reservations: any[] = []
        const materialShortages: MaterialShortageItem[] = []
        if (reservationsPayload.length > 0) {
          // Резервируем материалы напрямую в БД, без отдельной транзакции
          for (const payload of reservationsPayload) {
            // Проверяем доступность
            const material = await db.get<{ quantity: number; name: string }>(
              'SELECT quantity, name FROM materials WHERE id = ?',
              [payload.material_id]
            )
            
            if (!material) {
              throw new Error(`Материал с ID ${payload.material_id} не найден`)
            }
            
            // Проверяем резервы
            const now = new Date().toISOString()
            const existing = await db.get<{ reserved: number }>(`
              SELECT COALESCE(SUM(quantity_reserved), 0) as reserved
              FROM material_reservations 
              WHERE material_id = ? AND status = 'active' 
                AND (expires_at IS NULL OR expires_at > ?)
            `, [payload.material_id, now])
            
            const reserved = existing?.reserved || 0
            const available = material.quantity - reserved
            
            if (available < payload.quantity) {
              materialShortages.push({
                materialId: payload.material_id,
                name: material.name,
                available: Math.round(available * 100) / 100,
                required: payload.quantity,
              })
              continue
            }
            
            // Создаем резерв
            const expiresAt = new Date()
            expiresAt.setHours(expiresAt.getHours() + 24)
            
            const result = await db.run(`
              INSERT INTO material_reservations 
              (material_id, order_id, quantity_reserved, status, notes, expires_at)
              VALUES (?, ?, ?, 'active', ?, ?)
            `, 
              payload.material_id,
              payload.order_id || null,
              payload.quantity,
              payload.reason || 'Резерв для заказа',
              expiresAt.toISOString()
            )
            
            reservations.push({
              id: result.lastID || 0,
              material_id: payload.material_id,
              order_id: payload.order_id,
              quantity: payload.quantity,
              status: 'reserved',
              created_at: new Date().toISOString(),
              expires_at: expiresAt.toISOString(),
              reason: payload.reason
            })
          }
        }

        const clicks = computeClicks(sheets, sides)
        
        //  Безопасная сериализация params с обработкой циклических ссылок и несериализуемых данных
        let paramsJson: string
        try {
          //  Очищаем params от потенциально проблемных полей перед сериализацией
          const cleanParams: any = {}
          if (params) {
            for (const [key, value] of Object.entries(params)) {
              // Пропускаем функции и undefined
              if (typeof value === 'function' || value === undefined) {
                continue
              }
              // Пропускаем циклические ссылки (проверяем через try-catch при сериализации)
              try {
                JSON.stringify(value)
                cleanParams[key] = value
              } catch (e) {
                logger.warn(`[addItem] Пропускаем поле ${key} из-за проблем с сериализацией`, {
                  key,
                  valueType: typeof value,
                  error: (e as Error).message
                })
              }
            }
          }
          
          const arbitraryCalculator = isArbitraryCalculatorItem(cleanParams, type)
          const customOperatorPercent = arbitraryCalculator
            ? await getCustomCalculatorOperatorPercent(db)
            : 0
          const paramsToSave = {
            ...cleanParams,
            ...(arbitraryCalculator
              ? {
                  customProduct: true,
                  productType: 'custom',
                  operator_percent: customOperatorPercent,
                  productId: null,
                }
              : {}),
            ...(effectiveTotal != null
              ? { storedTotalCost: effectiveTotal, priceLockedByCalculator: true }
              : {}),
            ...(materialShortages.length > 0 ? { materialShortage: { items: materialShortages } } : {}),
            components: Array.isArray(components)
              ? components.map((c) => {
                  const r = reservations.find((rr) => rr.material_id === Number(c.materialId))
                  return { materialId: Number(c.materialId), qtyPerItem: Number(c.qtyPerItem), reservationId: r?.id }
                })
              : undefined
          }
          
          // Удаляем undefined значения и функции для безопасной сериализации
          const seen = new WeakSet()
          paramsJson = JSON.stringify(paramsToSave, (key, value) => {
            // Пропускаем функции и undefined
            if (typeof value === 'function' || value === undefined) {
              return null
            }
            // Обрабатываем циклические ссылки
            if (typeof value === 'object' && value !== null) {
              if (seen.has(value)) {
                return '[Circular]'
              }
              seen.add(value)
            }
            return value
          })
          
          logger.info('[addItem] params успешно сериализованы', {
            paramsJsonLength: paramsJson.length,
            hasComponents: Array.isArray(paramsToSave.components),
            componentsCount: Array.isArray(paramsToSave.components) ? paramsToSave.components.length : 0
          })
        } catch (serializeError: any) {
          logger.error('[addItem] Ошибка сериализации params', {
            error: serializeError,
            message: serializeError?.message,
            stack: serializeError?.stack,
            paramsKeys: params ? Object.keys(params) : [],
            paramsType: typeof params
          })
          // Fallback: сохраняем только базовые поля
          paramsJson = JSON.stringify({
            description: params?.description || type,
            ...(effectiveTotal != null
              ? { storedTotalCost: effectiveTotal, priceLockedByCalculator: true }
              : {}),
            ...(materialShortages.length > 0 ? { materialShortage: { items: materialShortages } } : {}),
            components: Array.isArray(components)
              ? components.map((c) => {
                  const r = reservations.find((rr) => rr.material_id === Number(c.materialId))
                  return { materialId: Number(c.materialId), qtyPerItem: Number(c.qtyPerItem), reservationId: r?.id }
                })
              : undefined
          })
        }
        
        logger.info('[addItem] Вставляем позицию в БД', {
          orderId,
          type,
          price: priceToStore,
          quantity: Math.max(1, Number(quantity) || 1),
          paramsJsonLength: paramsJson.length
        })

        let hasExecutorUserId = false
        let hasOrderResponsible = false
        try {
          hasExecutorUserId = await hasColumn('items', 'executor_user_id')
          hasOrderResponsible = await hasColumn('orders', 'responsible_user_id')
        } catch { /* ignore */ }
        let defaultExecutor: number | null = null
        if (hasExecutorUserId) {
          const sel = hasOrderResponsible ? 'responsible_user_id, userId' : 'userId'
          const orderRow = await db.get<any>(`SELECT ${sel} FROM orders WHERE id = ?`, [orderId])
          defaultExecutor = (hasOrderResponsible ? orderRow?.responsible_user_id : null) ?? orderRow?.userId ?? null
        }

        const storedType = isArbitraryCalculatorItem(params, type) ? 'custom' : type
        const insertItem = await db.run(
          hasExecutorUserId
            ? 'INSERT INTO items (orderId, type, params, price, quantity, printerId, sides, sheets, waste, clicks, executor_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            : 'INSERT INTO items (orderId, type, params, price, quantity, printerId, sides, sheets, waste, clicks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          hasExecutorUserId
            ? [orderId, storedType, paramsJson, priceToStore, Math.max(1, Number(quantity) || 1), printerId || null, Math.max(1, Number(sides) || 1), Math.max(0, Number(sheets) || 0), Math.max(0, Number(waste) || 0), clicks, defaultExecutor]
            : [orderId, storedType, paramsJson, priceToStore, Math.max(1, Number(quantity) || 1), printerId || null, Math.max(1, Number(sides) || 1), Math.max(0, Number(sheets) || 0), Math.max(0, Number(waste) || 0), clicks]
        )
        const itemId = insertItem.lastID!

        //  Пересчёт предоплаты при изменении итога: первая позиция или синк при offline
        const qty = Math.max(1, Number(quantity) || 1)
        let hasPaymentChannel = false
        try {
          hasPaymentChannel = await hasColumn('orders', 'payment_channel')
        } catch {
          hasPaymentChannel = false
        }
        const channelSelect = hasPaymentChannel ? 'o.payment_channel' : 'NULL as payment_channel'
        const paymentRow = await db.get<{
          prepaymentAmount?: number | null
          prepaymentStatus?: string | null
          paymentMethod?: string | null
          discount_percent?: number | null
          payment_channel?: string | null
          customer_type?: string | null
        }>(
          `SELECT o.prepaymentAmount, o.prepaymentStatus, o.paymentMethod, COALESCE(o.discount_percent, 0) as discount_percent,
                  ${channelSelect}, c.type as customer_type
           FROM orders o
           LEFT JOIN customers c ON c.id = o.customer_id
           WHERE o.id = ?`,
          [orderId]
        )
        const itemsAfterAdd = await OrderRepository.getItemsByOrderId(orderId)
        const newAmounts = computeOrderAmounts({
          items: itemsAfterAdd,
          discount_percent: paymentRow?.discount_percent ?? 0,
          prepaymentAmount: paymentRow?.prepaymentAmount,
        })
        const addedLine = computeItemLineTotal({
          price: priceToStore,
          quantity: qty,
          params:
            effectiveTotal != null
              ? { storedTotalCost: effectiveTotal }
              : (params as { storedTotalCost?: number } | undefined),
        })
        const oldSubtotal = Math.max(0, newAmounts.subtotal - addedLine)
        const pct = Number(paymentRow?.discount_percent || 0) / 100
        const oldTotal = Math.round(oldSubtotal * (1 - pct) * 100) / 100
        const newTotal = newAmounts.totalAmount
        const shouldSetPrepayment = shouldAutoFillCashPrepayment({
          customerType: paymentRow?.customer_type,
          paymentChannel: paymentRow?.payment_channel,
          paymentMethod: paymentRow?.paymentMethod,
          prepaymentAmount: paymentRow?.prepaymentAmount,
          prepaymentStatus: paymentRow?.prepaymentStatus,
          oldTotal,
          newTotal,
        })
        if (shouldSetPrepayment) {
          let hasPrepaymentUpdatedAt = false
          try {
            hasPrepaymentUpdatedAt = await hasColumn('orders', 'prepaymentUpdatedAt')
          } catch {
            hasPrepaymentUpdatedAt = false
          }
          const updateSql = hasPrepaymentUpdatedAt
            ? `UPDATE orders
               SET prepaymentAmount = ?, prepaymentStatus = 'paid', paymentMethod = 'offline', paymentUrl = NULL, paymentId = NULL, prepaymentUpdatedAt = datetime('now','localtime'), updated_at = datetime('now','localtime')
               WHERE id = ?`
            : `UPDATE orders
               SET prepaymentAmount = ?, prepaymentStatus = 'paid', paymentMethod = 'offline', paymentUrl = NULL, paymentId = NULL, updated_at = datetime('now','localtime')
               WHERE id = ?`
          await db.run(updateSql, newTotal, orderId)
        }
        
        logger.info('[addItem] Позиция вставлена', { itemId })

        // Просчёт «Ожидает» в счётчик принтера не пишем. «Оформлен» уже работа, клики учитываем.
        const waitingOrder = await isWaitingStatusId(db, orderStatus)
        if (!waitingOrder && printerId != null && Number.isFinite(printerId) && clicks > 0) {
          const todayRow = await db.get<{ d: string }>("SELECT date('now','localtime') as d")
          const today = todayRow?.d?.slice(0, 10) ?? new Date().toISOString().slice(0, 10)
          const current = await db.get<{ value: number }>(
            'SELECT value FROM printer_counters WHERE printer_id = ? AND counter_date = ?',
            printerId,
            today
          )
          const newValue = (current?.value ?? 0) + clicks
          await db.run(
            'INSERT OR REPLACE INTO printer_counters (printer_id, counter_date, value) VALUES (?, ?, ?)',
            printerId,
            today,
            newValue
          )
          logger.info('[addItem] Счётчик принтера обновлён', { printerId, counter_date: today, addedClicks: clicks, newValue })
        }
        
        const rawItem = await db.get(
          `SELECT ${itemRowSelect} FROM items WHERE id = ?`,
          itemId
        )

        await db.run('COMMIT')
        
        logger.info('[addItem] Транзакция завершена успешно', { itemId, orderId })

        // Итог с калькулятора (totalCost) не перезаписываем tier-пересчётом — иначе 92,95 → 110,50
        if (effectiveTotal == null) {
          try {
            await OrderPricingService.recalculateOrderPrices(orderId)
          } catch (recalcErr) {
            logger.warn('[addItem] пересчёт цен по группам не выполнен', {
              orderId,
              error: (recalcErr as Error).message,
            })
          }
        } else {
          logger.info('[addItem] tier-пересчёт пропущен: итог задан калькулятором (totalCost)', {
            orderId,
            effectiveTotal,
          })
        }

        try {
          await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId)
        } catch (discountErr) {
          logger.warn('[addItem] пересчёт скидки юрлица не выполнен', {
            orderId,
            error: (discountErr as Error).message,
          })
        }

        const orderRow = await db.get<{ created_date?: string }>(
          'SELECT COALESCE(createdAt, created_at) as created_date FROM orders WHERE id = ?',
          [orderId]
        )
        if (orderRow?.created_date) {
          const date = String(orderRow.created_date).slice(0, 10)
          void EarningsService.recalculateForDate(date).catch((recalcError) => {
            logger.error('[addItem] Ошибка перерасчета выручки', {
              date,
              error: recalcError,
              message: (recalcError as Error)?.message
            })
          })
        }

        const refreshedRaw = await db.get(
          `SELECT ${itemRowSelect} FROM items WHERE id = ?`,
          itemId
        )
        const item = mapItemRowToItem((refreshedRaw ?? rawItem) as any)
        res.status(201).json(item)
        return
      } catch (e) {
        await db.run('ROLLBACK')
        throw e
      }
    } catch (error: any) {
      //  Определяем статус ошибки: 400 для бизнес-ошибок (недостаток материалов), 500 для системных
      const isBusinessError = error?.code === 'INSUFFICIENT_MATERIAL' || 
                              error?.message?.includes('Недостаточно материала') ||
                              error?.message?.includes('не найден')
      const status = error.status || (isBusinessError ? 400 : 500)
      
      logger.error('[addItem] Ошибка добавления позиции в заказ', {
        error,
        errorMessage: error?.message,
        errorStack: error?.stack,
        errorName: error?.name,
        errorCode: error?.code,
        status,
        isBusinessError,
        orderId: req.params.id,
        bodyKeys: req.body ? Object.keys(req.body) : [],
        bodyType: req.body ? typeof req.body : 'undefined',
        hasParams: !!(req.body as any)?.params,
        paramsType: (req.body as any)?.params ? typeof (req.body as any).params : 'undefined',
        paramsKeys: (req.body as any)?.params ? Object.keys((req.body as any).params) : []
      })
      
      res.status(status).json({ 
        error: error.message || 'Ошибка при добавлении позиции в заказ',
        code: error?.code || (isBusinessError ? 'BUSINESS_ERROR' : 'INTERNAL_ERROR'),
        details: process.env.NODE_ENV === 'development' ? error.stack : undefined
      })
    }
  }

  static async deleteItem(req: Request, res: Response) {
    try {
      const orderId = Number(req.params.orderId)
      const itemId = Number(req.params.itemId)
      const authUser = (req as AuthenticatedRequest).user as { id: number } | undefined
      const db = await getDb()

      const deleteBlock = await websiteWaitingItemDeleteBlock(db, orderId)
      if (deleteBlock) {
        res.status(409).json({ error: deleteBlock })
        return
      }

      // Находим позицию и её состав материалов
      const it = await db.get<{
        id: number
        type: string
        params: string
        quantity: number
      }>(
        'SELECT id, type, params, quantity FROM items WHERE orderId = ? AND id = ?',
        orderId,
        itemId
      )

      if (!it) {
        await db.run('DELETE FROM items WHERE orderId = ? AND id = ?', orderId, itemId)
        const orderRow = await db.get<{ created_date?: string }>(
          'SELECT COALESCE(createdAt, created_at) as created_date FROM orders WHERE id = ?',
          [orderId]
        )
        if (orderRow?.created_date) {
          const date = String(orderRow.created_date).slice(0, 10)
          void EarningsService.recalculateForDate(date).catch((recalcError) => {
            logger.error('[deleteItem] Ошибка перерасчета выручки', {
              date,
              error: recalcError,
              message: (recalcError as Error)?.message
            })
          })
        }
        res.status(204).end()
        return
      }

      let paramsObj: { description?: string; components?: Array<{ materialId: number; qtyPerItem: number; reservationId?: number }> }
      try {
        paramsObj = JSON.parse(it.params || '{}')
      } catch (parseError) {
        logger.warn('[deleteItem] Не удалось распарсить params, пропускаем состав', {
          itemId,
          orderId,
          error: parseError,
        })
        paramsObj = {}
      }
      const components = Array.isArray(paramsObj.components) ? paramsObj.components : []

      await db.run('BEGIN')
      try {
        // Если у компонентов есть reservationId — отменяем резервы
        const reservationIds = components
          .map(c => c.reservationId)
          .filter((id): id is number => typeof id === 'number' && id > 0)
        const skipPresetLookup =
          (paramsObj as any).customProduct === true ||
          (paramsObj as any).postprintProduct === true ||
          (paramsObj as any).plotterBareProduct === true ||
          orderParamsDeclareUvPrintWithoutMaterial(paramsObj)
        if (reservationIds.length > 0) {
          await UnifiedWarehouseService.cancelReservations(reservationIds, { orderId })
        } else if (!skipPresetLookup && (paramsObj as any).description) {
          // Старые записи без резервов — выполняем возврат на склад по составу из product_materials
          const composition = (await db.all<{
            materialId: number
            qtyPerItem: number
            unit?: string | null
          }>(
            `SELECT pm.materialId, pm.qtyPerItem, m.unit
             FROM product_materials pm
             JOIN materials m ON m.id = pm.materialId
             WHERE pm.presetCategory = ? AND pm.presetDescription = ?`,
            it.type,
            (paramsObj as any).description || ''
          )) as unknown as Array<{ materialId: number; qtyPerItem: number; unit?: string | null }>

          for (const c of composition) {
            const returnQty = computeRequiredQuantityForReservation(
              c.qtyPerItem || 0,
              Math.max(1, Number(it.quantity) || 1),
              c.unit
            )
            if (returnQty > 0) {
              await MaterialTransactionService.addInTransaction(db, {
                materialId: c.materialId,
                quantity: returnQty,
                reason: 'order delete item',
                orderId,
                userId: authUser?.id
              })
            }
          }
        }

        await db.run('DELETE FROM items WHERE orderId = ? AND id = ?', orderId, itemId)
        
        //  Пересчитываем предоплату после удаления позиции (итог с учётом скидки)
        const paymentRow = await db.get<{
          prepaymentAmount?: number | null
          prepaymentStatus?: string | null
          paymentMethod?: string | null
          discount_percent?: number | null
        }>('SELECT prepaymentAmount, prepaymentStatus, paymentMethod, COALESCE(discount_percent, 0) as discount_percent FROM orders WHERE id = ?', [orderId])
        const itemsAfterDelete = await OrderRepository.getItemsByOrderId(orderId)
        const newAmounts = computeOrderAmounts({
          items: itemsAfterDelete,
          discount_percent: paymentRow?.discount_percent ?? 0,
        })
        const newTotal = newAmounts.totalAmount
        const currentPrepayment = Number(paymentRow?.prepaymentAmount || 0)
        const paymentMethod = paymentRow?.paymentMethod
        if (shouldShrinkPrepaymentOnItemDelete({
          paymentMethod,
          prepaymentStatus: paymentRow?.prepaymentStatus,
          prepaymentAmount: currentPrepayment,
          newTotal,
        })) {
          let hasPrepaymentUpdatedAt = false
          try {
            hasPrepaymentUpdatedAt = await hasColumn('orders', 'prepaymentUpdatedAt')
          } catch {
            hasPrepaymentUpdatedAt = false
          }
          const updateSql = hasPrepaymentUpdatedAt
            ? `UPDATE orders SET prepaymentAmount = ?, prepaymentUpdatedAt = datetime('now','localtime'), updated_at = datetime('now','localtime') WHERE id = ?`
            : `UPDATE orders SET prepaymentAmount = ?, updated_at = datetime('now','localtime') WHERE id = ?`
          await db.run(updateSql, newTotal, orderId)
          logger.info('[deleteItem] Предоплата пересчитана', {
            orderId,
            oldPrepayment: currentPrepayment,
            newPrepayment: newTotal
          })
        }
        
        await db.run('COMMIT')
        try {
          await OrderPricingService.recalculateOrderPrices(orderId)
        } catch (recalcErr) {
          logger.warn('[deleteItem] пересчёт цен по группам не выполнен', {
            orderId,
            error: (recalcErr as Error).message,
          })
        }
        try {
          await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId)
        } catch (discountErr) {
          logger.warn('[deleteItem] пересчёт скидки юрлица не выполнен', {
            orderId,
            error: (discountErr as Error).message,
          })
        }
        const orderRow = await db.get<{ created_date?: string }>(
          'SELECT COALESCE(createdAt, created_at) as created_date FROM orders WHERE id = ?',
          [orderId]
        )
        if (orderRow?.created_date) {
          const date = String(orderRow.created_date).slice(0, 10)
          void EarningsService.recalculateForDate(date).catch((recalcError) => {
            logger.error('[deleteItem] Ошибка перерасчета выручки', {
              date,
              error: recalcError,
              message: (recalcError as Error)?.message
            })
          })
        }
        res.status(204).end()
      } catch (e) {
        await db.run('ROLLBACK')
        throw e
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message })
    }
  }

  static async updateItem(req: Request, res: Response) {
    try {
      const orderId = Number(req.params.orderId)
      const itemId = Number(req.params.itemId)
      const rawBody = req.body as Record<string, unknown>
      // Нормализуем printerId: поддерживаем и camelCase, и snake_case (printer_id)
      const printerIdRaw = rawBody?.printerId ?? rawBody?.printer_id
      const body = {
        ...rawBody,
        printerId: printerIdRaw !== undefined ? (printerIdRaw === null || printerIdRaw === '' ? null : Number(printerIdRaw)) : undefined,
      } as Partial<{
        price: number
        quantity: number
        printerId: number | null
        sides: number
        sheets: number
        waste: number
        executor_user_id: number | null
        params: Record<string, unknown>
      }>
      const totalCostFromClient = parseMoneyInput(rawBody?.totalCost)
        ?? (body.params != null && typeof body.params === 'object'
          ? parseMoneyInput((body.params as Record<string, unknown>).storedTotalCost)
          : null)
      if (body.printerId !== undefined) {
        logger.info('[updateItem] Обновление принтера позиции', { orderId, itemId, printerId: body.printerId })
      }
      const db = await getDb()

      // Имя колонки принтера может быть printerId или printer_id — запрос existing должен использовать его
      let printerIdCol = 'printerId'
      try {
        const cols = [...(await getTableColumns('items'))]
        const printerCol = cols.find((c) => c.toLowerCase().includes('printer'))
        if (printerCol) printerIdCol = printerCol
      } catch (_) {}
      logger.info('[updateItem] Колонка принтера в items', { printerIdCol })

      let hasExecutorUserIdEarly = false
      try {
        hasExecutorUserIdEarly = await hasColumn('items', 'executor_user_id')
      } catch { /* ignore */ }
      const hasExecutorColForSelect = hasExecutorUserIdEarly
        ? 'executor_user_id'
        : 'NULL as executor_user_id'

      type ExistingRow = {
        id: number
        orderId: number
        type: string
        params: string
        price: number
        quantity: number
        sides: number
        sheets: number
        waste: number
      }
      const existing = await db.get<ExistingRow & Record<string, unknown>>(
        `SELECT id, orderId, type, params, price, quantity, ${printerIdCol}, sides, sheets, waste,
                ${hasExecutorColForSelect} FROM items WHERE id = ? AND orderId = ?`,
        itemId,
        orderId
      )
      if (!existing) { res.status(404).json({ message: 'Позиция не найдена' }); return }

      let previousExecutorUserId: number | null = null
      if (hasExecutorUserIdEarly) {
        const rawPrev = (existing as any).executor_user_id
        previousExecutorUserId =
          rawPrev != null && Number.isFinite(Number(rawPrev)) ? Number(rawPrev) : null
      }

      const newQuantity = body.quantity != null ? Math.max(1, Number(body.quantity) || 1) : existing.quantity
      if (totalCostFromClient != null) {
        body.price = Math.round((totalCostFromClient / newQuantity) * 100) / 100
      }
      const deltaQty = newQuantity - (existing.quantity ?? 1)
      const replaceParams = rawBody.replaceParams === true
      const incomingComponents = Array.isArray(rawBody.components)
        ? (rawBody.components as Array<{ materialId: number; qtyPerItem: number }>)
        : null
      const fullComponentReplace = replaceParams && incomingComponents != null

      await db.run('BEGIN')
      try {
        if (deltaQty !== 0 && !fullComponentReplace) {
          const paramsObj = JSON.parse(existing.params || '{}') as { description?: string; components?: Array<{ materialId: number; qtyPerItem: number; reservationId?: number }> }
          const components = Array.isArray(paramsObj.components) ? paramsObj.components : []

          if (components.length > 0) {
            if (deltaQty > 0) {
              // Дозарезервировать недостающий объём
              const componentMaterialIds = components
                .map((c) => Number(c.materialId))
                .filter((id) => Number.isFinite(id) && id > 0);
              let componentUnitsMap = new Map<number, string | null>();
              if (componentMaterialIds.length > 0) {
                const unitRows = await db.all<Array<{ id: number; unit?: string | null }>>(
                  `SELECT id, unit FROM materials WHERE id IN (${componentMaterialIds.map(() => '?').join(',')})`,
                  componentMaterialIds
                );
                unitRows.forEach((row) => componentUnitsMap.set(Number(row.id), row.unit ?? null));
              }
              const reservationsPayload = components.map(c => ({
                material_id: Number(c.materialId),
                quantity: computeRequiredQuantityForReservation(
                  Math.max(0, Number(c.qtyPerItem) || 0),
                  deltaQty,
                  componentUnitsMap.get(Number(c.materialId))
                ),
                order_id: orderId,
                reason: 'order update qty +'
              })).filter(r => r.quantity > 0)
              if (reservationsPayload.length > 0) {
                const newReservations = await UnifiedWarehouseService.reserveMaterials(reservationsPayload)
                // дописывать reservationId не требуется для существующей позиции; подтверждение произойдёт по id из components + новые вернутся отдельно при дальнейшем апдейте
                // опционально можно хранить массив reservationIds на уровне позиции в будущем
              }
            } else {
              // Снизили количество — отменяем часть резервов пропорционально
              const toCancel: number[] = []
              for (const c of components) {
                if (c.reservationId) toCancel.push(c.reservationId)
              }
              if (toCancel.length > 0) {
                await UnifiedWarehouseService.cancelReservations(toCancel, { orderId })
              }
            }
          } else if (
            (paramsObj as any).customProduct !== true &&
            (paramsObj as any).postprintProduct !== true &&
            (paramsObj as any).plotterBareProduct !== true &&
            !orderParamsDeclareUvPrintWithoutMaterial(paramsObj)
          ) {
            // Старые записи без компонентов/резервов — fallback к прежней логике движений склада
            const composition = (await db.all<{
              materialId: number
              qtyPerItem: number
              quantity: number
              unit?: string | null
            }>(
              `SELECT pm.materialId, pm.qtyPerItem, m.quantity, m.unit
                 FROM product_materials pm
                 JOIN materials m ON m.id = pm.materialId
                WHERE pm.presetCategory = ? AND pm.presetDescription = ?`,
              existing.type,
              (paramsObj as any).description || ''
            )) as unknown as Array<{ materialId: number; qtyPerItem: number; quantity: number; unit?: string | null }>

            if (deltaQty > 0) {
              for (const c of composition) {
                const need = computeRequiredQuantityForReservation(
                  Math.max(0, Number(c.qtyPerItem) || 0),
                  deltaQty,
                  c.unit
                )
                if (need > 0) {
                  await MaterialTransactionService.spend({
                    materialId: c.materialId,
                    quantity: need,
                    reason: 'order update qty +',
                    orderId,
                    userId: (req as AuthenticatedRequest).user?.id
                  })
                }
              }
            } else {
              for (const c of composition) {
                const back = computeRequiredQuantityForReservation(
                  Math.max(0, Number(c.qtyPerItem) || 0),
                  Math.abs(deltaQty),
                  c.unit
                )
                if (back > 0) {
                  await MaterialTransactionService.return({
                    materialId: c.materialId,
                    quantity: back,
                    reason: 'order update qty -',
                    orderId,
                    userId: (req as AuthenticatedRequest).user?.id
                  })
                }
              }
            }
          }
        }

        const nextSides = body.sides != null ? Math.max(1, Number(body.sides) || 1) : existing.sides
        const nextSheets = body.sheets != null ? Math.max(0, Number(body.sheets) || 0) : existing.sheets
        const clicks = nextSheets * (nextSides * 2)

        const priceOrQtyChanged = body.price != null || body.quantity != null
        let oldSubtotal = 0
        let paymentRow: { prepaymentAmount?: number | null; paymentMethod?: string | null; discount_percent?: number | null } | null = null
        if (priceOrQtyChanged) {
          const itemsBefore = await OrderRepository.getItemsByOrderId(orderId)
          oldSubtotal = computeOrderAmounts({ items: itemsBefore }).subtotal
          paymentRow = await db.get<{
            prepaymentAmount?: number | null
            paymentMethod?: string | null
            discount_percent?: number | null
          }>('SELECT prepaymentAmount, paymentMethod, COALESCE(discount_percent, 0) as discount_percent FROM orders WHERE id = ?', [orderId])
        }

        let hasExecutorUserId = false
        try {
          hasExecutorUserId = await hasColumn('items', 'executor_user_id')
        } catch { /* ignore */ }
        const executorClause = hasExecutorUserId && body.executor_user_id !== undefined
          ? 'executor_user_id = ?,' : ''
        const executorVal = hasExecutorUserId && body.executor_user_id !== undefined
          ? [body.executor_user_id ?? null] : []
        const printerIdClause = body.printerId !== undefined ? `${printerIdCol} = ?,` : ''
        const printerIdVal = body.printerId !== undefined ? [body.printerId ?? null] : []

        const existingParams = (() => {
          try {
            return JSON.parse(existing.params || '{}') as Record<string, unknown>
          } catch {
            return {}
          }
        })()
        let paramsJson: string | undefined
        let paramsPatch: Record<string, unknown> =
          body.params != null && typeof body.params === 'object'
            ? { ...body.params }
            : body.printerId !== undefined
              ? { printerId: body.printerId ?? null }
              : {}
        if (replaceParams && body.params != null && typeof body.params === 'object') {
          let reservedComponents: unknown = incomingComponents ?? undefined
          let replacementShortages: MaterialShortageItem[] | null = null
          if (fullComponentReplace && incomingComponents) {
            const oldComponents = Array.isArray(existingParams.components) ? existingParams.components : []
            const reservationIds = oldComponents
              .map((component) => Number((component as { reservationId?: number }).reservationId))
              .filter((id) => Number.isFinite(id) && id > 0)
            if (reservationIds.length > 0) {
              await db.run(
                `UPDATE material_reservations SET status = 'cancelled' WHERE order_id = ? AND id IN (${reservationIds.map(() => '?').join(',')})`,
                orderId,
                ...reservationIds,
              )
            }
            const reserved = await reserveComponentsForOrder(db, orderId, incomingComponents, newQuantity)
            reservedComponents = reserved.components
            replacementShortages = reserved.shortages
          }
          paramsPatch = buildReplacedItemParams({
            existing: existingParams,
            incoming: body.params,
            components: reservedComponents,
          })
          if (replacementShortages) {
            if (replacementShortages.length > 0) {
              paramsPatch.materialShortage = { items: replacementShortages }
            } else {
              delete paramsPatch.materialShortage
            }
          }
        }
        if (totalCostFromClient != null) {
          paramsPatch.storedTotalCost = totalCostFromClient
          paramsPatch.priceLockedByCalculator = true
        }
        const incomingCustom = replaceParams
          ? isArbitraryCalculatorItem(paramsPatch, String(rawBody.type ?? ''))
          : isArbitraryCalculatorItem(paramsPatch, String(rawBody.type ?? existing.type)) ||
            isArbitraryCalculatorItem(existingParams, existing.type)
        if (incomingCustom && Object.keys(paramsPatch).length > 0) {
          paramsPatch.customProduct = true
          paramsPatch.productType = 'custom'
          paramsPatch.operator_percent = await getCustomCalculatorOperatorPercent(db)
          paramsPatch.productId = null
        }
        const requestedType = typeof rawBody.type === 'string' ? rawBody.type.trim() : ''
        const nextType = incomingCustom
          ? 'custom'
          : replaceParams && requestedType
            ? requestedType
            : null
        const typeClause = nextType && nextType !== existing.type ? 'type = ?,' : ''
        if (Object.keys(paramsPatch).length > 0) {
          const snapshotReplacesParams =
            replaceParams && body.params != null && typeof body.params === 'object'
          const mergedParams = snapshotReplacesParams
            ? { ...paramsPatch }
            : { ...existingParams, ...paramsPatch }
          if (priceOrQtyChanged || totalCostFromClient != null) {
            delete mergedParams.baseTotalCost
            delete mergedParams.baseUnitPrice
            delete mergedParams.legalDiscount
          }
          paramsJson = JSON.stringify(mergedParams)
        } else if (priceOrQtyChanged || totalCostFromClient != null) {
          if (
            existingParams.baseTotalCost !== undefined ||
            existingParams.baseUnitPrice !== undefined ||
            existingParams.legalDiscount !== undefined
          ) {
            const cleaned = { ...existingParams }
            delete cleaned.baseTotalCost
            delete cleaned.baseUnitPrice
            delete cleaned.legalDiscount
            paramsJson = JSON.stringify(cleaned)
          }
        }

        const updateSql = `UPDATE items SET 
              ${typeClause}
              ${body.price != null ? 'price = ?,' : ''}
              ${body.quantity != null ? 'quantity = ?,' : ''}
              ${printerIdClause}
              ${body.sides != null ? 'sides = ?,' : ''}
              ${body.sheets != null ? 'sheets = ?,' : ''}
              ${body.waste != null ? 'waste = ?,' : ''}
              ${executorClause}
              ${paramsJson != null ? 'params = ?,' : ''}
              clicks = ?
           WHERE id = ? AND orderId = ?`
        if (body.printerId !== undefined) {
          logger.info('[updateItem] UPDATE SQL', { printerIdCol, printerIdClause: printerIdClause || '(none)', printerIdVal })
        }
        const bindings = [
          ...(typeClause ? [nextType] : []),
          ...(body.price != null ? [Number(body.price)] : []),
          ...(body.quantity != null ? [newQuantity] : []),
          ...printerIdVal,
          ...(body.sides != null ? [nextSides] : []),
          ...(body.sheets != null ? [nextSheets] : []),
          ...(body.waste != null ? [Math.max(0, Number(body.waste) || 0)] : []),
          ...executorVal,
          ...(paramsJson != null ? [paramsJson] : []),
          clicks,
          itemId,
          orderId,
        ]
        if (body.printerId !== undefined) {
          logger.info('[updateItem] Bindings (printerId index)', {
            printerIdCol,
            bindingsLength: bindings.length,
            printerIdBinding: printerIdVal[0],
          })
        }
        await db.run(updateSql, ...bindings)

        if (priceOrQtyChanged && paymentRow && paymentRow.paymentMethod === 'offline') {
          const pct = Number(paymentRow?.discount_percent || 0) / 100
          const oldTotal = Math.round(oldSubtotal * (1 - pct) * 100) / 100
          const prepaymentAmount = Number(paymentRow?.prepaymentAmount || 0)
          const eps = 0.005
          if (Math.abs(prepaymentAmount - oldTotal) < eps) {
            const itemsAfter = await OrderRepository.getItemsByOrderId(orderId)
            const newTotal = computeOrderAmounts({
              items: itemsAfter,
              discount_percent: paymentRow?.discount_percent ?? 0,
            }).totalAmount
            let hasPrepaymentUpdatedAt = false
            try {
              hasPrepaymentUpdatedAt = await hasColumn('orders', 'prepaymentUpdatedAt')
            } catch {
              hasPrepaymentUpdatedAt = false
            }
            const updateSql = hasPrepaymentUpdatedAt
              ? `UPDATE orders SET prepaymentAmount = ?, prepaymentUpdatedAt = datetime('now','localtime'), updated_at = datetime('now','localtime') WHERE id = ?`
              : `UPDATE orders SET prepaymentAmount = ?, updated_at = datetime('now','localtime') WHERE id = ?`
            await db.run(updateSql, newTotal, orderId)
          }
        }

        await db.run('COMMIT')
        const pricingFieldsChanged =
          body.params != null || body.quantity != null || body.price != null || totalCostFromClient != null
        if (pricingFieldsChanged && totalCostFromClient == null) {
          try {
            await OrderPricingService.recalculateOrderPrices(orderId)
          } catch (recalcErr) {
            logger.warn('[updateItem] пересчёт цен по группам не выполнен', {
              orderId,
              error: (recalcErr as Error).message,
            })
          }
        }
        if (pricingFieldsChanged) {
          try {
            await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId)
          } catch (discountErr) {
            logger.warn('[updateItem] пересчёт скидки юрлица не выполнен', {
              orderId,
              error: (discountErr as Error).message,
            })
          }
        }
        const orderRow = await db.get<{ created_date?: string }>(
          'SELECT COALESCE(createdAt, created_at) as created_date FROM orders WHERE id = ?',
          [orderId]
        )
        if (orderRow?.created_date) {
          const date = String(orderRow.created_date).slice(0, 10)
          await EarningsService.recalculateForDate(date)
        }
      } catch (e) {
        await db.run('ROLLBACK')
        throw e
      }

      // Читаем обратно строку (с реальным именем колонки) для ответа и диагностики
      const updated = await db.get<any>(`SELECT id, orderId, type, params, price, quantity, ${printerIdCol} AS printerId, sides, sheets, waste, clicks, executor_user_id FROM items WHERE id = ? AND orderId = ?`, itemId, orderId)
      const rawRow = await db.get<any>(`SELECT id, ${printerIdCol} FROM items WHERE id = ? AND orderId = ?`, itemId, orderId)
      if (body.printerId !== undefined) {
        logger.info('[updateItem] Прочитано из БД после COMMIT', { itemId, printerIdCol, rawPrinterValue: rawRow?.[printerIdCol], rawRowKeys: rawRow ? Object.keys(rawRow) : [] })
      }
      const printerIdKey = updated && Object.keys(updated).find((k) => k.toLowerCase() === 'printerid')
      let printerIdVal = printerIdKey != null ? updated[printerIdKey] : (updated?.printerId ?? updated?.printer_id ?? undefined)
      const parsedParams = (() => { try { return JSON.parse(updated?.params || '{}') } catch { return {} } })()
      if ((printerIdVal == null || printerIdVal === '') && typeof (parsedParams as any).printerId === 'number') {
        printerIdVal = (parsedParams as any).printerId
      }
      logger.info('[updateItem] После UPDATE', { itemId, orderId, printerIdVal, printerIdKey: printerIdKey ?? 'none', fromParams: (parsedParams as any).printerId })

      if (hasExecutorUserIdEarly && body.executor_user_id !== undefined) {
        try {
          const orderMeta = await db.get<{ number?: string | null }>(
            `SELECT CASE
               WHEN source = 'website' THEN 'site-ord-' || id
               ELSE number
             END as number
             FROM orders WHERE id = ?`,
            orderId
          )
          await UserInboxNotificationService.notifyExecutorAssigned({
            executorUserId: body.executor_user_id,
            previousExecutorUserId,
            actorUserId: (req as AuthenticatedRequest).user?.id ?? null,
            orderId,
            orderNumber: orderMeta?.number ?? null,
            itemId,
            itemType: updated?.type ?? existing.type,
          })
        } catch (notifyErr: any) {
          logger.warn('[updateItem] Не удалось отправить уведомление исполнителю', {
            orderId,
            itemId,
            message: notifyErr?.message || String(notifyErr),
          })
        }
      }

      res.json({
        id: updated.id,
        orderId: updated.orderId,
        type: updated.type,
        params: typeof parsedParams === 'object' ? parsedParams : JSON.parse(updated.params || '{}'),
        price: updated.price,
        quantity: updated.quantity,
        printerId: printerIdVal,
        printer_id: printerIdVal,
        sides: updated.sides,
        sheets: updated.sheets,
        waste: updated.waste,
        clicks: updated.clicks,
        executor_user_id: updated?.executor_user_id ?? undefined
      })
    } catch (error: any) {
      const status = error.status || 500
      res.status(status).json({ error: error.message })
    }
  }
}
