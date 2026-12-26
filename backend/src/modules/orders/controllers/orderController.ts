import { Request, Response } from 'express'
import { OrderService } from '../services/orderService'
import { asyncHandler } from '../../../middleware'
import { logger } from '../../../utils/logger'
import { getDb } from '../../../config/database'
import { saveBufferToOrderFiles } from '../../../config/upload'
import { setLastWebsiteOrderAt } from '../../../utils/poolSync'
import { normalizeWebsiteItems } from '../utils/websiteOrderNormalize'
import {
  attachEditorDraftsToOrderItems,
  prepareWebsiteItemsWithEditorDrafts,
} from '../../../services/editorDraftWebsitePrepare'
import { completeEditorOrderIntake } from '../../../services/editorOrderIntakeService'
import {
  ensureWebsiteCustomer,
  ensureWebsiteLegalCustomer,
} from '../../../services/editorDraftOwnerService'
import { mapCrmStatusToWebsiteStatus } from '../../../services/websiteOrderStatusSyncService'
import { resolveOrderReadyAtMs } from '../../../utils/orderReadySla'
import { parseWebsiteOrderDelivery } from '../../../types/websiteOrderDelivery'
import { hasColumn } from '../../../utils/tableSchemaCache'
import {
  TaxpayerRegistryError,
  taxpayerRegistryService,
} from '../../../services/taxpayerRegistryService'
import {
  WebsiteCorporateCheckoutError,
  validateWebsiteCorporateCheckout,
} from '../../../services/websiteCorporateCheckoutService'
import {
  CustomerBonusError,
  CustomerBonusService,
} from '../../customers/services/customerBonusService'

function readWebsiteDeliveryFromBody(body: Record<string, unknown>) {
  if (!Object.prototype.hasOwnProperty.call(body, 'delivery')) {
    return { delivery: null as null, error: null as string | null }
  }
  if (body.delivery == null) {
    return { delivery: null, error: null }
  }
  const delivery = parseWebsiteOrderDelivery(body.delivery)
  if (!delivery) {
    return {
      delivery: null,
      error: 'Поле delivery: обязательны kind, providerId и label',
    }
  }
  return { delivery, error: null }
}

function getSafeServerErrorMessage(fallback: string, error: any): string {
  return process.env.NODE_ENV === 'production'
    ? fallback
    : (error?.message ?? fallback)
}

function isEditorDraftOrderError(error: any): boolean {
  const message = String(error?.message ?? '')
  return message.includes('Editor draft') || message.includes('Draft ')
}

export class OrderController {
  static async getAllOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) {
        res.status(401).json({ message: 'Unauthorized' })
        return
      }
      const issuedOn = (req as any).query?.issued_on as string | undefined
      const dateFilter = (req as any).query?.date as string | undefined
      const all = (req as any).query?.all === '1' || (req as any).query?.all === true
      const poolActiveOnly = (req as any).query?.poolActiveOnly === '1' || (req as any).query?.poolActiveOnly === true
      const light = (req as any).query?.light === '1' || (req as any).query?.light === true
      const limitRaw = (req as any).query?.limit
      const limitParsed = limitRaw != null && limitRaw !== '' ? parseInt(String(limitRaw), 10) : undefined
      const departmentIdRaw = (req as any).query?.department_id
      const departmentId =
        departmentIdRaw != null && departmentIdRaw !== ''
          ? parseInt(String(departmentIdRaw), 10)
          : undefined
      const scopedDepartmentId = Number.isFinite(departmentId) ? departmentId : undefined
      if (issuedOn && /^\d{4}-\d{2}-\d{2}$/.test(issuedOn.slice(0, 10))) {
        const orders = all
          ? await OrderService.getOrdersIssuedOnAll(issuedOn)
          : await OrderService.getOrdersIssuedOn(authUser.id, issuedOn)
        res.json(orders)
        return
      }
      const day =
        dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(String(dateFilter).slice(0, 10))
          ? String(dateFilter).slice(0, 10)
          : undefined
      // all=1: страница Order Pool — все пользователи (не только админ) видят заказы всех
      const orders = all
        ? await OrderService.getAllOrdersForPool({
            activeOnly: poolActiveOnly,
            departmentId: scopedDepartmentId,
            limit: Number.isFinite(limitParsed) ? limitParsed : 150,
            light: Boolean(light),
          })
        : await OrderService.getAllOrders(authUser.id, day)
      res.json(orders)
    } catch (error: any) {
      const msg = error?.message ?? String(error)
      logger.error('Error in /api/orders', { error: msg, stack: error?.stack })
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to load orders', error),
      })
    }
  }

  static async reassignOrder(req: Request, res: Response) {
    try {
      const { number } = req.params as { number: string }
      const { userId } = req.body as { userId: number }
      if (!number || !userId) {
        res.status(400).json({ error: 'number and userId are required' })
        return
      }
      const result = await OrderService.reassignOrderByNumber(number, userId)
      res.json(result)
    } catch (error: any) {
      const status = error?.message === 'Заказ не найден' ? 404 : 400
      res.status(status).json({ error: error?.message ?? 'Error' })
    }
  }

  static async cancelOnline(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id: number } | undefined
      const cancelReason = String((req.body as any)?.cancel_reason || '').trim()
      if (!cancelReason) {
        res.status(400).json({ error: 'Необходимо указать причину отмены' })
        return
      }
      const result = await OrderService.softCancelOrder(id, authUser?.id, cancelReason)
      res.json({ id, ...result })
    } catch (error: any) {
      res.status(400).json({ error: error.message })
    }
  }

  static async createOrder(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number } | undefined
      const { customerName, customerPhone, customerEmail, prepaymentAmount, date, customer_id, payment_channel, fulfillment_department_id } = req.body || {}
      
      const order = await OrderService.createOrder(
        customerName,
        customerPhone,
        customerEmail,
        prepaymentAmount,
        authUser?.id,
        date,
        undefined,
        customer_id,
        payment_channel
      )
      if (fulfillment_department_id != null && Number.isFinite(Number(fulfillment_department_id))) {
        await OrderService.setFulfillmentDepartmentId(order.id, Number(fulfillment_department_id))
        ;(order as any).fulfillment_department_id = Number(fulfillment_department_id)
      }
      
      res.status(201).json(order)
    } catch (error: any) {
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка создания заказа', error) })
    }
  }

  /**
   * Публичный эндпоинт для создания заказа с сайта (без авторизации CRM).
   * Требует заголовок X-API-Key или Authorization: Bearer <WEBSITE_ORDER_API_KEY>.
   * Заказ создаётся с source='website', userId=null и попадает в пул заказов.
   */
  static async createOrderFromWebsite(req: Request, res: Response) {
    try {
      const body = req.body || {}
      const { customerName, customerPhone, customerEmail, prepaymentAmount, items, customer_id } = body
      const paymentMethodRaw = body.paymentMethod ?? body.payment_method
      const isCorporate = paymentMethodRaw === 'corporate'
      let resolvedCustomerName = customerName
      let resolvedCustomerPhone = customerPhone
      let resolvedCustomerEmail = customerEmail
      let resolvedPrepaymentAmount = prepaymentAmount
      let resolvedCustomerId =
        customer_id != null && Number.isFinite(Number(customer_id)) ? Number(customer_id) : null
      let paymentChannel: 'invoice' | undefined

      if (isCorporate) {
        const { legalCustomer } = await validateWebsiteCorporateCheckout(body.legalCustomer)
        const ensured = await ensureWebsiteLegalCustomer(legalCustomer)
        resolvedCustomerName = legalCustomer.company_name
        resolvedCustomerPhone = legalCustomer.phone
        resolvedCustomerEmail = legalCustomer.email
        resolvedPrepaymentAmount = 0
        resolvedCustomerId = ensured.id
        paymentChannel = 'invoice'
      }
      // online → BePaid pending; cash-on-delivery/offline → явно не online (иначе DEFAULT 'online' в SQLite)
      const paymentMethodHint =
        paymentMethodRaw === 'online'
          ? ('online' as const)
          : paymentMethodRaw === 'cash-on-delivery' ||
              paymentMethodRaw === 'offline' ||
              paymentMethodRaw === 'corporate'
            ? ('offline' as const)
            : null
      const { delivery, error: deliveryError } = readWebsiteDeliveryFromBody(body)
      if (deliveryError) {
        res.status(400).json({ error: deliveryError, message: deliveryError })
        return
      }

      // Логируем входящие данные с сайта для отладки (без больших полей)
      logger.info('createOrderFromWebsite: входящий запрос', {
        bodyKeys: Object.keys(body),
        deliveryKind: delivery?.kind ?? null,
        deliveryProviderId: delivery?.providerId ?? null,
        paymentMethod: paymentMethodHint,
        itemsCount: Array.isArray(items) ? items.length : 0,
        items: Array.isArray(items)
          ? items.map((it: any, i: number) => ({
              index: i,
              type: it?.type ?? null,
              paramsKeys: it?.params && typeof it.params === 'object' ? Object.keys(it.params) : (typeof it?.params === 'string' ? ['string'] : []),
              price: it?.price ?? null,
              quantity: it?.quantity ?? null,
              priceType: it?.priceType ?? it?.price_type ?? (it?.params && typeof it.params === 'object' ? (it.params.priceType ?? it.params.price_type) : null),
            }))
          : null,
      })

      if (!resolvedCustomerName && !resolvedCustomerPhone) {
        res.status(400).json({
          error: 'Необходимо указать имя или телефон клиента',
          message: 'customerName or customerPhone is required'
        })
        return
      }

      if (items != null && Array.isArray(items) && items.length > 0) {
        const normalizedItems = normalizeWebsiteItems(items)
        const editorDraftPrepared = await prepareWebsiteItemsWithEditorDrafts(normalizedItems)
        if (!isCorporate && !resolvedCustomerId && (resolvedCustomerPhone || resolvedCustomerEmail)) {
          try {
            const ensured = await ensureWebsiteCustomer({
              phone: resolvedCustomerPhone,
              email: resolvedCustomerEmail,
              name: resolvedCustomerName,
            })
            resolvedCustomerId = ensured.id
          } catch (err: unknown) {
            logger.warn('createOrderFromWebsite: не удалось ensure customer', {
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
        const result = await OrderService.createOrderWithAutoDeduction({
          customerName: resolvedCustomerName || undefined,
          customerPhone: resolvedCustomerPhone || undefined,
          customerEmail: resolvedCustomerEmail || undefined,
          prepaymentAmount: resolvedPrepaymentAmount,
          userId: undefined,
          customer_id: resolvedCustomerId ?? undefined,
          source: 'website',
          delivery,
          paymentMethod: paymentMethodHint,
          paymentChannel,
          items: editorDraftPrepared.items
        })
        await attachEditorDraftsToOrderItems(result.order.id, result.itemIds ?? [], editorDraftPrepared.editorDraftItems)
        await completeEditorOrderIntake({
          orderId: result.order.id,
          customerId: resolvedCustomerId,
          itemIds: result.itemIds ?? [],
          editorDraftItems: editorDraftPrepared.editorDraftItems,
        })
        const rawWebsiteBonus = body.bonusSpent ?? body.bonus_spent
        const requestedWebsiteBonus = Number(String(rawWebsiteBonus ?? '').replace(',', '.'))
        if (!isCorporate && Number.isFinite(requestedWebsiteBonus) && requestedWebsiteBonus > 0) {
          try {
            const bonusRes = await CustomerBonusService.spendForOrder(
              result.order.id,
              requestedWebsiteBonus,
              undefined,
              { fromWebsite: true },
            )
            if (bonusRes.bonusSpent > 0) {
              ;(result.order as any).bonus_spent = bonusRes.bonusSpent
              ;(result.order as any).bonusSpent = bonusRes.bonusSpent
            }
          } catch (err: unknown) {
            logger.warn('createOrderFromWebsite: не удалось учесть bonusSpent', {
              orderId: result.order.id,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
        setLastWebsiteOrderAt(Date.now())
        res.status(201).json({
          order: result.order,
          deductionResult: result.deductionResult,
          itemIds: result.itemIds ?? [],
          message: 'Заказ с сайта создан'
        })
        return
      }

      const order = await OrderService.createOrder(
        resolvedCustomerName || undefined,
        resolvedCustomerPhone || undefined,
        resolvedCustomerEmail || undefined,
        resolvedPrepaymentAmount,
        undefined,
        undefined,
        'website',
        resolvedCustomerId ?? undefined,
        paymentChannel,
        paymentMethodHint,
      )
      if (delivery) {
        await OrderService.persistOrderDelivery(order.id, delivery)
      }
      const db = await getDb()
      const rawOrder = await db.get('SELECT * FROM orders WHERE id = ?', order.id)
      setLastWebsiteOrderAt(Date.now())
      res.status(201).json({
        order: OrderService.toApiOrder({ ...(rawOrder as Record<string, unknown>), items: [] }),
        message: 'Заказ с сайта создан',
      })
    } catch (error: any) {
      logger.error('createOrderFromWebsite error', { error: error?.message, stack: error?.stack })
      if (error instanceof WebsiteCorporateCheckoutError) {
        res.status(error.status).json({ error: error.message, message: 'Invalid legalCustomer' })
        return
      }
      if (isEditorDraftOrderError(error)) {
        res.status(400).json({
          error: getSafeServerErrorMessage('Ошибка editor draft', error),
          message: 'Invalid editor draft'
        })
        return
      }
      res.status(500).json({
        error: getSafeServerErrorMessage('Ошибка создания заказа', error),
        message: 'Internal server error'
      })
    }
  }

  /** GET /api/orders/from-website/taxpayers/:unp — lookup официального ГРП МНС. */
  static async lookupWebsiteTaxpayer(req: Request, res: Response) {
    try {
      const taxpayer = await taxpayerRegistryService.lookup(req.params.unp)
      res.json(taxpayer)
    } catch (error) {
      if (error instanceof TaxpayerRegistryError) {
        res.status(error.status).json({ error: error.message, code: error.code })
        return
      }
      res.status(502).json({ error: 'Сервис ГРП МНС временно недоступен' })
    }
  }

  /** GET /api/orders/from-website/:orderId/status — статус для личного кабинета сайта. */
  static async getWebsiteOrderStatus(req: Request, res: Response) {
    const orderId = Number(req.params.orderId)
    if (!Number.isFinite(orderId) || orderId <= 0) {
      res.status(400).json({ error: 'Некорректный ID заказа' })
      return
    }

    const db = await getDb()
    const row = await db.get<{
      id: number
      number?: string | null
      source?: string | null
      status?: number | null
      statusName?: string | null
      createdAt?: string | null
    }>(
      `SELECT o.id, o.number, o.source, o.status, os.name as statusName,
              COALESCE(o.createdAt, o.created_at) as createdAt
       FROM orders o
       LEFT JOIN order_statuses os ON os.id = o.status
       WHERE o.id = ?`,
      [orderId]
    )

    if (!row) {
      res.status(404).json({ error: 'Заказ не найден' })
      return
    }
    if (row.source !== 'website') {
      res.status(403).json({ error: 'Статус доступен только для заказов с сайта' })
      return
    }

    const crmStatusId = Number(row.status ?? 0)
    const itemRows = await db.all<{ type?: string | null; params?: unknown; priceType?: unknown }>(
      'SELECT type, params FROM items WHERE orderId = ? ORDER BY id ASC',
      [orderId]
    )
    const readyMs = resolveOrderReadyAtMs({
      createdAt: row.createdAt,
      source: row.source,
      items: Array.isArray(itemRows) ? itemRows : [],
    })
    res.json({
      id: row.id,
      number: row.number,
      crmStatusId,
      crmStatusName: row.statusName ?? null,
      websiteStatus: mapCrmStatusToWebsiteStatus(crmStatusId, row.statusName),
      readyAt: readyMs != null ? new Date(readyMs).toISOString() : null,
    })
  }

  /**
   * POST /api/orders/from-website/confirm-prepayment
   * POST /api/orders/from-website/:orderId/confirm-prepayment
   * Webhook BePaid на сайте: зафиксировать оплату только после successful.
   *
   * Не SET-затирает уже зачтённый bank/paid (как CRM BePaid webhook):
   * при открытом paymentUrl — accumulate, иначе max(existing, amount).
   * Failed не обнуляет collected. Только source=website; soft-cancel игнор.
   */
  static async confirmWebsiteOrderPrepayment(req: Request, res: Response) {
    const body = (req.body ?? {}) as {
      amount?: unknown
      paymentStatus?: unknown
      paymentId?: unknown
      orderNumber?: unknown
    }

    const rawAmount = Number(body.amount ?? 0)
    const paymentStatus = String(body.paymentStatus ?? '').trim().toLowerCase()
    const paymentId =
      typeof body.paymentId === 'string' ? String(body.paymentId).trim() : null
    const orderNumber =
      typeof body.orderNumber === 'string' ? String(body.orderNumber).trim() : ''

    const orderIdParam = Number(req.params.orderId)
    const orderIdFromPath =
      Number.isFinite(orderIdParam) && orderIdParam > 0 ? Math.trunc(orderIdParam) : null

    type ConfirmPayRow = {
      id: number
      source?: string | null
      number?: string | null
      prepaymentAmount?: number | string | null
      prepaymentStatus?: string | null
      paymentUrl?: string | null
      paymentId?: string | null
      is_cancelled?: number | null
    }

    const db = await getDb()
    let hasIsCancelled = false
    try {
      hasIsCancelled = await hasColumn('orders', 'is_cancelled')
    } catch {
      hasIsCancelled = false
    }
    const selectCols = hasIsCancelled
      ? `SELECT id, source, number, prepaymentAmount, prepaymentStatus, paymentUrl, paymentId,
                COALESCE(is_cancelled, 0) as is_cancelled FROM orders`
      : `SELECT id, source, number, prepaymentAmount, prepaymentStatus, paymentUrl, paymentId,
                0 as is_cancelled FROM orders`

    let row = orderIdFromPath
      ? await db.get<ConfirmPayRow>(`${selectCols} WHERE id = ?`, orderIdFromPath)
      : undefined

    if (!row && orderNumber) {
      row = await db.get<ConfirmPayRow>(`${selectCols} WHERE number = ?`, orderNumber)
    }

    if (!row) {
      res.status(404).json({ error: 'Заказ не найден' })
      return
    }
    if (row.source !== 'website') {
      res.status(403).json({ error: 'Подтверждение предоплаты доступно только для заказов с сайта' })
      return
    }
    if (Number(row.is_cancelled) === 1) {
      logger.warn('confirmWebsiteOrderPrepayment: ignore soft-cancelled order', {
        orderId: row.id,
        paymentId,
        paymentStatus,
      })
      res.json({ ok: true, skipped: true, reason: 'cancelled' })
      return
    }

    const orderId = row.id
    const existingPrepay = Number(row.prepaymentAmount ?? 0)
    const statusLower = String(row.prepaymentStatus ?? '').toLowerCase()
    const alreadyCollected =
      statusLower === 'paid' || statusLower === 'successful' || statusLower === 'bank'
    const hasOpenCheckout = Boolean(String(row.paymentUrl || '').trim())

    let hasPrepaymentUpdatedAt = false
    try {
      hasPrepaymentUpdatedAt = await hasColumn('orders', 'prepaymentUpdatedAt')
    } catch {
      hasPrepaymentUpdatedAt = false
    }

    const isSuccessful = paymentStatus === 'successful' || paymentStatus === 'paid'

    if (isSuccessful) {
      const incoming = rawAmount > 0 ? rawAmount : 0
      if (incoming <= 0) {
        res.status(400).json({ error: 'amount обязателен при successful' })
        return
      }
      // Mirror CRM BePaid webhook: never SET-wipe collected bank/paid without open checkout.
      const amount =
        alreadyCollected && hasOpenCheckout
          ? Math.round((existingPrepay + incoming) * 100) / 100
          : alreadyCollected && !hasOpenCheckout
            ? Math.max(existingPrepay, incoming)
            : incoming
      const updateSql = hasPrepaymentUpdatedAt
        ? `UPDATE orders SET prepaymentAmount = ?, prepaymentStatus = 'paid', paymentMethod = 'online',
           paymentUrl = NULL, paymentId = COALESCE(?, paymentId), prepaymentUpdatedAt = datetime('now','localtime'), updated_at = datetime('now','localtime')
           WHERE id = ?`
        : `UPDATE orders SET prepaymentAmount = ?, prepaymentStatus = 'paid', paymentMethod = 'online',
           paymentUrl = NULL, paymentId = COALESCE(?, paymentId), updated_at = datetime('now','localtime') WHERE id = ?`
      await db.run(updateSql, amount, paymentId, orderId)
      const updated = await db.get('SELECT * FROM orders WHERE id = ?', orderId)
      res.json({ ok: true, order: OrderService.toApiOrder({ ...(updated as Record<string, unknown>), items: [] }) })
      return
    }

    if (paymentStatus === 'failed') {
      // Не обнуляем уже зачтённый bank/paid неуспешной попыткой BePaid на сайте.
      if (alreadyCollected) {
        res.json({ ok: true, skipped: true, reason: 'already_collected', paymentStatus: 'failed' })
        return
      }
      const updateSql = hasPrepaymentUpdatedAt
        ? `UPDATE orders SET prepaymentStatus = 'failed', paymentMethod = 'online',
           paymentId = COALESCE(?, paymentId), updated_at = datetime('now','localtime') WHERE id = ?`
        : `UPDATE orders SET prepaymentStatus = 'failed', paymentMethod = 'online',
           paymentId = COALESCE(?, paymentId), updated_at = datetime('now','localtime') WHERE id = ?`
      await db.run(updateSql, paymentId, orderId)
      res.json({ ok: true, skipped: false, paymentStatus: 'failed' })
      return
    }

    res.json({ ok: true, skipped: true, paymentStatus })
  }

  /**
   * Создание заказа с сайта в одном запросе с файлами (multipart/form-data).
   * Поля: customerName, customerPhone, customerEmail, prepaymentAmount, customer_id, items (JSON-строка).
   * Файлы: поле "file" (можно несколько — file[] или несколько полей file).
   */
  static async createOrderFromWebsiteWithFiles(req: Request, res: Response) {
    try {
      const body = req.body || {}
      let items = body.items

      // Логируем входящие данные с сайта для отладки (без файлов)
      logger.info('createOrderFromWebsiteWithFiles: входящий запрос', {
        bodyKeys: Object.keys(body),
        itemsRawType: typeof items,
        itemsCount: Array.isArray(items) ? items.length : (typeof items === 'string' ? '(JSON string)' : 0),
        items: Array.isArray(items)
          ? items.map((it: any, i: number) => ({
              index: i,
              type: it?.type ?? null,
              paramsKeys: it?.params && typeof it.params === 'object' ? Object.keys(it.params) : [],
              price: it?.price ?? null,
              quantity: it?.quantity ?? null,
              priceType: it?.priceType ?? it?.price_type ?? null,
            }))
          : null,
      })
      if (typeof items === 'string') {
        try {
          items = JSON.parse(items)
        } catch {
          items = undefined
        }
      }
      if (Array.isArray(items) && items.length > 0) {
        logger.info('createOrderFromWebsiteWithFiles: разобранные items', {
          items: items.map((it: any, i: number) => ({
            index: i,
            type: it?.type ?? null,
            paramsKeys: it?.params && typeof it.params === 'object' ? Object.keys(it.params) : [],
            priceType: it?.priceType ?? it?.price_type ?? (it?.params && typeof it.params === 'object' ? (it.params.priceType ?? it.params.price_type) : null),
          })),
        })
      }
      const customerName = body.customerName != null ? String(body.customerName) : undefined
      const customerPhone = body.customerPhone != null ? String(body.customerPhone) : undefined
      const customerEmail = body.customerEmail != null ? String(body.customerEmail) : undefined
      const prepaymentAmount = body.prepaymentAmount != null ? Number(body.prepaymentAmount) : undefined
      const customer_id = body.customer_id != null ? Number(body.customer_id) : undefined
      const { delivery, error: deliveryError } = readWebsiteDeliveryFromBody(body)
      if (deliveryError) {
        res.status(400).json({ error: deliveryError, message: deliveryError })
        return
      }

      if (!customerName && !customerPhone) {
        res.status(400).json({
          error: 'Необходимо указать имя или телефон клиента',
          message: 'customerName or customerPhone is required'
        })
        return
      }

      let order: { id: number; [key: string]: any }
      let deductionResult: any

      if (items != null && Array.isArray(items) && items.length > 0) {
        const normalizedItems = normalizeWebsiteItems(items)
        const editorDraftPrepared = await prepareWebsiteItemsWithEditorDrafts(normalizedItems)
        const result = await OrderService.createOrderWithAutoDeduction({
          customerName,
          customerPhone,
          customerEmail,
          prepaymentAmount,
          userId: undefined,
          customer_id,
          source: 'website',
          delivery,
          items: editorDraftPrepared.items
        })
        order = result.order as any
        deductionResult = result.deductionResult
        await attachEditorDraftsToOrderItems(result.order.id, result.itemIds ?? [], editorDraftPrepared.editorDraftItems)
        await completeEditorOrderIntake({
          orderId: result.order.id,
          customerId: customer_id,
          itemIds: result.itemIds ?? [],
          editorDraftItems: editorDraftPrepared.editorDraftItems,
        })
        const rawWebsiteBonus = body.bonusSpent ?? body.bonus_spent
        const requestedWebsiteBonus = Number(String(rawWebsiteBonus ?? '').replace(',', '.'))
        if (Number.isFinite(requestedWebsiteBonus) && requestedWebsiteBonus > 0) {
          try {
            const bonusRes = await CustomerBonusService.spendForOrder(
              result.order.id,
              requestedWebsiteBonus,
              undefined,
              { fromWebsite: true },
            )
            if (bonusRes.bonusSpent > 0) {
              order.bonus_spent = bonusRes.bonusSpent
              order.bonusSpent = bonusRes.bonusSpent
            }
          } catch (err: unknown) {
            logger.warn('createOrderFromWebsiteWithFiles: не удалось учесть bonusSpent', {
              orderId: result.order.id,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
      } else {
        order = await OrderService.createOrder(
          customerName,
          customerPhone,
          customerEmail,
          prepaymentAmount,
          undefined,
          undefined,
          'website',
          customer_id
        ) as any
        if (delivery) {
          await OrderService.persistOrderDelivery(order.id, delivery)
          order = OrderService.toApiOrder({ ...(order as Record<string, unknown>), delivery, items: [] })
        }
      }
      setLastWebsiteOrderAt(Date.now())

      const files = (req as any).files as Array<{ buffer?: Buffer; originalname?: string; originalName?: string; mimetype?: string }> | undefined
      let insertedFiles: any[] = []
      if (files && files.length > 0) {
        const db = await getDb()
        for (const f of files) {
          const nameFromClient = f.originalname ?? (f as any).originalName
          const saved = saveBufferToOrderFiles(f.buffer, nameFromClient)
          if (!saved) {
            logger.warn('createOrderFromWebsiteWithFiles: пропущен пустой файл', { originalname: nameFromClient })
            continue
          }
          await db.run(
            'INSERT INTO order_files (orderId, filename, originalName, mime, size) VALUES (?, ?, ?, ?, ?)',
            order.id,
            saved.filename,
            saved.originalName,
            f.mimetype || null,
            saved.size
          )
        }
        const rows = await db.all<any>(
          'SELECT id, orderId, filename, originalName, mime, size, uploadedAt, approved, approvedAt, approvedBy FROM order_files WHERE orderId = ? ORDER BY id ASC',
          order.id
        )
        insertedFiles = rows || []
      }

      const payload: any = { order, files: insertedFiles, message: 'Заказ с сайта создан' }
      if (deductionResult !== undefined) payload.deductionResult = deductionResult
      res.status(201).json(payload)
    } catch (error: any) {
      logger.error('createOrderFromWebsiteWithFiles error', { error: error?.message, stack: error?.stack })
      if (isEditorDraftOrderError(error)) {
        res.status(400).json({
          error: getSafeServerErrorMessage('Ошибка editor draft', error),
          message: 'Invalid editor draft'
        })
        return
      }
      res.status(500).json({
        error: getSafeServerErrorMessage('Ошибка создания заказа', error),
        message: 'Internal server error'
      })
    }
  }

  static async createOrderWithAutoDeduction(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number } | undefined
      const { customerName, customerPhone, customerEmail, prepaymentAmount, items, customer_id } = req.body || {}
      
      if (!items || !Array.isArray(items)) {
        res.status(400).json({ 
          error: 'Необходимо указать массив товаров (items)' 
        })
        return
      }
      
      const result = await OrderService.createOrderWithAutoDeduction({
        customerName,
        customerPhone,
        customerEmail,
        prepaymentAmount,
        userId: authUser?.id,
        customer_id,
        items
      })
      
      res.status(201).json({
        order: result.order,
        deductionResult: result.deductionResult,
        itemIds: result.itemIds ?? [],
        message: 'Заказ создан с автоматическим списанием материалов'
      })
    } catch (error: any) {
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Ошибка создания заказа с автоматическим списанием', error),
      })
    }
  }

  static async spendOrderBonuses(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Некорректный ID заказа' })
        return
      }
      const authUser = (req as any).user as { id: number } | undefined
      const rawAmount = (req.body as { amount?: unknown })?.amount
      const amount = Number(String(rawAmount ?? '').replace(',', '.'))
      const result = await CustomerBonusService.spendForOrder(id, amount, authUser?.id)
      res.json(result)
    } catch (error: unknown) {
      if (error instanceof CustomerBonusError) {
        res.status(error.status).json({ error: error.message })
        return
      }
      logger.error(`Error spending bonuses for order ${req.params.id}`, error)
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка списания бонусов', error) })
    }
  }

  static async refundOrderBonuses(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Некорректный ID заказа' })
        return
      }
      const authUser = (req as any).user as { id: number } | undefined
      const note =
        typeof (req.body as { note?: unknown })?.note === 'string' &&
        (req.body as { note: string }).note.trim()
          ? (req.body as { note: string }).note.trim()
          : 'Возврат бонусов по заказу'
      const result = await CustomerBonusService.refundForOrder(id, note, authUser?.id)
      res.json(result)
    } catch (error: unknown) {
      if (error instanceof CustomerBonusError) {
        res.status(error.status).json({ error: error.message })
        return
      }
      logger.error(`Error refunding bonuses for order ${req.params.id}`, error)
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка возврата бонусов', error) })
    }
  }

  static async updateOrderStatus(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { status, cancel_reason } = req.body as { status: number; cancel_reason?: string }
      const authUser = (req as any).user as { id: number } | undefined
      
      logger.info(`Updating order ${id} status to ${status}`)
      const updated = await OrderService.updateOrderStatus(id, status, authUser?.id, cancel_reason)
      logger.info(`Order ${id} status updated successfully`)
      res.json(updated)
    } catch (error: any) {
      logger.error(`Error updating order ${req.params.id} status`, error)
      const message = error?.message ?? 'Ошибка обновления статуса заказа'
      const statusCode = message === 'Некорректный статус заказа' || message === 'Статус отмены назначается только через отмену заказа'
        ? 400
        : 500
      res.status(statusCode).json({ error: statusCode === 400 ? message : getSafeServerErrorMessage('Ошибка обновления статуса заказа', error) })
    }
  }

  static async updateOrderCustomer(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { customer_id } = req.body
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const customerId = customer_id === null || customer_id === undefined ? null : Number(customer_id)
      if (customerId !== null && isNaN(customerId)) {
        res.status(400).json({ error: 'Неверный ID клиента' })
        return
      }
      const updated = await OrderService.updateOrderCustomer(id, customerId)
      res.json(updated)
    } catch (error: any) {
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка обновления клиента заказа', error) })
    }
  }

  static async updateOrderDiscount(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { discount_percent } = req.body as { discount_percent: number }
      const authUser = (req as any).user as { id?: number; role?: string } | undefined
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderDiscount(id, discount_percent, authUser)
      res.json(updated)
    } catch (error: any) {
      const msg = error?.message ?? ''
      if (error?.code === 'DISCOUNT_LIMIT_EXCEEDED') {
        res.status(403).json({
          error: msg,
          code: 'DISCOUNT_LIMIT_EXCEEDED',
          limitPercent: error.limitPercent,
        })
        return
      }
      const status = msg.includes('не найден')
        ? 404
        : msg.includes('зафиксирована')
          ? 409
          : msg.includes('бонус') || msg.includes('Скидка:')
            ? 400
            : 500
      res.status(status).json({ error: status === 500 ? getSafeServerErrorMessage('Ошибка обновления скидки заказа', error) : msg })
    }
  }

  static async updateOrderPaymentChannel(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { payment_channel } = req.body as { payment_channel: string }
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderPaymentChannel(id, payment_channel)
      res.json(updated)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async updateOrderNotes(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id?: number } | undefined
      const { notes } = req.body as { notes?: string | null }
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderNotes(id, notes ?? null, authUser?.id)
      res.json(updated)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async updateOrderAssignees(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id?: number } | undefined
      const { contact_user_id, responsible_user_id } = req.body as { contact_user_id?: number | null; responsible_user_id?: number | null }
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderAssignees(id, contact_user_id, responsible_user_id, authUser?.id)
      res.json(updated)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async transferOrder(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id?: number } | undefined
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const body = req.body as {
        mode?: 'colleague' | 'pavilion'
        userId?: number
        transferContact?: boolean
        department_id?: number
        contact_user_id?: number | null
        responsible_user_id?: number | null
        executor_user_id?: number | null
      }
      if (body.mode !== 'colleague' && body.mode !== 'pavilion') {
        res.status(400).json({ error: 'mode должен быть colleague или pavilion' })
        return
      }
      const updated = await OrderService.transferOrder(id, { ...body, mode: body.mode }, authUser?.id)
      res.json(updated)
    } catch (error: any) {
      const msg = String(error?.message || '')
      const status = msg.includes('не найден') || msg.includes('не найдена') ? 404 : 400
      res.status(status).json({ error: msg || 'Ошибка передачи' })
    }
  }

  static async getOrderActivity(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const data = await OrderService.getOrderActivity(id)
      res.json(data)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async deleteOrder(req: Request, res: Response) {
    const id = Number(req.params.id)
    try {
      const authUser = (req as any).user as { id: number; role?: string } | undefined
      if (!authUser?.id || authUser.role !== 'admin') {
        res.status(403).json({ error: 'Удаление заказа из базы доступно только администратору' })
        return
      }
      const deleteReason = String((req.body as any)?.delete_reason || (req.query as any)?.delete_reason || '').trim()
      if (!deleteReason) {
        res.status(400).json({ error: 'Необходимо указать причину удаления заказа из базы' })
        return
      }

      await OrderService.permanentDeleteOrder(id, authUser.id, deleteReason)
      res.status(204).end()
    } catch (error: any) {
      logger.error('deleteOrder failed', { orderId: id, error: error?.message, stack: error?.stack })
      const status = error.message === 'Заказ не найден' ? 404 : 500
      res.status(status).json({ error: error.message })
    }
  }

  static async duplicateOrder(req: Request, res: Response) {
    try {
      const originalOrderId = Number(req.params.id)
      const newOrder = await OrderService.duplicateOrder(originalOrderId)
      res.status(201).json(newOrder)
    } catch (error: any) {
      const status = error.message === 'Заказ не найден' ? 404 : 500
      res.status(status).json({ message: error.message })
    }
  }

  static async addOrderItem(req: Request, res: Response) {
    try {
      const orderId = Number(req.params.id)
      const itemData = req.body
      
      const item = await OrderService.addOrderItem(orderId, itemData)
      res.status(201).json(item)
    } catch (error: any) {
      logger.error('Error adding order item', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to add item to order', error),
      })
    }
  }

  // Новые методы для расширенного управления заказами

  static async searchOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const q = req.query as Record<string, string | undefined>
      const departmentId = q.department_id != null ? parseInt(q.department_id, 10) : undefined
      const limit = q.limit != null ? parseInt(q.limit, 10) : undefined
      const offset = q.offset != null ? parseInt(q.offset, 10) : undefined
      const searchParams = {
        ...q,
        all: q.all === '1' || q.all === 'true',
        light: q.light === '1' || q.light === 'true',
        department_id: Number.isFinite(departmentId) ? departmentId : undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined,
      }
      const orders = await OrderService.searchOrders(authUser.id, searchParams)
      res.json(orders)
    } catch (error: any) {
      logger.error('Error searching orders', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to search orders', error),
      })
    }
  }

  static async getOrdersStats(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { dateFrom, dateTo } = req.query
      const stats = await OrderService.getOrdersStats(authUser.id, dateFrom as string, dateTo as string)
      res.json(stats)
    } catch (error: any) {
      logger.error('Error getting orders stats', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to get orders stats', error),
      })
    }
  }

  static async bulkUpdateStatus(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { orderIds, newStatus } = req.body
      
      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.status(400).json({ error: 'orderIds must be a non-empty array' })
        return
      }
      
      const result = await OrderService.bulkUpdateOrderStatus(orderIds, newStatus, authUser.id)
      res.json(result)
    } catch (error: any) {
      logger.error('Error bulk updating order status', error)
      const message = error?.message ?? 'Failed to bulk update order status'
      const statusCode = message === 'Некорректный статус заказа' || message === 'Статус отмены назначается только через отмену заказа'
        ? 400
        : 500
      res.status(statusCode).json({
        error: statusCode === 400 ? message : getSafeServerErrorMessage('Failed to bulk update order status', error),
      })
    }
  }

  static async bulkDeleteOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { orderIds, delete_reason } = req.body
      
      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.status(400).json({ error: 'orderIds must be a non-empty array' })
        return
      }
      if (authUser.role !== 'admin') {
        res.status(403).json({ error: 'Массовое удаление заказов доступно только администратору' })
        return
      }

      const reasonText = String(delete_reason || '').trim()
      if (!reasonText) {
        res.status(400).json({ error: 'Необходимо указать причину удаления заказов из базы' })
        return
      }

      const result = await OrderService.bulkDeleteOrders(orderIds, authUser.id, reasonText)
      res.json(result)
    } catch (error: any) {
      logger.error('Error bulk deleting orders', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to bulk delete orders', error),
      })
    }
  }

  static async exportOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { format = 'csv', ...searchParams } = req.query
      const data = await OrderService.exportOrders(authUser.id, format as 'csv' | 'json', searchParams)
      
      const filename = `orders_export_${new Date().toISOString().split('T')[0]}.${format}`
      const mimeType = format === 'csv' ? 'text/csv' : 'application/json'
      
      res.setHeader('Content-Type', mimeType)
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.send(data)
    } catch (error: any) {
      logger.error('Error exporting orders', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to export orders', error),
      })
    }
  }
}
