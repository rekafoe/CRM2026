import { getDb, getReadDb } from '../config/database'
import { getTableColumns, hasColumn } from '../utils/tableSchemaCache'
import { itemRowSelect, mapItemRowToItem, ItemRow } from '../models/mappers/itemMapper'
import { Item } from '../models/Item'
import { Order } from '../models/Order'
import { PhotoOrderRow } from '../models/mappers/telegramPhotoOrderMapper'
import { parseWebsiteOrderDeliveryJson } from '../types/websiteOrderDelivery'
import { notWaitingStatusSql } from '../utils/orderFulfillmentScope'
import { SQL_ITEMS_SUBTOTAL_BY_ORDER } from '../utils/orderAmountsSql'
import { completedStatusSql } from '../utils/orderStatusCatalog'
import { getTodayString } from '../utils/date'
import { contactOnlyAnyDaySql, contactOnlyOnDaySql } from '../modules/orders/orderReportVisibility'
import {
  buildOrderSearchMatchIdsSubquery,
  clampOrderSearchLimit,
  isExactOrderNumberSearch,
  orderLookupSortSql,
  parseOrderLookupId,
} from '../modules/orders/utils/orderSearchQuery'

async function bonusSpentSelectSql(): Promise<string> {
  const has = await hasColumn('orders', 'bonus_spent').catch(() => false)
  return has ? 'COALESCE(o.bonus_spent, 0) as bonus_spent' : '0 as bonus_spent'
}

function attachDeliveryFromRow<T extends { delivery_json?: string | null }>(order: T): T & { delivery?: ReturnType<typeof parseWebsiteOrderDeliveryJson> } {
  const delivery = parseWebsiteOrderDeliveryJson(order.delivery_json ?? null)
  if (!delivery) {
    const { delivery_json: _dj, ...rest } = order as T & { delivery_json?: string | null }
    return rest as T & { delivery?: ReturnType<typeof parseWebsiteOrderDeliveryJson> }
  }
  const { delivery_json: _dj, ...rest } = order
  return { ...rest, delivery } as T & { delivery?: ReturnType<typeof parseWebsiteOrderDeliveryJson> }
}

async function loadActiveExecutorOrderIds(
  db: Awaited<ReturnType<typeof getDb>>,
  userId: number,
): Promise<number[]> {
  let hasCancelled = false
  try {
    hasCancelled = await hasColumn('orders', 'is_cancelled')
  } catch { /* ignore */ }
  const cancelledSql = hasCancelled ? 'AND COALESCE(o.is_cancelled, 0) = 0' : ''
  const rows = await db.all<{ orderId: number }>(
    `SELECT DISTINCT i.orderId as orderId
       FROM items i
       JOIN orders o ON o.id = i.orderId
      WHERE i.executor_user_id = ?
        AND i.orderId IS NOT NULL
        ${cancelledSql}`,
    [userId],
  )
  const ids: number[] = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = Number(row.orderId)
    if (Number.isFinite(id)) ids.push(id)
  }
  return ids
}

type ListAllOrdersOptions = {
  statuses?: number[]
  departmentId?: number
  customerId?: number
  /** Ограничение размера пула (по умолчанию без лимита для обратной совместимости внутренних вызовов) */
  limit?: number
  useReadDb?: boolean
}

/** Имя колонки принтера в items (на проде может быть printer_id). Кэш на время жизни процесса. */
let itemPrinterColCache: string | null = null
let itemHasExecutorColCache: boolean | null = null

async function getItemSelectWithPrinterCol(db: Awaited<ReturnType<typeof getDb>>): Promise<string> {
  if (itemPrinterColCache === null || itemHasExecutorColCache === null) {
    try {
      const raw = await db.all<{ name: string }>('PRAGMA table_info(items)')
      const cols: Array<{ name: string }> = Array.isArray(raw) ? raw : []
      const printerCol = cols.find((c) => c.name.toLowerCase().includes('printer'))
      itemPrinterColCache = printerCol?.name ?? 'printerId'
      itemHasExecutorColCache = cols.some((c) => c.name === 'executor_user_id')
    } catch {
      itemPrinterColCache = 'printerId'
      itemHasExecutorColCache = false
    }
  }
  const executorSel = itemHasExecutorColCache ? ', executor_user_id' : ', NULL as executor_user_id'
  return `id, orderId, type, params, price, quantity, ${itemPrinterColCache}, sides, sheets, waste, clicks${executorSel}`
}

/** Если type — числовая строка (ID продукта с сайта), подставляем имя из products. */
async function enrichItemsWithProductNames(
  items: Item[],
  dbOverride?: Awaited<ReturnType<typeof getDb>>,
): Promise<Item[]> {
  const numericTypes = [...new Set(
    items
      .map((i) => i.type != null ? String(i.type).trim() : '')
      .filter((t) => /^\d+$/.test(t))
  )].map((t) => parseInt(t, 10))
  if (numericTypes.length === 0) return items

  const db = dbOverride ?? (await getDb())
  let idToName: Map<number, string>
  try {
    const placeholders = numericTypes.map(() => '?').join(',')
    const rows = await db.all<{ id: number; name: string }>(
      `SELECT id, name FROM products WHERE id IN (${placeholders})`,
      ...numericTypes
    )
    idToName = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.id, r.name]))
  } catch {
    return items
  }

  return items.map((item) => {
    const t = item.type != null ? String(item.type).trim() : ''
    if (!/^\d+$/.test(t)) return item
    const productId = parseInt(t, 10)
    const name = idToName.get(productId)
    if (!name) return item
    return { ...item, type: name }
  })
}

export const OrderRepository = {
  async getItemsByOrderId(orderId: number): Promise<Item[]> {
    const db = await getDb()
    try {
      const selectList = await getItemSelectWithPrinterCol(db)
      const rows = await db.all<ItemRow>(
        `SELECT ${selectList} FROM items WHERE orderId = ?`,
        orderId
      )
      const items = Array.isArray(rows) ? rows.map(mapItemRowToItem) : []
      return enrichItemsWithProductNames(items, db)
    } catch (e: any) {
      // On fresh/partial DB some tables may be missing; don't break /api/orders
      console.warn('[OrderRepository] getItemsByOrderId failed:', e?.message || e)
      return []
    }
  },

  /**
   * Загружает items для нескольких заказов одним запросом (устранение N+1).
   * Возвращает Map<orderId, Item[]>.
   */
  async getItemsByOrderIds(
    orderIds: number[],
    options?: { useReadDb?: boolean },
  ): Promise<Map<number, Item[]>> {
    const map = new Map<number, Item[]>()
    if (orderIds.length === 0) return map

    const db =
      options?.useReadDb && typeof getReadDb === 'function'
        ? await getReadDb()
        : await getDb()
    try {
      const selectList = await getItemSelectWithPrinterCol(db)
      const CHUNK_SIZE = 500
      for (let i = 0; i < orderIds.length; i += CHUNK_SIZE) {
        const chunk = orderIds.slice(i, i + CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(',')
        const rows = await db.all<ItemRow>(
          `SELECT ${selectList} FROM items WHERE orderId IN (${placeholders})`,
          ...chunk
        )
        for (const row of Array.isArray(rows) ? rows : []) {
          const item = mapItemRowToItem(row)
          const list = map.get(row.orderId) ?? []
          list.push(item)
          map.set(row.orderId, list)
        }
      }
      const allItems = [...map.values()].flat()
      const enriched = await enrichItemsWithProductNames(allItems, db)
      let idx = 0
      for (const orderId of map.keys()) {
        const count = map.get(orderId)!.length
        map.set(orderId, enriched.slice(idx, idx + count))
        idx += count
      }
      return map
    } catch (e: any) {
      console.warn('[OrderRepository] getItemsByOrderIds failed:', e?.message || e)
      return map
    }
  },

  async listUserOrders(userId: number, options?: { date?: string }): Promise<Order[]> {
    const db = await getDb()
    let hasPaymentChannel = false
    let hasIsInternal = false
    let hasNotes = false
    let hasDeliveryJson = false
    let hasExecutorUserId = false
    let hasContactUserId = false
    let hasResponsibleUserId = false
    let hasOpenedOn = false
    let hasDiscountSource = false
    let customerCols = new Set<string>()
    try {
      hasPaymentChannel = await hasColumn('orders', 'payment_channel')
      hasIsInternal = await hasColumn('orders', 'is_internal')
      hasNotes = await hasColumn('orders', 'notes')
      hasDeliveryJson = await hasColumn('orders', 'delivery_json')
      hasExecutorUserId = await hasColumn('items', 'executor_user_id')
      hasContactUserId = await hasColumn('orders', 'contact_user_id')
      hasResponsibleUserId = await hasColumn('orders', 'responsible_user_id')
      hasOpenedOn = await hasColumn('orders', 'opened_on')
      hasDiscountSource = await hasColumn('orders', 'discount_source')
      customerCols = await getTableColumns('customers').catch(() => new Set<string>())
    } catch { /* ignore */ }
    const bonusSpentSel = await bonusSpentSelectSql()
    const paymentChannelSel = hasPaymentChannel
      ? (hasIsInternal ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel" : "COALESCE(o.payment_channel, 'cash') as payment_channel")
      : "'cash' as payment_channel"
    const notesSel = hasNotes ? 'o.notes' : 'NULL as notes'
    const deliverySel = hasDeliveryJson ? 'o.delivery_json' : 'NULL as delivery_json'
    const contactSel = hasContactUserId ? 'o.contact_user_id' : 'NULL as contact_user_id'
    const responsibleSel = hasResponsibleUserId ? 'o.responsible_user_id' : 'NULL as responsible_user_id'
    const openedSel = hasOpenedOn ? 'o.opened_on' : 'NULL as opened_on'
    const discountSourceSel = hasDiscountSource ? 'o.discount_source' : 'NULL as discount_source'
    const customerNotesSel = customerCols.has('notes') ? 'c.notes as customer__notes' : 'NULL as customer__notes'
    const customerDiscountSel = customerCols.has('discount_percent')
      ? 'COALESCE(c.discount_percent, 0) as customer__discount_percent'
      : '0 as customer__discount_percent'

    // Без correlated EXISTS: один SELECT id, затем IN — иначе SQLite сканит items на каждую строку orders.
    // Отменённые не входят: снятие заказа с отчёта не должно оставлять пользователя исполнителем.
    const executorOrderIds = new Set<number>()
    if (hasExecutorUserId) {
      try {
        for (const id of await loadActiveExecutorOrderIds(db, userId)) executorOrderIds.add(id)
      } catch { /* ignore */ }
    }

    const day = options?.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date.slice(0, 10))
      ? options.date.slice(0, 10)
      : null
    const todayLocal = getTodayString()

    // Завершённые/отменённые не тащим в «сегодня» как чужие executor-заказы.
    const terminalStatusIds = new Set<number>([7])
    try {
      const stRows = await db.all<{ id: number; name: string }>(
        `SELECT id, name FROM order_statuses`
      )
      for (const row of Array.isArray(stRows) ? stRows : []) {
        const name = String(row.name || '').trim().toLowerCase()
        if (
          name.includes('заверш') ||
          name.includes('выполнен') ||
          name.includes('выдан') ||
          name.includes('отмен')
        ) {
          const id = Number(row.id)
          if (Number.isFinite(id)) terminalStatusIds.add(id)
        }
      }
    } catch { /* ignore */ }
    const terminalIds = Array.from(terminalStatusIds)
    let hasIsCancelled = false
    try {
      hasIsCancelled = await hasColumn('orders', 'is_cancelled')
    } catch { /* ignore */ }

    const whereParts: string[] = []
    const whereParams: Array<string | number> = []
    const execIds = executorOrderIds.size > 0 ? Array.from(executorOrderIds) : []
    const execInSql = execIds.length > 0 ? `o.id IN (${execIds.map(() => '?').join(',')})` : null
    const createdDateSql = `date(COALESCE(o.created_at, o.createdAt))`
    const contactDaySql = hasContactUserId ? contactOnlyOnDaySql({ hasOpenedOn }) : ''
    const contactAnySql = hasContactUserId ? contactOnlyAnyDaySql() : ''
    if (hasIsCancelled) {
      whereParts.push('COALESCE(o.is_cancelled, 0) = 0')
    }

    if (day && execInSql && day === todayLocal) {
      // Свои за сегодня
      // + чужие, где я исполнитель: созданные сегодня ИЛИ ещё «живые» (не завершён/отменён)
      const activeExtra = [
        hasIsCancelled ? 'COALESCE(o.is_cancelled, 0) = 0' : null,
        terminalIds.length > 0
          ? `o.status NOT IN (${terminalIds.map(() => '?').join(',')})`
          : null,
      ].filter(Boolean).join(' AND ')
      whereParts.push(
        `((o.userId = ? AND ${createdDateSql} = date(?))
          OR (
            ${execInSql}
            AND (
              ${createdDateSql} = date(?)
              OR (${activeExtra || '1=1'})
            )
          )
          ${contactDaySql ? `OR ${contactDaySql}` : ''})`,
      )
      whereParams.push(userId, day, ...execIds, day)
      if (terminalIds.length > 0 && activeExtra.includes('NOT IN')) {
        whereParams.push(...terminalIds)
      }
      if (contactDaySql) whereParams.push(userId, day)
    } else if (day) {
      const ownerOrExec = execInSql ? `(o.userId = ? OR ${execInSql})` : 'o.userId = ?'
      whereParts.push(
        `((${ownerOrExec} AND ${createdDateSql} = date(?))${contactDaySql ? ` OR ${contactDaySql}` : ''})`,
      )
      if (execInSql) whereParams.push(userId, ...execIds, day)
      else whereParams.push(userId, day)
      if (contactDaySql) whereParams.push(userId, day)
    } else if (execInSql || contactAnySql) {
      whereParts.push(`(o.userId = ?${execInSql ? ` OR ${execInSql}` : ''}${contactAnySql ? ` OR ${contactAnySql}` : ''})`)
      whereParams.push(userId)
      if (execInSql) whereParams.push(...execIds)
      if (contactAnySql) whereParams.push(userId)
    } else {
      whereParts.push('o.userId = ?')
      whereParams.push(userId)
    }

    const orders = await db.all<any>(
      `SELECT 
        o.id, 
        CASE 
          WHEN o.source = 'website' THEN 'site-ord-' || o.id
          ELSE o.number
        END as number,
        o.status, COALESCE(o.created_at, o.createdAt) as created_at, o.customerName, o.customerPhone, o.customerEmail, 
        o.prepaymentAmount, o.prepaymentStatus, o.paymentUrl, o.paymentId, o.paymentMethod, o.userId,
        ${contactSel},
        ${responsibleSel},
        ${openedSel},
        o.source, o.customer_id, COALESCE(o.discount_percent, 0) as discount_percent,
        ${discountSourceSel},
        ${bonusSpentSel},
        ${paymentChannelSel},
        ${notesSel},
        ${deliverySel},
        ${hasIsCancelled ? 'o.is_cancelled' : '0 as is_cancelled'},
        0 as assigned_as_executor,
        c.id as customer__id,
        c.first_name as customer__first_name,
        c.last_name as customer__last_name,
        c.middle_name as customer__middle_name,
        c.company_name as customer__company_name,
        c.legal_name as customer__legal_name,
        c.authorized_person as customer__authorized_person,
        c.phone as customer__phone,
        c.email as customer__email,
        ${customerNotesSel},
        ${customerDiscountSel}
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY o.id DESC`,
      ...whereParams
    )
    // Преобразуем плоские поля customer__ в объект customer
    return orders.map((row: any) => {
      const { 
        customer__id, customer__first_name, customer__last_name, customer__middle_name,
        customer__company_name, customer__legal_name, customer__authorized_person,
        customer__phone, customer__email, customer__notes, customer__discount_percent,
        ...order 
      } = row

      const oid = Number(order.id)
      const isOwner = Number(order.userId) === userId
      order.assigned_as_executor = !isOwner && executorOrderIds.has(oid) ? 1 : 0
      
      if (customer__id) {
        order.customer = {
          id: customer__id,
          first_name: customer__first_name,
          last_name: customer__last_name,
          middle_name: customer__middle_name,
          company_name: customer__company_name,
          legal_name: customer__legal_name,
          authorized_person: customer__authorized_person,
          phone: customer__phone,
          email: customer__email,
          ...(customer__notes ? { notes: customer__notes } : {}),
          discount_percent: Number(customer__discount_percent) > 0 ? Number(customer__discount_percent) : 0,
        }
      }
      return attachDeliveryFromRow(order)
    }) as unknown as Order[]
  },

  /** Заказы пользователя, выданные в указанную дату (status = 7 Завершён). Дата выдачи — только debt_closed_events.closed_date. */
  async listUserOrdersIssuedOn(userId: number, dateYmd: string): Promise<Order[]> {
    const db = await getDb()
    const d = dateYmd.slice(0, 10)
    let hasPaymentChannel = false
    let hasIsInternal = false
    let hasNotes = false
    let customerCols = new Set<string>()
    try {
      hasPaymentChannel = await hasColumn('orders', 'payment_channel')
      hasIsInternal = await hasColumn('orders', 'is_internal')
      hasNotes = await hasColumn('orders', 'notes')
      customerCols = await getTableColumns('customers').catch(() => new Set<string>())
    } catch { /* ignore */ }
    const bonusSpentSel = await bonusSpentSelectSql()
    const paymentChannelSel = hasPaymentChannel
      ? (hasIsInternal ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel" : "COALESCE(o.payment_channel, 'cash') as payment_channel")
      : "'cash' as payment_channel"
    const notesSel = hasNotes ? 'o.notes' : 'NULL as notes'
    const customerNotesSel = customerCols.has('notes') ? 'c.notes as customer__notes' : 'NULL as customer__notes'
    const customerDiscountSel = customerCols.has('discount_percent')
      ? 'COALESCE(c.discount_percent, 0) as customer__discount_percent'
      : '0 as customer__discount_percent'
    const orders = await db.all<any>(
      `SELECT 
        o.id, 
        CASE WHEN o.source = 'website' THEN 'site-ord-' || o.id ELSE o.number END as number,
        o.status, COALESCE(o.created_at, o.createdAt) as created_at, o.customerName, o.customerPhone, o.customerEmail, 
        o.prepaymentAmount, o.prepaymentStatus, o.paymentUrl, o.paymentId, o.paymentMethod, o.userId,
        o.source, o.customer_id, COALESCE(o.discount_percent, 0) as discount_percent,
        ${bonusSpentSel},
        ${paymentChannelSel},
        ${notesSel},
        c.id as customer__id, c.first_name as customer__first_name, c.last_name as customer__last_name,
        c.middle_name as customer__middle_name, c.company_name as customer__company_name,
        c.legal_name as customer__legal_name, c.authorized_person as customer__authorized_person,
        c.phone as customer__phone, c.email as customer__email,
        ${customerNotesSel}, ${customerDiscountSel}
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE (o.userId = ? OR EXISTS (
        SELECT 1 FROM user_order_page_orders uopo
        JOIN user_order_pages uop ON uopo.page_id = uop.id
        WHERE uopo.order_id = o.id AND uopo.order_type = 'website' AND uop.user_id = ?
      )) AND ${completedStatusSql('o.status')}
        AND EXISTS (SELECT 1 FROM debt_closed_events d WHERE d.order_id = o.id AND d.closed_date = ?)
      ORDER BY o.id DESC`,
      userId,
      userId,
      d
    )
    return OrderRepository.mapOrdersWithCustomer(orders)
  },

  /**
   * Выданные за дату: владельческие (userId) + выданные этим юзером (debt_closed_events.issued_by).
   * Поле issued_by_me = 1, если заказ выдал текущий пользователь.
   */
  async listOrdersIssuedOnIncludingIssuedBy(userId: number, dateYmd: string): Promise<Order[]> {
    const db = await getDb()
    const d = dateYmd.slice(0, 10)
    let hasIssuedBy = false
    try {
      hasIssuedBy = await hasColumn('debt_closed_events', 'issued_by_user_id')
    } catch {
      /* ignore */
    }
    if (!hasIssuedBy) {
      return OrderRepository.listUserOrdersIssuedOn(userId, dateYmd)
    }
    let hasPaymentChannel = false
    let hasIsInternal = false
    let hasNotes = false
    let customerCols = new Set<string>()
    try {
      hasPaymentChannel = await hasColumn('orders', 'payment_channel')
      hasIsInternal = await hasColumn('orders', 'is_internal')
      hasNotes = await hasColumn('orders', 'notes')
      customerCols = await getTableColumns('customers').catch(() => new Set<string>())
    } catch { /* ignore */ }
    const bonusSpentSel = await bonusSpentSelectSql()
    const paymentChannelSel = hasPaymentChannel
      ? (hasIsInternal ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel" : "COALESCE(o.payment_channel, 'cash') as payment_channel")
      : "'cash' as payment_channel"
    const notesSel = hasNotes ? 'o.notes' : 'NULL as notes'
    const customerNotesSel = customerCols.has('notes') ? 'c.notes as customer__notes' : 'NULL as customer__notes'
    const customerDiscountSel = customerCols.has('discount_percent')
      ? 'COALESCE(c.discount_percent, 0) as customer__discount_percent'
      : '0 as customer__discount_percent'
    const orders = await db.all<any>(
      `SELECT 
        o.id, 
        CASE WHEN o.source = 'website' THEN 'site-ord-' || o.id ELSE o.number END as number,
        o.status, COALESCE(o.created_at, o.createdAt) as created_at, o.customerName, o.customerPhone, o.customerEmail, 
        o.prepaymentAmount, o.prepaymentStatus, o.paymentUrl, o.paymentId, o.paymentMethod, o.userId,
        o.source, o.customer_id, COALESCE(o.discount_percent, 0) as discount_percent,
        ${bonusSpentSel},
        ${paymentChannelSel},
        ${notesSel},
        c.id as customer__id, c.first_name as customer__first_name, c.last_name as customer__last_name,
        c.middle_name as customer__middle_name, c.company_name as customer__company_name,
        c.legal_name as customer__legal_name, c.authorized_person as customer__authorized_person,
        c.phone as customer__phone, c.email as customer__email,
        ${customerNotesSel}, ${customerDiscountSel},
        EXISTS (
          SELECT 1 FROM debt_closed_events d 
          WHERE d.order_id = o.id AND d.closed_date = ? AND d.issued_by_user_id = ?
        ) AS issued_by_me
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE ${completedStatusSql('o.status')}
        AND EXISTS (SELECT 1 FROM debt_closed_events d3 WHERE d3.order_id = o.id AND d3.closed_date = ?)
        AND (
          o.userId = ?
          OR EXISTS (
            SELECT 1 FROM user_order_page_orders uopo
            JOIN user_order_pages uop ON uopo.page_id = uop.id
            WHERE uopo.order_id = o.id AND uopo.order_type = 'website' AND uop.user_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM debt_closed_events d2 
            WHERE d2.order_id = o.id AND d2.closed_date = ? AND d2.issued_by_user_id = ?
          )
        )
      ORDER BY o.id DESC`,
      d,
      userId,
      d,
      userId,
      userId,
      d,
      userId
    )
    return OrderRepository.mapOrdersWithCustomer(orders)
  },

  /** Все заказы, выданные в указанную дату (без фильтра по userId). Дата выдачи — только debt_closed_events.closed_date. */
  async listAllOrdersIssuedOn(dateYmd: string): Promise<Order[]> {
    const db = await getDb()
    const d = dateYmd.slice(0, 10)
    let hasPaymentChannel = false
    let hasIsInternal = false
    let hasNotes = false
    let customerCols = new Set<string>()
    try {
      hasPaymentChannel = await hasColumn('orders', 'payment_channel')
      hasIsInternal = await hasColumn('orders', 'is_internal')
      hasNotes = await hasColumn('orders', 'notes')
      customerCols = await getTableColumns('customers').catch(() => new Set<string>())
    } catch { /* ignore */ }
    const bonusSpentSel = await bonusSpentSelectSql()
    const paymentChannelSel = hasPaymentChannel
      ? (hasIsInternal ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel" : "COALESCE(o.payment_channel, 'cash') as payment_channel")
      : "'cash' as payment_channel"
    const notesSel = hasNotes ? 'o.notes' : 'NULL as notes'
    const customerNotesSel = customerCols.has('notes') ? 'c.notes as customer__notes' : 'NULL as customer__notes'
    const customerDiscountSel = customerCols.has('discount_percent')
      ? 'COALESCE(c.discount_percent, 0) as customer__discount_percent'
      : '0 as customer__discount_percent'
    const orders = await db.all<any>(
      `SELECT 
        o.id, 
        CASE WHEN o.source = 'website' THEN 'site-ord-' || o.id ELSE o.number END as number,
        o.status, COALESCE(o.created_at, o.createdAt) as created_at, o.customerName, o.customerPhone, o.customerEmail, 
        o.prepaymentAmount, o.prepaymentStatus, o.paymentUrl, o.paymentId, o.paymentMethod, o.userId,
        o.source, o.customer_id, COALESCE(o.discount_percent, 0) as discount_percent,
        ${bonusSpentSel},
        ${paymentChannelSel},
        ${notesSel},
        c.id as customer__id, c.first_name as customer__first_name, c.last_name as customer__last_name,
        c.middle_name as customer__middle_name, c.company_name as customer__company_name,
        c.legal_name as customer__legal_name, c.authorized_person as customer__authorized_person,
        c.phone as customer__phone, c.email as customer__email,
        ${customerNotesSel}, ${customerDiscountSel}
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE ${completedStatusSql('o.status')}
        AND EXISTS (SELECT 1 FROM debt_closed_events d WHERE d.order_id = o.id AND d.closed_date = ?)
      ORDER BY o.id DESC`,
      d
    )
    return OrderRepository.mapOrdersWithCustomer(orders)
  },

  mapOrdersWithCustomer(orders: any[]): Order[] {
    return orders.map((row: any) => {
      const {
        customer__id, customer__first_name, customer__last_name, customer__middle_name,
        customer__company_name, customer__legal_name, customer__authorized_person,
        customer__phone, customer__email, customer__notes, customer__discount_percent,
        ...order
      } = row
      if (customer__id) {
        order.customer = {
          id: customer__id,
          first_name: customer__first_name,
          last_name: customer__last_name,
          middle_name: customer__middle_name,
          company_name: customer__company_name,
          legal_name: customer__legal_name,
          authorized_person: customer__authorized_person,
          phone: customer__phone,
          email: customer__email,
          ...(customer__notes ? { notes: customer__notes } : {}),
          discount_percent: Number(customer__discount_percent) > 0 ? Number(customer__discount_percent) : 0,
        }
      }
      return attachDeliveryFromRow(order)
    }) as unknown as Order[]
  },

  /** Все заказы (для пула): без фильтра по userId. Номер заказа — всегда из БД (ORD-XXXX). */
  async listAllOrders(options: ListAllOrdersOptions = {}): Promise<Order[]> {
    const db =
      options.useReadDb && typeof getReadDb === 'function'
        ? await getReadDb()
        : await getDb()
    let hasIsCancelled = false
    let hasPaymentChannel = false
    let hasIsInternal = false
    let hasNotes = false
    let hasContactUserId = false
    let hasResponsibleUserId = false
    let hasDeliveryJson = false
    let hasFulfillmentDept = false
    let hasDepartmentsTable = false
    let hasDeptCode = false
    let hasUsersDepartmentId = false
    let hasOpenedOn = false
    let hasDiscountSource = false
    let hasDiscountLocked = false
    let customerCols = new Set<string>()
    try {
      const [orderCols, custCols, deptCols, userCols] = await Promise.all([
        getTableColumns('orders').catch(() => new Set<string>()),
        getTableColumns('customers').catch(() => new Set<string>()),
        getTableColumns('departments').catch(() => new Set<string>()),
        getTableColumns('users').catch(() => new Set<string>()),
      ])
      hasIsCancelled = orderCols.has('is_cancelled')
      hasPaymentChannel = orderCols.has('payment_channel')
      hasIsInternal = orderCols.has('is_internal')
      hasNotes = orderCols.has('notes')
      hasContactUserId = orderCols.has('contact_user_id')
      hasResponsibleUserId = orderCols.has('responsible_user_id')
      hasDeliveryJson = orderCols.has('delivery_json')
      hasFulfillmentDept = orderCols.has('fulfillment_department_id')
      hasOpenedOn = orderCols.has('opened_on')
      hasDiscountSource = orderCols.has('discount_source')
      hasDiscountLocked = orderCols.has('discount_locked')
      customerCols = custCols
      if (hasFulfillmentDept && deptCols.size > 0) {
        hasDepartmentsTable = true
        hasDeptCode = deptCols.has('code')
      }
      hasUsersDepartmentId = userCols.has('department_id')
    } catch { /* ignore */ }
    const isCancelledSel = hasIsCancelled ? 'o.is_cancelled' : '0 as is_cancelled'
    const bonusSpentSel = await bonusSpentSelectSql()
    const paymentChannelSel = hasPaymentChannel
      ? (hasIsInternal ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel" : "COALESCE(o.payment_channel, 'cash') as payment_channel")
      : "'cash' as payment_channel"
    const notesSel = hasNotes ? 'o.notes' : 'NULL as notes'
    const deliverySel = hasDeliveryJson ? 'o.delivery_json' : 'NULL as delivery_json'
    const contactUserIdSel = hasContactUserId ? 'o.contact_user_id' : 'NULL as contact_user_id'
    const responsibleUserIdSel = hasResponsibleUserId ? 'o.responsible_user_id' : 'NULL as responsible_user_id'
    const openedOnSel = hasOpenedOn ? 'o.opened_on' : 'NULL as opened_on'
    const discountSourceSel = hasDiscountSource ? 'o.discount_source' : 'NULL as discount_source'
    const discountLockedSel = hasDiscountLocked ? 'o.discount_locked' : '0 as discount_locked'
    const customerTypeSel = customerCols.has('type') ? 'c.type as customer__type' : 'NULL as customer__type'
    const customerTaxIdSel = customerCols.has('tax_id') ? 'c.tax_id as customer__tax_id' : 'NULL as customer__tax_id'
    const customerNotesSel = customerCols.has('notes') ? 'c.notes as customer__notes' : 'NULL as customer__notes'
    const customerDiscountSel = customerCols.has('discount_percent')
      ? 'COALESCE(c.discount_percent, 0) as customer__discount_percent'
      : '0 as customer__discount_percent'
    const canJoinDepartments = hasFulfillmentDept && hasDepartmentsTable
    const fulfillmentSel = canJoinDepartments
      ? `o.fulfillment_department_id, d.name as fulfillment_department_name, ${hasDeptCode ? 'd.code' : 'NULL'} as fulfillment_department_code`
      : hasFulfillmentDept
        ? `o.fulfillment_department_id, NULL as fulfillment_department_name, NULL as fulfillment_department_code`
        : `NULL as fulfillment_department_id, NULL as fulfillment_department_name, NULL as fulfillment_department_code`
    const deptJoin = canJoinDepartments ? 'LEFT JOIN departments d ON d.id = o.fulfillment_department_id' : ''
    const whereParts: string[] = []
    const queryParams: number[] = []
    if (options.statuses?.length) {
      const placeholders = options.statuses.map(() => '?').join(',')
      whereParts.push(`o.status IN (${placeholders})`)
      queryParams.push(...options.statuses)
    }
    if (options.customerId != null && Number.isFinite(options.customerId)) {
      whereParts.push('o.customer_id = ?')
      queryParams.push(options.customerId)
    }
    if (options.departmentId != null && Number.isFinite(options.departmentId) && hasFulfillmentDept) {
      if (hasUsersDepartmentId) {
        whereParts.push(
          `(o.fulfillment_department_id = ? OR (o.fulfillment_department_id IS NULL AND o.userId IN (SELECT id FROM users WHERE department_id = ?)))`
        )
        queryParams.push(options.departmentId, options.departmentId)
      } else {
        whereParts.push(`o.fulfillment_department_id = ?`)
        queryParams.push(options.departmentId)
      }
    }
    const whereClause = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''
    const limit = options.limit != null && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.floor(options.limit), 500)
      : null
    const limitSql = limit != null ? ` LIMIT ${limit}` : ''
    const orders = await db.all<any>(
      `SELECT 
        o.id, 
        o.number,
        o.status, COALESCE(o.created_at, o.createdAt) as created_at, o.customerName, o.customerPhone, o.customerEmail, 
        o.prepaymentAmount, o.prepaymentStatus, o.paymentUrl, o.paymentId, o.paymentMethod, o.userId,
        ${contactUserIdSel},
        ${responsibleUserIdSel},
        ${openedOnSel},
        o.source, o.customer_id, COALESCE(o.discount_percent, 0) as discount_percent,
        ${discountSourceSel},
        ${discountLockedSel},
        ${bonusSpentSel},
        ${paymentChannelSel},
        ${notesSel},
        ${deliverySel},
        ${fulfillmentSel},
        ${isCancelledSel},
        c.id as customer__id,
        ${customerTypeSel},
        ${customerTaxIdSel},
        c.first_name as customer__first_name,
        c.last_name as customer__last_name,
        c.middle_name as customer__middle_name,
        c.company_name as customer__company_name,
        c.legal_name as customer__legal_name,
        c.authorized_person as customer__authorized_person,
        c.phone as customer__phone,
        c.email as customer__email,
        ${customerNotesSel},
        ${customerDiscountSel}
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      ${deptJoin}
      ${whereClause}
      ORDER BY o.id DESC${limitSql}`,
      ...queryParams
    )
    return orders.map((row: any) => {
      const {
        customer__id, customer__type, customer__tax_id,
        customer__first_name, customer__last_name, customer__middle_name,
        customer__company_name, customer__legal_name, customer__authorized_person,
        customer__phone, customer__email, customer__notes, customer__discount_percent,
        ...order
      } = row
      if (customer__id) {
        order.customer = {
          id: customer__id,
          ...(customer__type != null ? { type: customer__type } : {}),
          ...(customer__tax_id != null ? { tax_id: customer__tax_id } : {}),
          first_name: customer__first_name,
          last_name: customer__last_name,
          middle_name: customer__middle_name,
          company_name: customer__company_name,
          legal_name: customer__legal_name,
          authorized_person: customer__authorized_person,
          phone: customer__phone,
          email: customer__email,
          ...(customer__notes ? { notes: customer__notes } : {}),
          discount_percent: Number(customer__discount_percent) > 0 ? Number(customer__discount_percent) : 0,
        }
      }
      return attachDeliveryFromRow(order)
    }) as unknown as Order[]
  },

  async getOrderById(id: number, options?: { useReadDb?: boolean }): Promise<Order | null> {
    const db =
      options?.useReadDb && typeof getReadDb === 'function'
        ? await getReadDb()
        : await getDb()
    let hasIsCancelled = false
    let hasPaymentChannel = false
    let hasIsInternal = false
    let hasNotes = false
    let hasContactUserId = false
    let hasResponsibleUserId = false
    let hasDeliveryJson = false
    let hasFulfillmentDept = false
    let hasDepartmentsTable = false
    let hasDeptCode = false
    let hasOpenedOn = false
    let hasPrepaymentUpdatedAt = false
    let hasDiscountSource = false
    let hasDiscountLocked = false
    let hasActualCompletion = false
    let customerCols = new Set<string>()
    try {
      const [orderCols, custCols, deptCols] = await Promise.all([
        getTableColumns('orders').catch(() => new Set<string>()),
        getTableColumns('customers').catch(() => new Set<string>()),
        getTableColumns('departments').catch(() => new Set<string>()),
      ])
      hasIsCancelled = orderCols.has('is_cancelled')
      hasPaymentChannel = orderCols.has('payment_channel')
      hasIsInternal = orderCols.has('is_internal')
      hasNotes = orderCols.has('notes')
      hasContactUserId = orderCols.has('contact_user_id')
      hasResponsibleUserId = orderCols.has('responsible_user_id')
      hasDeliveryJson = orderCols.has('delivery_json')
      hasFulfillmentDept = orderCols.has('fulfillment_department_id')
      hasOpenedOn = orderCols.has('opened_on')
      hasPrepaymentUpdatedAt = orderCols.has('prepaymentUpdatedAt')
      hasDiscountSource = orderCols.has('discount_source')
      hasDiscountLocked = orderCols.has('discount_locked')
      hasActualCompletion = orderCols.has('actualCompletion')
      customerCols = custCols
      if (hasFulfillmentDept && deptCols.size > 0) {
        hasDepartmentsTable = true
        hasDeptCode = deptCols.has('code')
      }
    } catch { /* ignore */ }
    const isCancelledSel = hasIsCancelled ? 'o.is_cancelled' : '0 as is_cancelled'
    const bonusSpentSel = await bonusSpentSelectSql()
    const paymentChannelSel = hasPaymentChannel
      ? (hasIsInternal ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel" : "COALESCE(o.payment_channel, 'cash') as payment_channel")
      : "'cash' as payment_channel"
    const notesSel = hasNotes ? 'o.notes' : 'NULL as notes'
    const deliverySel = hasDeliveryJson ? 'o.delivery_json' : 'NULL as delivery_json'
    const contactUserIdSel = hasContactUserId ? 'o.contact_user_id' : 'NULL as contact_user_id'
    const responsibleUserIdSel = hasResponsibleUserId ? 'o.responsible_user_id' : 'NULL as responsible_user_id'
    const openedOnSel = hasOpenedOn ? 'o.opened_on' : 'NULL as opened_on'
    const prepayUpdatedSel = hasPrepaymentUpdatedAt ? 'o.prepaymentUpdatedAt' : 'NULL as prepaymentUpdatedAt'
    const discountSourceSel = hasDiscountSource ? 'o.discount_source' : 'NULL as discount_source'
    const discountLockedSel = hasDiscountLocked ? 'o.discount_locked' : '0 as discount_locked'
    const actualCompletionSel = hasActualCompletion ? 'o.actualCompletion' : 'NULL as actualCompletion'
    const customerTypeSel = customerCols.has('type') ? 'c.type as customer__type' : 'NULL as customer__type'
    const customerTaxIdSel = customerCols.has('tax_id') ? 'c.tax_id as customer__tax_id' : 'NULL as customer__tax_id'
    const customerNotesSel = customerCols.has('notes') ? 'c.notes as customer__notes' : 'NULL as customer__notes'
    const customerDiscountSel = customerCols.has('discount_percent')
      ? 'COALESCE(c.discount_percent, 0) as customer__discount_percent'
      : '0 as customer__discount_percent'
    const canJoinDepartments = hasFulfillmentDept && hasDepartmentsTable
    const fulfillmentSel = canJoinDepartments
      ? `o.fulfillment_department_id, d.name as fulfillment_department_name, ${hasDeptCode ? 'd.code' : 'NULL'} as fulfillment_department_code`
      : hasFulfillmentDept
        ? `o.fulfillment_department_id, NULL as fulfillment_department_name, NULL as fulfillment_department_code`
        : `NULL as fulfillment_department_id, NULL as fulfillment_department_name, NULL as fulfillment_department_code`
    const deptJoin = canJoinDepartments ? 'LEFT JOIN departments d ON d.id = o.fulfillment_department_id' : ''

    const row = await db.get<any>(
      `SELECT
        o.id,
        o.number,
        o.status, COALESCE(o.created_at, o.createdAt) as created_at, o.customerName, o.customerPhone, o.customerEmail,
        o.prepaymentAmount, o.prepaymentStatus, ${prepayUpdatedSel}, o.paymentUrl, o.paymentId, o.paymentMethod, o.userId,
        ${contactUserIdSel},
        ${responsibleUserIdSel},
        ${openedOnSel},
        ${actualCompletionSel},
        o.source, o.customer_id, COALESCE(o.discount_percent, 0) as discount_percent,
        ${discountSourceSel},
        ${discountLockedSel},
        ${bonusSpentSel},
        ${paymentChannelSel},
        ${notesSel},
        ${deliverySel},
        ${fulfillmentSel},
        ${isCancelledSel},
        c.id as customer__id,
        ${customerTypeSel},
        ${customerTaxIdSel},
        c.first_name as customer__first_name,
        c.last_name as customer__last_name,
        c.middle_name as customer__middle_name,
        c.company_name as customer__company_name,
        c.legal_name as customer__legal_name,
        c.authorized_person as customer__authorized_person,
        c.phone as customer__phone,
        c.email as customer__email,
        ${customerNotesSel},
        ${customerDiscountSel}
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      ${deptJoin}
      WHERE o.id = ?
      LIMIT 1`,
      id,
    )
    if (!row) return null
    const {
      customer__id, customer__type, customer__tax_id,
      customer__first_name, customer__last_name, customer__middle_name,
      customer__company_name, customer__legal_name, customer__authorized_person,
      customer__phone, customer__email, customer__notes, customer__discount_percent,
      ...order
    } = row
    if (customer__id) {
      order.customer = {
        id: customer__id,
        ...(customer__type != null ? { type: customer__type } : {}),
        ...(customer__tax_id != null ? { tax_id: customer__tax_id } : {}),
        first_name: customer__first_name,
        last_name: customer__last_name,
        middle_name: customer__middle_name,
        company_name: customer__company_name,
        legal_name: customer__legal_name,
        authorized_person: customer__authorized_person,
        phone: customer__phone,
        email: customer__email,
        ...(customer__notes ? { notes: customer__notes } : {}),
        discount_percent: Number(customer__discount_percent) > 0 ? Number(customer__discount_percent) : 0,
      }
    }
    return attachDeliveryFromRow(order) as unknown as Order
  },

  /**
   * Фото-заказы Telegram-бота (photo_orders) — в общем пуле наравне с orders, без отдельного сценария.
   * Исключаем только завершённые/отклонённые; назначенные (userId) тоже в списке, как у CRM-заказов.
   */
  async listPhotoOrdersForPool(limit = 150, options?: { useReadDb?: boolean }): Promise<PhotoOrderRow[]> {
    const db =
      options?.useReadDb && typeof getReadDb === 'function'
        ? await getReadDb()
        : await getDb()
    const hasUserId = await hasColumn('photo_orders', 'userId')
    const uidSel = hasUserId ? 'userId' : 'NULL as userId'
    const lim = Math.min(Math.max(1, Math.floor(limit)), 500)
    try {
      const rows = await db.all<PhotoOrderRow>(
        `SELECT id, status, ${uidSel}, created_at, first_name, chat_id, total_price, selected_size, processing_options, quantity
         FROM photo_orders
         WHERE lower(coalesce(status, '')) NOT IN ('completed', 'rejected')
         ORDER BY datetime(created_at) DESC
         LIMIT ?`,
        [lim],
      )
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  },

  async listAssignedOrdersForUser(userId: number, options?: { date?: string }): Promise<any[]> {
    const db = await getDb()
    let hasDeliveryJson = false
    let hasNotes = false
    let hasIsCancelled = false
    try {
      hasDeliveryJson = await hasColumn('orders', 'delivery_json')
      hasNotes = await hasColumn('orders', 'notes')
      hasIsCancelled = await hasColumn('orders', 'is_cancelled')
    } catch {
      hasDeliveryJson = false
    }
    const deliverySel = hasDeliveryJson
      ? `CASE WHEN uopo.order_type = 'website' THEN o.delivery_json ELSE NULL END as delivery_json`
      : `NULL as delivery_json`
    const notesSel = hasNotes
      ? `CASE WHEN uopo.order_type = 'website' THEN o.notes ELSE NULL END as notes`
      : 'NULL as notes'
    const day = options?.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date.slice(0, 10))
      ? options.date.slice(0, 10)
      : null
    const dateWhere = day
      ? ` AND date(CASE 
            WHEN uopo.order_type = 'website' THEN COALESCE(uop.date, substr(uopo.assigned_at, 1, 10), COALESCE(o.created_at, o.createdAt))
            WHEN uopo.order_type = 'telegram' THEN COALESCE(uop.date, uopo.assigned_at)
            ELSE COALESCE(uop.date, uopo.assigned_at)
          END) = date(?)`
      : ''
    const params: Array<string | number> = [userId]
    if (day) params.push(day)
    const cancelledWhere = hasIsCancelled
      ? ` AND (uopo.order_type != 'website' OR (o.id IS NOT NULL AND COALESCE(o.is_cancelled, 0) = 0))`
      : ` AND (uopo.order_type != 'website' OR o.id IS NOT NULL)`
    try {
      const assignedOrders = await db.all(
        `SELECT 
          uopo.order_id as id,
          uopo.order_type,
          uopo.status as assignment_status,
          uopo.assigned_at,
          uopo.notes as assignment_notes,
          CASE 
            WHEN uopo.order_type = 'website' THEN 
              CASE 
                WHEN o.source = 'website' THEN 'site-ord-' || o.id
                ELSE o.number
              END
            WHEN uopo.order_type = 'telegram' THEN 'tg-ord-' || po.id
            ELSE 'ord-' || uopo.order_id
          END as number,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.status
            WHEN uopo.order_type = 'telegram' THEN po.status
            ELSE 'pending'
          END as status,
          CASE 
            WHEN uopo.order_type = 'website' THEN COALESCE(uop.date, substr(uopo.assigned_at, 1, 10), COALESCE(o.created_at, o.createdAt))
            WHEN uopo.order_type = 'telegram' THEN COALESCE(uop.date, uopo.assigned_at)
            ELSE COALESCE(uop.date, uopo.assigned_at)
          END as created_at,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.customerName
            WHEN uopo.order_type = 'telegram' THEN po.first_name
            ELSE 'Клиент'
          END as customerName,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.customerPhone
            WHEN uopo.order_type = 'telegram' THEN po.chat_id
            ELSE ''
          END as customerPhone,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.customerEmail
            ELSE ''
          END as customerEmail,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.prepaymentAmount
            WHEN uopo.order_type = 'telegram' THEN po.total_price / 100.0
            ELSE 0
          END as prepaymentAmount,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.prepaymentStatus
            ELSE 'paid'
          END as prepaymentStatus,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.paymentUrl
            ELSE ''
          END as paymentUrl,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.paymentId
            ELSE ''
          END as paymentId,
          CASE 
            WHEN uopo.order_type = 'website' THEN o.paymentMethod
            ELSE 'telegram'
          END as paymentMethod,
          ${deliverySel},
          ${notesSel},
          uop.user_id as userId
        FROM user_order_page_orders uopo
        JOIN user_order_pages uop ON uop.id = uopo.page_id
        LEFT JOIN orders o ON uopo.order_type = 'website' AND uopo.order_id = o.id
        LEFT JOIN photo_orders po ON uopo.order_type = 'telegram' AND uopo.order_id = po.id
        WHERE uop.user_id = ?${dateWhere}${cancelledWhere}
        ORDER BY uopo.assigned_at DESC`,
        params
      )
      const rows = Array.isArray(assignedOrders) ? assignedOrders : []
      return rows.map((row: any) => attachDeliveryFromRow(row))
    } catch (e: any) {
      console.warn('[OrderRepository] listAssignedOrdersForUser failed:', e?.message || e)
      return []
    }
  },

  async getPhotoOrderById(id: number): Promise<PhotoOrderRow | undefined> {
    const db = await getDb()
    try {
      const hasUid = await hasColumn('photo_orders', 'userId')
      const uidSel = hasUid ? 'userId' : 'NULL as userId'
      const row = await db.get<PhotoOrderRow>(
        `SELECT id, status, ${uidSel}, created_at, first_name, chat_id, total_price, selected_size, processing_options, quantity
         FROM photo_orders WHERE id = ?`,
        [id]
      )
      return row || undefined
    } catch (e: any) {
      console.warn('[OrderRepository] getPhotoOrderById failed:', e?.message || e)
      return undefined
    }
  },

  /** Загружает photo_orders для нескольких id одним запросом (устранение N+1). */
  async getPhotoOrdersByIds(
    ids: number[],
    options?: { useReadDb?: boolean },
  ): Promise<Map<number, PhotoOrderRow>> {
    const map = new Map<number, PhotoOrderRow>()
    if (ids.length === 0) return map
    const db =
      options?.useReadDb && typeof getReadDb === 'function'
        ? await getReadDb()
        : await getDb()
    try {
      const hasUid = await hasColumn('photo_orders', 'userId')
      const uidSel = hasUid ? 'userId' : 'NULL as userId'
      const placeholders = ids.map(() => '?').join(',')
      const rows = await db.all<PhotoOrderRow>(
        `SELECT id, status, ${uidSel}, created_at, first_name, chat_id, total_price, selected_size, processing_options, quantity
         FROM photo_orders WHERE id IN (${placeholders})`,
        ...ids
      )
      for (const row of Array.isArray(rows) ? rows : []) {
        map.set(row.id, row)
      }
    } catch (e: any) {
      console.warn('[OrderRepository] getPhotoOrdersByIds failed:', e?.message || e)
    }
    return map
  },

  async searchOrders(
    userId: number,
    searchParams: {
      query?: string;
      status?: number;
      dateFrom?: string;
      dateTo?: string;
      customerName?: string;
      customerPhone?: string;
      customerEmail?: string;
      minAmount?: number;
      maxAmount?: number;
      hasPrepayment?: boolean;
      paymentMethod?: string;
      department_id?: number;
      limit?: number;
      offset?: number;
      all?: boolean;
      light?: boolean;
    }
  ): Promise<Order[]> {
    const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()

    const whereConditions: string[] = []
    const whereParams: any[] = []
    let matchedCteSql: string | null = null
    let matchedCteParams: unknown[] = []

    if (!searchParams.all) {
      let hasExecutorUserId = false
      try {
        hasExecutorUserId = await hasColumn('items', 'executor_user_id')
      } catch { /* ignore */ }
      const accessParts: string[] = ['o.userId = ?']
      whereParams.push(userId)
      accessParts.push(
        `EXISTS (
          SELECT 1 FROM user_order_page_orders uopo
          JOIN user_order_pages uop ON uopo.page_id = uop.id
          WHERE uopo.order_id = o.id AND uopo.order_type = 'website' AND uop.user_id = ?
        )`
      )
      whereParams.push(userId)
      if (hasExecutorUserId) {
        try {
          const ids = await loadActiveExecutorOrderIds(db, userId)
          if (ids.length > 0) {
            accessParts.push(`o.id IN (${ids.map(() => '?').join(',')})`)
            whereParams.push(...ids)
          }
        } catch { /* ignore */ }
      }
      try {
        if (await hasColumn('orders', 'contact_user_id')) {
          accessParts.push(contactOnlyAnyDaySql())
          whereParams.push(userId)
        }
      } catch { /* ignore */ }
      whereConditions.push(`(${accessParts.join(' OR ')})`)
    }

    const rawQuery = String(searchParams.query || '').trim()
    const exactOrderSearch = isExactOrderNumberSearch(rawQuery)
    const orderLookup = parseOrderLookupId(rawQuery)

    if (
      !exactOrderSearch &&
      searchParams.department_id != null &&
      Number.isFinite(searchParams.department_id)
    ) {
      let hasFulfillment = false
      let hasUsersDept = false
      try {
        hasFulfillment = await hasColumn('orders', 'fulfillment_department_id')
        hasUsersDept = await hasColumn('users', 'department_id')
      } catch { /* ignore */ }
      if (hasFulfillment && hasUsersDept) {
        whereConditions.push(
          `(o.fulfillment_department_id = ? OR (o.fulfillment_department_id IS NULL AND o.userId IN (SELECT id FROM users WHERE department_id = ?)))`
        )
        whereParams.push(searchParams.department_id, searchParams.department_id)
      } else if (hasFulfillment) {
        whereConditions.push(`o.fulfillment_department_id = ?`)
        whereParams.push(searchParams.department_id)
      }
    }

    const [orderCols, deptCols] = await Promise.all([
      getTableColumns('orders').catch(() => new Set<string>()),
      getTableColumns('departments').catch(() => new Set<string>()),
    ])
    const hasDeptJoin = orderCols.has('fulfillment_department_id') && deptCols.size > 0
    const deptCodeExpr = deptCols.has('code') ? 'd.code' : 'NULL'
    const deptSelectSql = hasDeptJoin
      ? `, d.name as fulfillment_department_name, ${deptCodeExpr} as fulfillment_department_code`
      : ''

    if (rawQuery) {
      const [customerCols, itemCols] = await Promise.all([
        getTableColumns('customers').catch(() => new Set<string>()),
        getTableColumns('items').catch(() => new Set<string>()),
      ])
      const matchClause = buildOrderSearchMatchIdsSubquery(rawQuery, {
        useNormalizedOrderPhone:
          orderCols.has('customer_phone_digits') &&
          orderCols.has('customer_phone_last9') &&
          orderCols.has('customer_phone_last7'),
        useNormalizedCustomerPhone:
          customerCols.has('phone_digits') &&
          customerCols.has('phone_last9') &&
          customerCols.has('phone_last7'),
        useNormalizedTaxId: customerCols.has('tax_id_digits'),
        useItemSearchText: itemCols.has('search_text'),
      })
      if (!matchClause) {
        // Fail closed: неполный префикс (например «ORD-», «site-ord-», «#») или недописанный телефон («+375 29»)
        // не должен превращаться в WHERE 1=1 или full scan.
        return []
      }
      matchedCteSql = matchClause.sql
      matchedCteParams = matchClause.params
      whereConditions.push('o.id IN (SELECT id FROM matched_ids)')
    }

    if (searchParams.status !== undefined) {
      whereConditions.push('o.status = ?')
      whereParams.push(searchParams.status)
    }
    if (searchParams.dateFrom) {
      whereConditions.push('DATE(o.created_at) >= ?')
      whereParams.push(searchParams.dateFrom)
    }
    if (searchParams.dateTo) {
      whereConditions.push('DATE(o.created_at) <= ?')
      whereParams.push(searchParams.dateTo)
    }
    if (searchParams.customerName) {
      whereConditions.push('o.customerName LIKE ?')
      whereParams.push(`%${searchParams.customerName}%`)
    }
    if (searchParams.customerPhone) {
      whereConditions.push('o.customerPhone LIKE ?')
      whereParams.push(`%${searchParams.customerPhone}%`)
    }
    if (searchParams.customerEmail) {
      whereConditions.push('o.customerEmail LIKE ?')
      whereParams.push(`%${searchParams.customerEmail}%`)
    }
    if (searchParams.hasPrepayment !== undefined) {
      if (searchParams.hasPrepayment) {
        whereConditions.push('o.prepaymentAmount > 0')
      } else {
        whereConditions.push('(o.prepaymentAmount IS NULL OR o.prepaymentAmount = 0)')
      }
    }
    if (searchParams.paymentMethod) {
      whereConditions.push('o.paymentMethod = ?')
      whereParams.push(searchParams.paymentMethod)
    }

    const whereClause = whereConditions.length > 0 ? whereConditions.join(' AND ') : '1=1'
    const hasAmountFilter = searchParams.minAmount !== undefined || searchParams.maxAmount !== undefined
    const searchLimit = clampOrderSearchLimit(searchParams.limit) ?? (exactOrderSearch ? 100 : undefined)
    const searchOffset =
      searchParams.offset != null && Number.isFinite(searchParams.offset)
        ? Math.max(Math.floor(searchParams.offset), 0)
        : 0
    const hasPagination = searchLimit !== undefined || searchParams.offset !== undefined
    const applyListLimit = hasPagination
    const createdAtOrder = (alias: string) =>
      alias ? `COALESCE(${alias}.created_at, ${alias}.createdAt) DESC` : 'COALESCE(created_at, createdAt) DESC'
    const sortFor = (alias: string) => {
      if (!orderLookup) return { sql: createdAtOrder(alias), params: [] as unknown[] }
      const sort = orderLookupSortSql(orderLookup, alias)
      return { sql: `${sort.sql}, ${createdAtOrder(alias)}`, params: sort.params }
    }
    const innerSort = sortFor('o')
    const outerSort = sortFor('p')
    const plainSort = sortFor('')

    let query = ''
    const finalParams: unknown[] = []
    if (!hasAmountFilter && hasPagination) {
      // Быстрый путь для UI-списка:
      // 1) при поиске сначала собираем matched_ids через UNION по индексам
      // 2) выбираем только текущую страницу заказов
      // 3) считаем суммы только по orderId этой страницы (без full scan по items)
      const cteParts: string[] = []
      if (matchedCteSql) {
        cteParts.push(`matched_ids AS (\n${matchedCteSql}\n)`)
        finalParams.push(...matchedCteParams)
      }
      cteParts.push(`paged_orders AS (
          SELECT o.*
          FROM orders o
          WHERE ${whereClause}
          ORDER BY ${innerSort.sql}
          ${applyListLimit ? 'LIMIT ? OFFSET ?' : ''}
        )`)
      finalParams.push(...whereParams)
      finalParams.push(...innerSort.params)
      if (applyListLimit) {
        finalParams.push(searchLimit ?? 500, searchOffset)
      }
      cteParts.push(`order_totals AS (
          SELECT i.orderId, SUM(i.price * i.quantity) as totalAmount
          FROM items i
          WHERE i.orderId IN (SELECT id FROM paged_orders)
          GROUP BY i.orderId
        )`)
      const pagedDeptJoin = hasDeptJoin ? '\n        LEFT JOIN departments d ON d.id = p.fulfillment_department_id' : ''
      query = `
        WITH ${cteParts.join(',\n')}
        SELECT p.*, COALESCE(t.totalAmount, 0) as totalAmount${deptSelectSql}
        FROM paged_orders p
        LEFT JOIN order_totals t ON t.orderId = p.id${pagedDeptJoin}
        ORDER BY ${outerSort.sql}
      `
      finalParams.push(...outerSort.params)
    } else {
      // Общий путь: один запрос с агрегацией totalAmount.
      const withPrefix = matchedCteSql
        ? `WITH matched_ids AS (\n${matchedCteSql}\n)\n`
        : ''
      if (matchedCteSql) {
        finalParams.push(...matchedCteParams)
      }
      const innerDeptJoin = hasDeptJoin ? '\n        LEFT JOIN departments d ON d.id = o.fulfillment_department_id' : ''
      const innerQuery = `
        SELECT
          o.*,
          COALESCE(agg.totalAmount, 0) as totalAmount${deptSelectSql}
        FROM orders o
        LEFT JOIN (
          ${SQL_ITEMS_SUBTOTAL_BY_ORDER}
        ) agg ON agg.orderId = o.id${innerDeptJoin}
        WHERE ${whereClause}
      `
      finalParams.push(...whereParams)

      if (hasAmountFilter) {
        query = `
          ${withPrefix}SELECT * FROM (${innerQuery}) filtered_orders
          WHERE 1=1
        `
        if (searchParams.minAmount !== undefined) {
          query += ' AND totalAmount >= ?'
          finalParams.push(searchParams.minAmount)
        }
        if (searchParams.maxAmount !== undefined) {
          query += ' AND totalAmount <= ?'
          finalParams.push(searchParams.maxAmount)
        }
      } else {
        query = `${withPrefix}${innerQuery}`
      }

      query += ` ORDER BY ${plainSort.sql}`
      finalParams.push(...plainSort.params)
      if (applyListLimit && searchLimit) {
        query += ' LIMIT ?'
        finalParams.push(searchLimit)
      }
      if (applyListLimit && searchParams.offset) {
        query += ' OFFSET ?'
        finalParams.push(searchOffset)
      }
    }

    const orders = await db.all<any>(query, ...finalParams)
    return OrderRepository.mapPaymentChannelForInternal(orders).map((row) =>
      attachDeliveryFromRow(row)
    ) as unknown as Order[]
  },

  /** payment_channel='internal' когда is_internal=1 (для API) */
  mapPaymentChannelForInternal(rows: any[]): any[] {
    return rows.map((r) => {
      if (r?.is_internal) return { ...r, payment_channel: 'internal' }
      return r
    })
  },

  async getOrdersStats(userId: number, dateFrom?: string, dateTo?: string): Promise<{
    totalOrders: number
    newOrders: number
    inProgressOrders: number
    readyOrders: number
    shippedOrders: number
    completedOrders: number
    totalRevenue: number
    averageOrderValue: number
    ordersWithPrepayment: number
    totalPrepayment: number
  }> {
    const db = await getDb()
    const whereConditions = [
      '(o.userId = ? OR EXISTS (SELECT 1 FROM user_order_page_orders uopo JOIN user_order_pages uop ON uopo.page_id = uop.id WHERE uopo.order_id = o.id AND uopo.order_type = \'website\' AND uop.user_id = ?))'
    ]
    const params: any[] = [userId, userId]
    if (dateFrom) { whereConditions.push('DATE(o.created_at) >= ?'); params.push(dateFrom) }
    if (dateTo) { whereConditions.push('DATE(o.created_at) <= ?'); params.push(dateTo) }
    const whereClause = whereConditions.join(' AND ')
    const stats = await db.get(`
      SELECT
        COUNT(CASE WHEN ${notWaitingStatusSql('base.status')} THEN 1 END) as totalOrders,
        COUNT(CASE WHEN ${notWaitingStatusSql('base.status')} AND base.status = 1 THEN 1 END) as newOrders,
        COUNT(CASE WHEN ${notWaitingStatusSql('base.status')} AND base.status = 2 THEN 1 END) as inProgressOrders,
        COUNT(CASE WHEN ${notWaitingStatusSql('base.status')} AND base.status = 3 THEN 1 END) as readyOrders,
        COUNT(CASE WHEN ${completedStatusSql('base.status')} THEN 1 END) as shippedOrders,
        COUNT(CASE WHEN ${notWaitingStatusSql('base.status')} AND base.status = 5 THEN 1 END) as completedOrders,
        COALESCE(SUM(CASE WHEN ${notWaitingStatusSql('base.status')} THEN base.totalAmount ELSE 0 END), 0) as totalRevenue,
        COALESCE(AVG(CASE WHEN ${notWaitingStatusSql('base.status')} THEN base.totalAmount END), 0) as averageOrderValue,
        COUNT(CASE WHEN ${notWaitingStatusSql('base.status')} AND base.prepaymentAmount > 0 THEN 1 END) as ordersWithPrepayment,
        COALESCE(SUM(CASE WHEN ${notWaitingStatusSql('base.status')} THEN base.prepaymentAmount ELSE 0 END), 0) as totalPrepayment
      FROM (
        SELECT
          o.status,
          o.prepaymentAmount,
          COALESCE(agg.totalAmount, 0) as totalAmount
        FROM orders o
        LEFT JOIN (
          ${SQL_ITEMS_SUBTOTAL_BY_ORDER}
        ) agg ON agg.orderId = o.id
        WHERE ${whereClause}
      ) base
    `, ...params)
    return stats as any
  },
}


