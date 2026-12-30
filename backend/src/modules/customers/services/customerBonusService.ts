import { getDb, getReadDb } from '../../../config/database'
import { hasColumn } from '../../../utils/tableSchemaCache'
import { computeItemLineTotal } from '../../../utils/orderAmounts'
import { logger } from '../../../utils/logger'
import {
  BONUS_CAP,
  BONUS_EARN_RATE,
  BONUS_MAX_REDEEM_RATIO,
  calculateBonusEarnAmount,
  calculateMaxBonusRedeem,
  roundBonusMoney,
} from '../utils/bonusConstants'

export type CustomerBonusKind = 'earned' | 'spent' | 'refund' | 'adjust'

export interface CustomerBonusTransactionView {
  id: number
  customerId: number
  orderId: number | null
  orderNumber: string
  kind: CustomerBonusKind
  amount: number
  note: string
  createdByUserId: number | null
  createdByName: string | null
  createdAt: string
}

export interface CustomerBonusAccount {
  eligible: boolean
  balance: number
  totalEarned: number
  totalSpent: number
  totalRefunded: number
  totalAdjusted: number
  pendingEarn: number
  earnRate: number
  cap: number
  maxRedeemRatio: number
  transactions: CustomerBonusTransactionView[]
}

export class CustomerBonusError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'CustomerBonusError'
    this.status = status
  }
}

type TxRow = {
  id: number
  customer_id: number
  order_id: number | null
  order_number: string | null
  kind: CustomerBonusKind
  amount: number
  note: string | null
  created_by_user_id: number | null
  created_by_name?: string | null
  created_at: string
}

type OrderRow = {
  id: number
  number: string | null
  status: number
  customer_id: number | null
  is_cancelled?: number | null
  is_internal?: number | null
  payment_channel?: string | null
  paymentMethod?: string | null
  discount_percent?: number | null
  bonus_spent?: number | null
  source?: string | null
  status_code?: string | null
  status_name?: string | null
}

type ItemRow = {
  price?: number | string | null
  quantity?: number | string | null
  serviceCost?: number | string | null
  params?: string | Record<string, unknown> | null
}

const customerLocks = new Map<number, Promise<unknown>>()

function withCustomerLock<T>(customerId: number, task: () => Promise<T>): Promise<T> {
  const prev = customerLocks.get(customerId) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(task)
  const tracked = run.finally(() => {
    if (customerLocks.get(customerId) === tracked) {
      customerLocks.delete(customerId)
    }
  })
  customerLocks.set(customerId, tracked)
  return run
}

function normalizeStatusName(name: string | null | undefined): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/ё/g, 'е')
}

function isEligibleStatus(code?: string | null, name?: string | null): boolean {
  const c = String(code || '').trim()
  if (c === 'done' || c === 'completed') return true
  const n = normalizeStatusName(name)
  return (
    n === 'выполнен' ||
    n === 'готов' ||
    n === 'завершен' ||
    n.startsWith('завершен ') ||
    n.includes('выдан')
  )
}

function isCancelledStatus(code?: string | null, name?: string | null, isCancelled?: number | null): boolean {
  if (Number(isCancelled) === 1) return true
  if (String(code || '').trim() === 'cancelled') return true
  return normalizeStatusName(name).includes('отмен')
}

function isCorporateOrder(order: Pick<OrderRow, 'is_internal' | 'payment_channel' | 'paymentMethod'>): boolean {
  if (Number(order.is_internal) === 1) return true
  if (String(order.payment_channel || '').toLowerCase() === 'invoice') return true
  if (String(order.paymentMethod || '').toLowerCase() === 'corporate') return true
  return false
}

function calculateRawBalance(rows: Array<{ kind: CustomerBonusKind; amount: number }>): number {
  const raw = rows.reduce((sum, row) => {
    const amount = Number(row.amount || 0)
    if (row.kind === 'spent') return sum - amount
    // earned, refund и adjust (у adjust знак хранится прямо в amount)
    return sum + amount
  }, 0)
  return roundBonusMoney(Math.min(BONUS_CAP, Math.max(0, raw)))
}

async function isBonusTableReady(): Promise<boolean> {
  const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()
  const row = await db.get<{ name?: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customer_bonus_transactions' LIMIT 1`,
  )
  return Boolean(row?.name)
}

async function computeOrderGoodsSubtotal(orderId: number): Promise<number> {
  const db = await getDb()
  const items = (await db.all<ItemRow[]>(
    `SELECT price, quantity, params FROM items WHERE orderId = ?`,
    orderId,
  )) as ItemRow[]
  const sum = (Array.isArray(items) ? items : []).reduce(
    (acc, item) => acc + computeItemLineTotal(item),
    0,
  )
  return roundBonusMoney(Math.max(0, sum))
}

async function loadOrderWithStatus(orderId: number): Promise<OrderRow | undefined> {
  const db = await getDb()
  const [hasCancelled, hasInternal, hasChannel, hasDiscount, hasBonusSpent] = await Promise.all([
    hasColumn('orders', 'is_cancelled').catch(() => false),
    hasColumn('orders', 'is_internal').catch(() => false),
    hasColumn('orders', 'payment_channel').catch(() => false),
    hasColumn('orders', 'discount_percent').catch(() => false),
    hasColumn('orders', 'bonus_spent').catch(() => false),
  ])
  const selectParts = [
    'o.id',
    'o.number',
    'o.status',
    'o.customer_id',
    'o.paymentMethod',
    'o.source',
    hasCancelled ? 'o.is_cancelled' : '0 as is_cancelled',
    hasInternal ? 'o.is_internal' : '0 as is_internal',
    hasChannel ? 'o.payment_channel' : 'NULL as payment_channel',
    hasDiscount ? 'o.discount_percent' : '0 as discount_percent',
    hasBonusSpent ? 'o.bonus_spent' : '0 as bonus_spent',
    's.name as status_name',
  ]
  const hasStatusCode = await hasColumn('order_statuses', 'code').catch(() => false)
  selectParts.push(hasStatusCode ? 's.code as status_code' : 'NULL as status_code')

  return db.get<OrderRow>(
    `SELECT ${selectParts.join(', ')}
     FROM orders o
     LEFT JOIN order_statuses s ON s.id = o.status
     WHERE o.id = ?`,
    orderId,
  )
}

async function loadBalanceForCustomer(customerId: number): Promise<number> {
  const db = await getDb()
  const rows = (await db.all<Array<{ kind: CustomerBonusKind; amount: number }>>(
    `SELECT kind, amount FROM customer_bonus_transactions WHERE customer_id = ?`,
    customerId,
  )) as Array<{ kind: CustomerBonusKind; amount: number }>
  return calculateRawBalance(Array.isArray(rows) ? rows : [])
}

async function computePendingEarn(customerId: number, currentBalance: number, earnedOrderIds: Set<number>): Promise<number> {
  const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()
  const [hasCancelled, hasInternal, hasChannel, hasDiscount, hasBonusSpent, hasStatusCode] =
    await Promise.all([
      hasColumn('orders', 'is_cancelled').catch(() => false),
      hasColumn('orders', 'is_internal').catch(() => false),
      hasColumn('orders', 'payment_channel').catch(() => false),
      hasColumn('orders', 'discount_percent').catch(() => false),
      hasColumn('orders', 'bonus_spent').catch(() => false),
      hasColumn('order_statuses', 'code').catch(() => false),
    ])

  const orders = (await db.all<OrderRow[]>(
    `SELECT
       o.id,
       o.number,
       o.status,
       o.customer_id,
       o.paymentMethod,
       o.source,
       ${hasCancelled ? 'o.is_cancelled' : '0 as is_cancelled'},
       ${hasInternal ? 'o.is_internal' : '0 as is_internal'},
       ${hasChannel ? 'o.payment_channel' : 'NULL as payment_channel'},
       ${hasDiscount ? 'o.discount_percent' : '0 as discount_percent'},
       ${hasBonusSpent ? 'o.bonus_spent' : '0 as bonus_spent'},
       s.name as status_name,
       ${hasStatusCode ? 's.code as status_code' : 'NULL as status_code'}
     FROM orders o
     LEFT JOIN order_statuses s ON s.id = o.status
     WHERE o.customer_id = ?`,
    customerId,
  )) as OrderRow[]

  const candidateIds = (Array.isArray(orders) ? orders : [])
    .filter((o) => {
      if (earnedOrderIds.has(o.id)) return false
      if (isCorporateOrder(o)) return false
      if (isCancelledStatus(o.status_code, o.status_name, o.is_cancelled)) return false
      if (isEligibleStatus(o.status_code, o.status_name)) return false
      return true
    })
    .map((o) => o.id)

  if (candidateIds.length === 0) return 0

  const totalsByOrder = new Map<number, number>()
  const CHUNK_SIZE = 500
  for (let i = 0; i < candidateIds.length; i += CHUNK_SIZE) {
    const chunk = candidateIds.slice(i, i + CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(',')
    const items = (await db.all<Array<ItemRow & { orderId: number }>>(
      `SELECT orderId, price, quantity, params FROM items WHERE orderId IN (${placeholders})`,
      ...chunk,
    )) as Array<ItemRow & { orderId: number }>
    for (const item of Array.isArray(items) ? items : []) {
      const prev = totalsByOrder.get(item.orderId) ?? 0
      totalsByOrder.set(item.orderId, prev + computeItemLineTotal(item))
    }
  }

  let pendingRaw = 0
  for (const order of orders) {
    if (!candidateIds.includes(order.id)) continue
    const subtotal = totalsByOrder.get(order.id) ?? 0
    const discountPct = Number(order.discount_percent ?? 0)
    const afterDiscount = Math.max(0, subtotal * (1 - discountPct / 100))
    const bonusSpent = Math.max(0, Number(order.bonus_spent ?? 0))
    const payable = roundBonusMoney(Math.max(0, afterDiscount - bonusSpent))
    if (payable > 0) {
      pendingRaw += roundBonusMoney(payable * BONUS_EARN_RATE)
    }
  }

  return roundBonusMoney(Math.min(pendingRaw, Math.max(0, BONUS_CAP - currentBalance)))
}

function mapTxRow(row: TxRow): CustomerBonusTransactionView {
  return {
    id: row.id,
    customerId: row.customer_id,
    orderId: row.order_id ?? null,
    orderNumber: row.order_number || '',
    kind: row.kind,
    amount: roundBonusMoney(Number(row.amount || 0)),
    note: row.note || '',
    createdByUserId: row.created_by_user_id ?? null,
    createdByName: row.created_by_name ?? null,
    createdAt: row.created_at,
  }
}

export const CustomerBonusService = {
  async getAccount(customerId: number): Promise<CustomerBonusAccount> {
    if (!Number.isInteger(customerId) || customerId <= 0) {
      throw new CustomerBonusError(400, 'Некорректный ID клиента')
    }
    const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()
    const customer = await db.get<{ id: number; type: string | null }>(
      `SELECT id, type FROM customers WHERE id = ?`,
      customerId,
    )
    if (!customer) {
      throw new CustomerBonusError(404, 'Клиент не найден')
    }

    const emptyBase = {
      balance: 0,
      totalEarned: 0,
      totalSpent: 0,
      totalRefunded: 0,
      totalAdjusted: 0,
      pendingEarn: 0,
      earnRate: BONUS_EARN_RATE,
      cap: BONUS_CAP,
      maxRedeemRatio: BONUS_MAX_REDEEM_RATIO,
      transactions: [] as CustomerBonusTransactionView[],
    }

    if (String(customer.type || '').toLowerCase() === 'legal') {
      return { eligible: false, ...emptyBase }
    }
    if (!(await isBonusTableReady())) {
      return { eligible: true, ...emptyBase }
    }

    const rows = (await db.all<TxRow[]>(
      `SELECT
         t.id,
         t.customer_id,
         t.order_id,
         t.order_number,
         t.kind,
         t.amount,
         t.note,
         t.created_by_user_id,
         u.name as created_by_name,
         t.created_at
       FROM customer_bonus_transactions t
       LEFT JOIN users u ON u.id = t.created_by_user_id
       WHERE t.customer_id = ?
       ORDER BY t.created_at DESC, t.id DESC`,
      customerId,
    )) as TxRow[]
    const list = Array.isArray(rows) ? rows : []

    const balance = calculateRawBalance(list)
    const totalEarned = roundBonusMoney(
      list.filter((r) => r.kind === 'earned').reduce((s, r) => s + Number(r.amount || 0), 0),
    )
    const totalSpent = roundBonusMoney(
      list.filter((r) => r.kind === 'spent').reduce((s, r) => s + Number(r.amount || 0), 0),
    )
    const totalRefunded = roundBonusMoney(
      list.filter((r) => r.kind === 'refund').reduce((s, r) => s + Number(r.amount || 0), 0),
    )
    const totalAdjusted = roundBonusMoney(
      list.filter((r) => r.kind === 'adjust').reduce((s, r) => s + Number(r.amount || 0), 0),
    )

    const earnedOrderIds = new Set(
      list.filter((r) => r.kind === 'earned' && r.order_id != null).map((r) => Number(r.order_id)),
    )
    const pendingEarn = await computePendingEarn(customerId, balance, earnedOrderIds)

    return {
      eligible: true,
      balance,
      totalEarned,
      totalSpent,
      totalRefunded,
      totalAdjusted,
      pendingEarn,
      earnRate: BONUS_EARN_RATE,
      cap: BONUS_CAP,
      maxRedeemRatio: BONUS_MAX_REDEEM_RATIO,
      transactions: list.map(mapTxRow),
    }
  },

  async spendForOrder(
    orderId: number,
    requestedAmount: number,
    actorUserId?: number | null,
    options?: { fromWebsite?: boolean },
  ): Promise<{ bonusSpent: number; balance: number | null }> {
    const fromWebsite = Boolean(options?.fromWebsite)
    const requested = roundBonusMoney(Number(requestedAmount))
    if (!Number.isFinite(requested) || requested <= 0) {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(400, 'Сумма списания бонусов должна быть больше 0')
    }

    const db = await getDb()
    const order = await loadOrderWithStatus(orderId)
    if (!order) {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(404, 'Заказ не найден')
    }
    if (isCancelledStatus(order.status_code, order.status_name, order.is_cancelled)) {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(400, 'Нельзя списать бонусы на отменённый заказ')
    }
    if (String(order.status_code || '').trim() === 'completed') {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(400, 'Нельзя списать бонусы на завершённый заказ')
    }
    if (isCorporateOrder(order)) {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(400, 'Для корпоративных заказов и заказов по счёту бонусы недоступны')
    }
    const discountPct = Number(order.discount_percent ?? 0)
    if (!fromWebsite && discountPct > 0) {
      throw new CustomerBonusError(400, 'Нельзя списать бонусы, если к заказу уже применена скидка')
    }

    const hasBonusCol = await hasColumn('orders', 'bonus_spent').catch(() => false)
    const customerId = order.customer_id != null && Number(order.customer_id) > 0 ? Number(order.customer_id) : null

    if (fromWebsite && (!customerId || !(await isBonusTableReady()))) {
      // Заказ пришёл с сайта со списанными бонусами, но локальной записи клиента/таблицы нет:
      // сохраняем bonus_spent на заказе, чтобы сумма к оплате и долг в CRM совпадали с сайтом.
      const subtotal = await computeOrderGoodsSubtotal(orderId)
      const capByOrder = roundBonusMoney(subtotal * BONUS_MAX_REDEEM_RATIO)
      const clamped = roundBonusMoney(Math.min(requested, capByOrder > 0 ? capByOrder : requested))
      if (hasBonusCol && clamped > 0) {
        await db.run(`UPDATE orders SET bonus_spent = ? WHERE id = ?`, clamped, orderId)
      }
      return { bonusSpent: clamped, balance: null }
    }

    if (!customerId) {
      throw new CustomerBonusError(400, 'Сначала привяжите клиента (физлицо) к заказу')
    }

    const customer = await db.get<{ id: number; type: string | null }>(
      `SELECT id, type FROM customers WHERE id = ?`,
      customerId,
    )
    if (!customer) {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(404, 'Клиент не найден')
    }
    if (String(customer.type || '').toLowerCase() === 'legal') {
      if (fromWebsite) return { bonusSpent: 0, balance: null }
      throw new CustomerBonusError(400, 'Бонусная система доступна только физическим лицам')
    }
    if (!(await isBonusTableReady())) {
      throw new CustomerBonusError(500, 'Таблица бонусов ещё не создана (запустите миграции)')
    }

    return withCustomerLock(customerId, async () => {
      const existing = await db.get<{ amount: number }>(
        `SELECT amount FROM customer_bonus_transactions WHERE order_id = ? AND kind = 'spent' LIMIT 1`,
        orderId,
      )
      if (existing) {
        const existingRefund = await db.get<{ id: number }>(
          `SELECT id FROM customer_bonus_transactions WHERE order_id = ? AND kind = 'refund' LIMIT 1`,
          orderId,
        )
        if (existingRefund) {
          if (fromWebsite) {
            const balance = await loadBalanceForCustomer(customerId)
            return { bonusSpent: 0, balance }
          }
          throw new CustomerBonusError(
            400,
            'Бонусы по этому заказу уже были списаны и возвращены. Используйте ручную корректировку в карточке клиента.',
          )
        }
        const balance = await loadBalanceForCustomer(customerId)
        return { bonusSpent: roundBonusMoney(Number(existing.amount || 0)), balance }
      }

      const subtotal = await computeOrderGoodsSubtotal(orderId)
      const goodsBase = roundBonusMoney(Math.max(0, subtotal * (1 - Math.max(0, discountPct) / 100)))
      const currentBalance = await loadBalanceForCustomer(customerId)
      const maxRedeem = calculateMaxBonusRedeem(currentBalance, goodsBase)

      // Для заказов с сайта клиент мог потратить бонусы из баланса сайта — сохраняем фактический bonus_spent
      // в пределах 50% стоимости товаров, даже если локальный баланс CRM меньше.
      if (fromWebsite) {
        const websiteCap = roundBonusMoney(goodsBase * BONUS_MAX_REDEEM_RATIO)
        const recordedBonusSpent = roundBonusMoney(Math.min(requested, websiteCap > 0 ? websiteCap : requested))
        const localSpend = roundBonusMoney(Math.min(recordedBonusSpent, currentBalance))
        if (hasBonusCol && recordedBonusSpent > 0) {
          await db.run(`UPDATE orders SET bonus_spent = ? WHERE id = ?`, recordedBonusSpent, orderId)
        }
        if (localSpend > 0) {
          await db.run(
            `INSERT INTO customer_bonus_transactions
               (customer_id, order_id, order_number, kind, amount, note, created_by_user_id)
             VALUES (?, ?, ?, 'spent', ?, ?, ?)`,
            customerId,
            orderId,
            order.number || `#${orderId}`,
            localSpend,
            'Списание на заказе с сайта',
            actorUserId ?? null,
          )
        }
        const balance = await loadBalanceForCustomer(customerId)
        return { bonusSpent: recordedBonusSpent, balance }
      }

      if (goodsBase <= 0) {
        throw new CustomerBonusError(400, 'В заказе нет позиций для списания бонусов')
      }
      if (maxRedeem <= 0) {
        throw new CustomerBonusError(400, 'Недостаточно бонусов для списания')
      }
      if (requested > maxRedeem) {
        throw new CustomerBonusError(
          400,
          `Максимум к списанию на этот заказ: ${maxRedeem.toFixed(2)} BYN (не более 50% суммы и баланса)`,
        )
      }

      await db.run(
        `INSERT INTO customer_bonus_transactions
           (customer_id, order_id, order_number, kind, amount, note, created_by_user_id)
         VALUES (?, ?, ?, 'spent', ?, ?, ?)`,
        customerId,
        orderId,
        order.number || `#${orderId}`,
        requested,
        'Списание на заказе в CRM',
        actorUserId ?? null,
      )
      if (hasBonusCol) {
        await db.run(`UPDATE orders SET bonus_spent = ? WHERE id = ?`, requested, orderId)
      }
      const balance = await loadBalanceForCustomer(customerId)
      return { bonusSpent: requested, balance }
    })
  },

  async refundForOrder(
    orderId: number,
    note = 'Возврат бонусов за отменённый заказ',
    actorUserId?: number | null,
  ): Promise<{ refunded: number; balance: number | null }> {
    const db = await getDb()
    const hasBonusCol = await hasColumn('orders', 'bonus_spent').catch(() => false)
    if (!(await isBonusTableReady())) {
      if (hasBonusCol) {
        await db.run(`UPDATE orders SET bonus_spent = 0 WHERE id = ?`, orderId)
      }
      return { refunded: 0, balance: null }
    }

    const spent = await db.get<{ customer_id: number; amount: number; order_number: string }>(
      `SELECT customer_id, amount, order_number
       FROM customer_bonus_transactions
       WHERE order_id = ? AND kind = 'spent'
       LIMIT 1`,
      orderId,
    )
    if (!spent) {
      if (hasBonusCol) {
        await db.run(`UPDATE orders SET bonus_spent = 0 WHERE id = ?`, orderId)
      }
      return { refunded: 0, balance: null }
    }

    return withCustomerLock(spent.customer_id, async () => {
      const existingRefund = await db.get<{ amount: number }>(
        `SELECT amount FROM customer_bonus_transactions WHERE order_id = ? AND kind = 'refund' LIMIT 1`,
        orderId,
      )
      if (existingRefund) {
        if (hasBonusCol) {
          await db.run(`UPDATE orders SET bonus_spent = 0 WHERE id = ?`, orderId)
        }
        const balance = await loadBalanceForCustomer(spent.customer_id)
        return { refunded: 0, balance }
      }

      const refundAmount = roundBonusMoney(Number(spent.amount || 0))
      if (refundAmount > 0) {
        await db.run(
          `INSERT INTO customer_bonus_transactions
             (customer_id, order_id, order_number, kind, amount, note, created_by_user_id)
           VALUES (?, ?, ?, 'refund', ?, ?, ?)`,
          spent.customer_id,
          orderId,
          spent.order_number || `#${orderId}`,
          refundAmount,
          note,
          actorUserId ?? null,
        )
      }
      if (hasBonusCol) {
        await db.run(`UPDATE orders SET bonus_spent = 0 WHERE id = ?`, orderId)
      }
      const balance = await loadBalanceForCustomer(spent.customer_id)
      return { refunded: refundAmount, balance }
    })
  },

  async tryEarnForOrder(
    orderId: number,
    options?: { forceEligible?: boolean },
  ): Promise<number> {
    try {
      if (!Number.isInteger(orderId) || orderId <= 0) return 0
      if (!(await isBonusTableReady())) return 0

      const order = await loadOrderWithStatus(orderId)
      if (!order || !order.customer_id) return 0
      if (isCancelledStatus(order.status_code, order.status_name, order.is_cancelled)) return 0
      if (isCorporateOrder(order)) return 0
      if (!options?.forceEligible && !isEligibleStatus(order.status_code, order.status_name)) {
        return 0
      }

      const db = await getDb()
      const customerId = Number(order.customer_id)
      const customer = await db.get<{ id: number; type: string | null }>(
        `SELECT id, type FROM customers WHERE id = ?`,
        customerId,
      )
      if (!customer || String(customer.type || '').toLowerCase() === 'legal') return 0

      return await withCustomerLock(customerId, async () => {
        const existing = await db.get<{ id: number }>(
          `SELECT id FROM customer_bonus_transactions WHERE order_id = ? AND kind = 'earned' LIMIT 1`,
          orderId,
        )
        if (existing) return 0

        const subtotal = await computeOrderGoodsSubtotal(orderId)
        const discountPct = Number(order.discount_percent ?? 0)
        const afterDiscount = Math.max(0, subtotal * (1 - discountPct / 100))
        const bonusSpent = Math.max(0, Number(order.bonus_spent ?? 0))
        const payableGoods = roundBonusMoney(Math.max(0, afterDiscount - bonusSpent))
        if (payableGoods <= 0) return 0

        const currentBalance = await loadBalanceForCustomer(customerId)
        const earnAmount = calculateBonusEarnAmount(payableGoods, currentBalance)
        if (earnAmount <= 0) return 0

        await db.run(
          `INSERT INTO customer_bonus_transactions
             (customer_id, order_id, order_number, kind, amount, note)
           VALUES (?, ?, ?, 'earned', ?, ?)`,
          customerId,
          orderId,
          order.number || `#${orderId}`,
          earnAmount,
          'Начисление за заказ (2%)',
        )
        logger.info('Customer bonus earned', { orderId, customerId, earnAmount })
        return earnAmount
      })
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!msg.includes('UNIQUE constraint')) {
        logger.warn('CustomerBonusService.tryEarnForOrder failed', { orderId, error: msg })
      }
      return 0
    }
  },

  async adjustBalance(
    customerId: number,
    amount: number,
    note: string,
    actorUserId: number,
  ): Promise<CustomerBonusAccount> {
    if (!Number.isInteger(customerId) || customerId <= 0) {
      throw new CustomerBonusError(400, 'Некорректный ID клиента')
    }
    const delta = roundBonusMoney(Number(amount))
    if (!Number.isFinite(delta) || delta === 0) {
      throw new CustomerBonusError(400, 'Сумма корректировки должна быть ненулевым числом')
    }
    const cleanNote = String(note || '').trim()
    if (cleanNote.length < 3) {
      throw new CustomerBonusError(400, 'Укажите причину корректировки (минимум 3 символа)')
    }
    if (!(await isBonusTableReady())) {
      throw new CustomerBonusError(500, 'Таблица бонусов ещё не создана (запустите миграции)')
    }

    const db = await getDb()
    const customer = await db.get<{ id: number; type: string | null }>(
      `SELECT id, type FROM customers WHERE id = ?`,
      customerId,
    )
    if (!customer) {
      throw new CustomerBonusError(404, 'Клиент не найден')
    }
    if (String(customer.type || '').toLowerCase() === 'legal') {
      throw new CustomerBonusError(400, 'Бонусная система доступна только физическим лицам')
    }

    await withCustomerLock(customerId, async () => {
      const currentBalance = await loadBalanceForCustomer(customerId)
      const nextBalance = roundBonusMoney(currentBalance + delta)
      if (nextBalance < 0) {
        throw new CustomerBonusError(
          400,
          `Недостаточно бонусов: текущий баланс ${currentBalance.toFixed(2)} BYN`,
        )
      }
      if (nextBalance > BONUS_CAP) {
        throw new CustomerBonusError(
          400,
          `Превышен потолок баланса ${BONUS_CAP.toFixed(2)} BYN (сейчас ${currentBalance.toFixed(2)} BYN)`,
        )
      }
      await db.run(
        `INSERT INTO customer_bonus_transactions
           (customer_id, order_id, order_number, kind, amount, note, created_by_user_id)
         VALUES (?, NULL, '', 'adjust', ?, ?, ?)`,
        customerId,
        delta,
        cleanNote,
        actorUserId,
      )
    })

    return this.getAccount(customerId)
  },
}
