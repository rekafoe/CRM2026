import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../middleware'
import { getDb } from '../config/database'
import { hasColumn } from '../utils/tableSchemaCache'
import { SQL_ITEMS_SUBTOTAL_BY_ORDER, sqlOrderTotalAfterDiscount } from '../utils/orderAmountsSql'
import {
  ORDER_ITEM_PRODUCT_JOIN,
  orderItemProductGroupKeyExpr,
  orderItemProductLabelExpr,
} from '../utils/orderItemProductAnalyticsSql'
import { loadDailyOrdersForCashReport } from '../services/loadDailyOrdersForCashReport'
import {
  getCashRegisterDay,
  recalculateCashRegisterDay,
} from '../services/cashRegisterDayService'
import {
  getDepartmentCashActual,
  upsertDepartmentCashActual,
} from '../services/departmentCashActualService'
import { computeCashForReportDate, shouldIncludeOrderInCashRegister } from '../utils/reportOrderCash'
import { loadMonthCashCounterDaily } from '../services/cashCounterMonthService'
import { datesInMonth } from '../utils/calendarMonth'
import {
  hasFulfillmentDepartmentColumn,
  parseFulfillmentDepartmentId,
  isWaitingStatusSql,
  notWaitingStatusSql,
  paidPrepaymentStatusSql,
  unpaidPrepaymentStatusSql,
  revenueOrdersCondition,
  scopeByFulfillmentDepartment,
  effectiveLocationDepartmentExpr,
  type FulfillmentDepartmentScope,
} from '../utils/orderFulfillmentScope'
import { resolveDepartmentScope } from '../utils/resolveDepartmentScope'
import { completedStatusSql } from '../utils/orderStatusCatalog'
import { syncPayrollExpenses } from '../services/payrollExpenseSync'
import { syncRecurringExpenses } from '../services/recurringExpenseSync'
import { syncTurnoverTaxExpenses } from '../services/turnoverTaxExpenseSync'
import {
  buildLocationProfitabilityReport,
  loadDetailedExpensesByDepartment,
} from '../services/locationProfitabilityService'
import { buildCompanyFinancialReport } from '../services/companyFinancialReportService'

const router = Router()

const DEFAULT_REASON_PRESETS: Record<string, string[]> = {
  delete: [
    'Ошибочный заказ',
    'Дубликат заказа',
    'Клиент отказался',
    'Невозможно выполнить заказ',
    'Техническая ошибка',
  ],
  status_cancel: [
    'Клиент отменил заказ',
    'Не подтверждена предоплата',
    'Нет материалов в наличии',
    'Нарушены сроки выполнения',
    'Ошибочное оформление заказа',
  ],
  online_cancel: [
    'Клиент не вышел на связь',
    'Клиент отказался от заказа',
    'Не подтверждена предоплата',
    'Обнаружена ошибка в заказе',
    'Дубликат онлайн-заказа',
  ],
}

async function ensureReasonPresetsSettingsTable(db: any): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS reason_presets_settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      setting_key TEXT NOT NULL UNIQUE,
      presets_json TEXT NOT NULL,
      updated_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)
}

function normalizePresets(input: unknown, fallback: string[]): string[] {
  const arr = Array.isArray(input) ? input : fallback
  const normalized = arr
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .map((v) => v.slice(0, 120))
  return Array.from(new Set(normalized))
}

/** Парсит period (дни) или date_from/date_to в диапазон для аналитики */
function getAnalyticsDateRange(query: Record<string, unknown>): {
  startDate: Date
  endDate: Date | null
  dateParams: string[]
  dateFilter: (alias: string) => string
} {
  const dateFrom = query.date_from ? String(query.date_from).trim().slice(0, 10) : null
  const dateTo = query.date_to ? String(query.date_to).trim().slice(0, 10) : null
  const createdExpr = (alias: string) =>
    alias ? `COALESCE(${alias}.createdAt, ${alias}.created_at)` : 'COALESCE(createdAt, created_at)'
  if (dateFrom && dateTo) {
    const startDate = new Date(dateFrom + 'T00:00:00.000Z')
    const endDate = new Date(dateTo + 'T23:59:59.999Z')
    return {
      startDate,
      endDate,
      dateParams: [dateFrom, dateTo],
      dateFilter: (alias: string) => {
        const p = `substr(${createdExpr(alias)}, 1, 10)`
        return `${p} >= ? AND ${p} <= ?`
      }
    }
  }
  const days = parseInt(String(query.period ?? '30'), 10) || 30
  const startDate = new Date()
  startDate.setDate(startDate.getDate() - days)
  const startStr = startDate.toISOString().slice(0, 10)
  return {
    startDate,
    endDate: null,
    dateParams: [startStr],
    dateFilter: (alias: string) => {
      const p = `substr(${createdExpr(alias)}, 1, 10)`
      return `${p} >= ?`
    }
  }
}

async function fulfillmentScopeFromQuery(
  query: Record<string, unknown>,
  alias = 'o',
): Promise<{
  departmentId: FulfillmentDepartmentScope
  columnExists: boolean
  clause: string
  params: number[]
}> {
  const departmentId = parseFulfillmentDepartmentId(query.department_id)
  const columnExists = await hasFulfillmentDepartmentColumn()
  const scope = scopeByFulfillmentDepartment(alias, departmentId, { columnExists })
  return { departmentId, columnExists, ...scope }
}

async function resolveCashDepartmentId(req: { user?: { id: number; role?: string }; query?: unknown }): Promise<number | undefined | 'empty'> {
  const query = (req.query || {}) as Record<string, unknown>
  return resolveDepartmentScope({
    user: req.user ?? null,
    queryDepartmentId: query.department_id,
  })
}

function emptyCashRegisterPayload(date: string) {
  return {
    date,
    cash_in_today: 0,
    issued_today: 0,
    issued_by_operators: [] as Array<{ user_id: number; user_name: string; amount: number }>,
    contributions_by_user: [] as Array<{ user_id: number; amount: number }>,
    order_volume_work_day: 0,
    orders_included_count: 0,
    orders_zero_cash: [] as unknown[],
  }
}

async function loadExpensesByDepartment(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
): Promise<{ byDepartment: Map<number | null, number>; companyWide: number }> {
  const empty = { byDepartment: new Map<number | null, number>(), companyWide: 0 }
  try {
    await syncPayrollExpenses(dateFrom, dateTo)
    await syncTurnoverTaxExpenses(dateFrom, dateTo)
    await syncRecurringExpenses()
    const table = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expenses'")
    if (!table) return empty
    const hasDeptCol = await hasColumn('expenses', 'department_id')
    const deptSelect = hasDeptCol ? 'department_id' : 'NULL as department_id'
    const rows = await db.all<Array<{ department_id: number | null; total: number }>>(
      `SELECT ${deptSelect}, COALESCE(SUM(amount), 0) as total
         FROM expenses
        WHERE substr(COALESCE(expense_date, created_at), 1, 10) >= ?
          AND substr(COALESCE(expense_date, created_at), 1, 10) <= ?
        GROUP BY ${hasDeptCol ? 'department_id' : '1'}`,
      dateFrom,
      dateTo,
    )
    const byDepartment = new Map<number | null, number>()
    let companyWide = 0
    for (const row of rows) {
      const deptId = row.department_id == null ? null : Number(row.department_id)
      const amt = Number(row.total || 0)
      byDepartment.set(deptId, (byDepartment.get(deptId) || 0) + amt)
      if (deptId == null) companyWide += amt
    }
    return { byDepartment, companyWide }
  } catch {
    return empty
  }
}

// GET /api/reports/daily/:date/summary — дневная сводка
router.get('/daily/:date/summary', asyncHandler(async (req, res) => {
  const d = String(req.params.date || '').slice(0, 10)
  if (!d) { res.status(400).json({ message: 'date required' }); return }
  const db = await getDb()
  const ordersCount = await db.get<any>(
    `SELECT COUNT(1) as c FROM orders WHERE substr(COALESCE(createdAt, created_at),1,10) = ? AND ${notWaitingStatusSql('status')}`, d
  )
  const hasBonusSpent = await hasColumn('orders', 'bonus_spent').catch(() => false)
  const bonusSpentRef = hasBonusSpent ? 'COALESCE(o.bonus_spent, 0)' : undefined
  const orderTotalExpr = sqlOrderTotalAfterDiscount('o.id', 'COALESCE(o.discount_percent, 0)', bonusSpentRef)
  const dayCreated = `substr(COALESCE(o.created_at, o.createdAt), 1, 10) = ?`
  const notWaiting = notWaitingStatusSql('o.status')
  const sums = await db.get<any>(
    `SELECT
        (SELECT COALESCE(SUM(${orderTotalExpr}), 0) FROM orders o WHERE ${dayCreated} AND ${notWaiting}) as total_revenue,
        (SELECT COALESCE(SUM(i.quantity), 0) FROM items i
           JOIN orders o ON o.id = i.orderId WHERE ${dayCreated} AND ${notWaiting}) as items_qty,
        (SELECT COALESCE(SUM(i.clicks), 0) FROM items i
           JOIN orders o ON o.id = i.orderId WHERE ${dayCreated} AND ${notWaiting}) as total_clicks,
        (SELECT COALESCE(SUM(i.sheets), 0) FROM items i
           JOIN orders o ON o.id = i.orderId WHERE ${dayCreated} AND ${notWaiting}) as total_sheets,
        (SELECT COALESCE(SUM(i.waste), 0) FROM items i
           JOIN orders o ON o.id = i.orderId WHERE ${dayCreated} AND ${notWaiting}) as total_waste`,
    d,
    d,
    d,
    d,
    d,
  )
  let hasPrepayCol = false
  let hasPaymentChannel = false
  try {
    hasPrepayCol = await hasColumn('orders', 'prepaymentUpdatedAt')
    hasPaymentChannel = await hasColumn('orders', 'payment_channel')
  } catch {
    hasPrepayCol = false
    hasPaymentChannel = false
  }
  const prepayDateFilter = hasPrepayCol
    ? `substr(COALESCE(prepaymentUpdatedAt, created_at, createdAt), 1, 10) = ?`
    : `substr(COALESCE(created_at, createdAt), 1, 10) = ?`
  const paidPrepay = paidPrepaymentStatusSql('')
  const unpaidPrepay = unpaidPrepaymentStatusSql('')
  const isInvoice = hasPaymentChannel
    ? "(LOWER(TRIM(COALESCE(prepaymentStatus, ''))) = 'bank' OR LOWER(TRIM(COALESCE(payment_channel, ''))) = 'invoice')"
    : "(LOWER(TRIM(COALESCE(prepaymentStatus, ''))) = 'bank')"
  const prepay = await db.get<any>(
    `SELECT 
        COALESCE(SUM(CASE WHEN ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as paid_amount,
        COALESCE(SUM(CASE WHEN ${unpaidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as pending_amount,
        COALESCE(SUM(COALESCE(prepaymentAmount, 0)), 0) as total_amount,
        COALESCE(SUM(CASE WHEN ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 ELSE 0 END), 0) as paid_count,
        COALESCE(SUM(CASE WHEN ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as invoice_paid_amount,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) = 'online' AND NOT ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as online_paid_amount,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) != 'online' AND NOT ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as offline_paid_amount,
        COALESCE(SUM(CASE WHEN ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 ELSE 0 END), 0) as invoice_count,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) = 'online' AND NOT ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 ELSE 0 END), 0) as online_count,
        COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) != 'online' AND NOT ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 ELSE 0 END), 0) as offline_count
       FROM orders WHERE ${prepayDateFilter} AND ${notWaitingStatusSql('status')}`,
    d,
  )
  const materials = await db.all<any>(
    `SELECT m.id as materialId, m.name as material_name,
            SUM(CASE WHEN mm.delta < 0 THEN -mm.delta ELSE 0 END) AS spent
       FROM material_moves mm
       JOIN materials m ON m.id = mm.material_id
      WHERE substr(mm.created_at,1,10) = ?
      GROUP BY m.id, m.name
      ORDER BY spent DESC
      LIMIT 5`, d
  )
  const ordTotalSql = sqlOrderTotalAfterDiscount('o.id', 'COALESCE(o.discount_percent, 0)', bonusSpentRef)
  const debtInfo = await db.get<any>(
    `SELECT
       COALESCE(SUM(${ordTotalSql}), 0) AS total_orders_amount,
       COALESCE(SUM(COALESCE(o.prepaymentAmount, 0)), 0) AS total_prepayment_amount,
       COALESCE(SUM(${ordTotalSql}) - SUM(COALESCE(o.prepaymentAmount, 0)), 0) AS total_debt
     FROM orders o
     WHERE substr(COALESCE(o.created_at, o.createdAt), 1, 10) = ?
       AND ${notWaiting}`,
    d,
  )

  let debtClosedToday = 0
  try {
    const row = await db.get<{ s: number }>(
      `SELECT COALESCE(SUM(dce.amount), 0) AS s
         FROM debt_closed_events dce
         LEFT JOIN orders o ON o.id = dce.order_id
        WHERE dce.closed_date = ?
          AND (o.id IS NULL OR ${notWaitingStatusSql('o.status')})`,
      d
    )
    debtClosedToday = Number(row?.s ?? 0)
  } catch {
    /* таблица может отсутствовать до миграции */
  }

  res.json({
    date: d,
    orders_count: Number((ordersCount as any)?.c || 0),
    total_revenue: Number(sums?.total_revenue || 0),
    items_qty: Number(sums?.items_qty || 0),
    total_clicks: Number(sums?.total_clicks || 0),
    total_sheets: Number(sums?.total_sheets || 0),
    total_waste: Number(sums?.total_waste || 0),
    prepayment: prepay,
    debt: debtInfo,
    debt_closed_today: debtClosedToday,
    materials_spent_top: materials
  })
}))

// GET /api/reports/daily/:date/orders — заказы и позиции за день (глобально)
router.get('/daily/:date/orders', asyncHandler(async (req, res) => {
  const d = String(req.params.date || '').slice(0, 10)
  if (!d) { res.status(400).json({ message: 'date required' }); return }
  const departmentId = await resolveCashDepartmentId(req as AuthenticatedRequest)
  if (departmentId === 'empty') {
    res.json({ date: d, department_id: null, orders: [], issued_orders_total: 0, issued_by_operators: [] })
    return
  }

  const { orders, issued_orders_total, issued_by_operators } = await loadDailyOrdersForCashReport(d, departmentId, {
    includeItems: true,
  })
  res.json({ date: d, department_id: departmentId ?? null, orders, issued_orders_total, issued_by_operators })
}))

// GET /api/reports/daily/:date/cash-register — итог кассы за день (источник истины для счётчиков)
router.get('/daily/:date/cash-register', asyncHandler(async (req, res) => {
  const d = String(req.params.date || '').slice(0, 10)
  if (!d) { res.status(400).json({ message: 'date required' }); return }
  const departmentId = await resolveCashDepartmentId(req as AuthenticatedRequest)
  if (departmentId === 'empty') {
    res.json(emptyCashRegisterPayload(d))
    return
  }
  const payload = await getCashRegisterDay(d, departmentId)
  res.json(payload)
}))

// POST /api/reports/daily/:date/cash-register/recalculate — backfill оплат + пересчёт кассы
router.post('/daily/:date/cash-register/recalculate', asyncHandler(async (req, res) => {
  const d = String(req.params.date || '').slice(0, 10)
  if (!d) { res.status(400).json({ message: 'date required' }); return }
  const departmentId = await resolveCashDepartmentId(req as AuthenticatedRequest)
  if (departmentId === 'empty') {
    res.json(emptyCashRegisterPayload(d))
    return
  }
  const payload = await recalculateCashRegisterDay(d, departmentId)
  res.json(payload)
}))

// GET /api/reports/daily/:date/cash-actual — факт с терминала по точке
router.get('/daily/:date/cash-actual', asyncHandler(async (req, res) => {
  const d = String(req.params.date || '').slice(0, 10)
  if (!d) { res.status(400).json({ message: 'date required' }); return }
  const departmentId = await resolveCashDepartmentId(req as AuthenticatedRequest)
  if (departmentId === 'empty' || departmentId == null) {
    res.json({ date: d, department_id: null, cash_actual: null })
    return
  }
  const cash_actual = await getDepartmentCashActual(d, departmentId)
  res.json({ date: d, department_id: departmentId, cash_actual })
}))

// PUT /api/reports/daily/:date/cash-actual — сохранить факт кассы точки
router.put('/daily/:date/cash-actual', asyncHandler(async (req, res) => {
  const authUser = (req as AuthenticatedRequest).user
  if (!authUser?.id) { res.status(401).json({ message: 'Unauthorized' }); return }
  const d = String(req.params.date || '').slice(0, 10)
  if (!d) { res.status(400).json({ message: 'date required' }); return }
  const departmentId = await resolveCashDepartmentId(req as AuthenticatedRequest)
  if (departmentId === 'empty' || departmentId == null) {
    res.status(400).json({ message: 'Укажите точку для сохранения кассы' })
    return
  }
  const raw = (req.body as { cash_actual?: number })?.cash_actual
  const amount = Number(raw)
  if (!Number.isFinite(amount)) {
    res.status(400).json({ message: 'Некорректная сумма' })
    return
  }
  const cash_actual = await upsertDepartmentCashActual(d, departmentId, amount, authUser.id)
  res.json({ date: d, department_id: departmentId, cash_actual })
}))

// GET /api/reports/daily-cash-by-month — касса по дням за месяц (month=YYYY-MM)
router.get('/daily-cash-by-month', asyncHandler(async (req, res) => {
  const month = String((req.query as any)?.month || '').slice(0, 7)
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ message: 'month=YYYY-MM required' })
    return
  }
  const departmentId = await resolveCashDepartmentId(req as AuthenticatedRequest)
  if (departmentId === 'empty') {
    const cash_in_today_by_date: Record<string, number> = {}
    for (const date of datesInMonth(month)) cash_in_today_by_date[date] = 0
    res.json({
      month,
      byDate: {},
      cash_in_today_by_date,
      cash_actual_by_date: {},
      previous_cash_actual: null,
    })
    return
  }
  const db = await getDb()
  const columnExists = await hasFulfillmentDepartmentColumn()
  const fulfillmentScope = scopeByFulfillmentDepartment('o', departmentId, { columnExists })
  let hasPrepaymentUpdatedAt = false
  try {
    hasPrepaymentUpdatedAt = await hasColumn('orders', 'prepaymentUpdatedAt')
  } catch {
    hasPrepaymentUpdatedAt = false
  }
  let hasDebtClosedCash = false
  try {
    hasDebtClosedCash = !!(await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='debt_closed_events'"))
  } catch { /* ignore */ }
  const prepayCol = hasPrepaymentUpdatedAt ? 'o.prepaymentUpdatedAt' : 'NULL as prepaymentUpdatedAt'
  const monthParts = [
    'substr(COALESCE(o.created_at, o.createdAt), 1, 7) = ?',
  ]
  const monthParams: string[] = [month]
  if (hasPrepaymentUpdatedAt) {
    monthParts.push('substr(o.prepaymentUpdatedAt, 1, 7) = ?')
    monthParams.push(month)
  }
  if (hasDebtClosedCash) {
    monthParts.push(
      `EXISTS (SELECT 1 FROM debt_closed_events dce WHERE dce.order_id = o.id AND substr(dce.closed_date, 1, 7) = ?)`,
    )
    monthParams.push(month)
  }
  let hasPaymentChannelCash = false
  let hasIsInternalCash = false
  try {
    hasPaymentChannelCash = await hasColumn('orders', 'payment_channel')
    hasIsInternalCash = await hasColumn('orders', 'is_internal')
  } catch { /* ignore */ }
  const paymentChannelCashSelect = hasPaymentChannelCash
    ? hasIsInternalCash
      ? "CASE WHEN COALESCE(o.is_internal,0)=1 THEN 'internal' ELSE COALESCE(o.payment_channel, 'cash') END as payment_channel"
      : "COALESCE(o.payment_channel, 'cash') as payment_channel"
    : "'cash' as payment_channel"
  const orders = await db.all<any>(
    `SELECT o.id, o.userId as user_id, o.prepaymentAmount, o.prepaymentStatus, o.paymentMethod,
            ${paymentChannelCashSelect},
            COALESCE(o.created_at, o.createdAt) as created_at,
            ${prepayCol}
       FROM orders o
      WHERE (${monthParts.join(' OR ')})
        AND COALESCE(o.prepaymentAmount, 0) > 0
        AND ${notWaitingStatusSql('o.status')}
        ${fulfillmentScope.clause}`,
    ...monthParams,
    ...fulfillmentScope.params,
  )
  const issueByOrderDay = new Map<string, number>()
  if (hasDebtClosedCash) {
    const debtRows = (await db.all(
      'SELECT order_id, closed_date, amount FROM debt_closed_events WHERE substr(closed_date, 1, 7) = ?',
      month,
    )) as unknown as Array<{ order_id: number; closed_date: string; amount: number }>
    for (const r of debtRows) {
      issueByOrderDay.set(`${r.order_id}:${String(r.closed_date).slice(0, 10)}`, Number(r.amount))
    }
  }
  const byDate: Record<string, { total: number; contributions: Array<{ user_id: number; amount: number }> }> = {}
  const addCash = (day: string, userId: number, amt: number) => {
    if (!day.startsWith(month) || amt <= 0) return
    if (!byDate[day]) byDate[day] = { total: 0, contributions: [] }
    byDate[day].total += amt
    const existing = byDate[day].contributions.find((c) => c.user_id === userId)
    if (existing) existing.amount += amt
    else byDate[day].contributions.push({ user_id: userId, amount: amt })
  }
  for (const o of orders) {
    const created = String(o.created_at ?? '').slice(0, 10)
    const prepayDay = hasPrepaymentUpdatedAt ? String(o.prepaymentUpdatedAt ?? '').slice(0, 10) : ''
    const days = new Set<string>()
    if (created.length >= 10) days.add(created)
    if (prepayDay.length >= 10) days.add(prepayDay)
    if (hasDebtClosedCash) {
      for (const key of issueByOrderDay.keys()) {
        const [oid, day] = key.split(':')
        if (Number(oid) === Number(o.id)) days.add(day)
      }
    }
    for (const day of days) {
      const issueAmt = issueByOrderDay.get(`${o.id}:${day}`)
      const cash = computeCashForReportDate(
        {
          ...o,
          cash_from_issue_today: issueAmt !== undefined ? issueAmt : null,
        },
        day,
      )
      if (!shouldIncludeOrderInCashRegister(o, day, cash)) continue
      const uid = o.user_id != null ? Number(o.user_id) : 0
      addCash(day, uid, cash)
    }
  }
  const daily = await loadMonthCashCounterDaily(
    month,
    typeof departmentId === 'number' ? departmentId : undefined,
  )
  res.json({ month, department_id: departmentId ?? null, byDate, ...daily })
}))

// GET /api/reports/analytics/products/popularity — популярность продуктов
router.get('/analytics/products/popularity', asyncHandler(async (req, res) => {
  const { limit = '10' } = req.query
  const limitNum = parseInt(limit as string) || 10
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const days = endDate
    ? Math.ceil((endDate.getTime() - startDate.getTime()) / 86400000)
    : parseInt(String(req.query.period || '30'), 10) || 30

  const db = await getDb()
  // Отменённые = мягко удалённые онлайн-заказы (status=0 + is_cancelled=1).
  // Status 5 = «Передан в ПВЗ» — это активный статус, не отмена.
  const hasIsCancelledPop = await hasColumn('orders', 'is_cancelled')
  const notCancelledCond = hasIsCancelledPop
    ? `(${notWaitingStatusSql('o.status')} AND COALESCE(o.is_cancelled, 0) = 0)`
    : notWaitingStatusSql('o.status')
  const orderScopeCond = `${dateFilter('o')} AND ${notCancelledCond}${fulfillment.clause}`
  const orderScopeParams = [...dateParams, ...fulfillment.params]

  const itemG = orderItemProductGroupKeyExpr()
  const itemL = orderItemProductLabelExpr()

  const productPopularity = await db.all<any>(
    `SELECT MAX(${itemL}) as product_type, COUNT(DISTINCT o.id) as order_count, SUM(i.quantity) as total_quantity,
      SUM(i.price * i.quantity) as total_revenue, AVG(i.price) as avg_price, MAX(COALESCE(o.createdAt, o.created_at)) as last_order_date
     FROM items i
     JOIN orders o ON o.id = i.orderId
     ${ORDER_ITEM_PRODUCT_JOIN}
     WHERE ${orderScopeCond}
     GROUP BY (${itemG})
     ORDER BY total_revenue DESC LIMIT ?`,
    [...orderScopeParams, limitNum]
  )

  const categoryStats = await db.all<any>(
    `SELECT CASE WHEN LOWER(i.type) LIKE '%визит%' THEN 'Визитки'
        WHEN LOWER(i.type) LIKE '%листов%' OR LOWER(i.type) LIKE '%flyer%' THEN 'Листовки'
        WHEN LOWER(i.type) LIKE '%буклет%' OR LOWER(i.type) LIKE '%каталог%' THEN 'Буклеты/Каталоги'
        WHEN LOWER(i.type) LIKE '%плакат%' OR LOWER(i.type) LIKE '%poster%' THEN 'Плакаты'
        WHEN LOWER(i.type) LIKE '%календар%' THEN 'Календари' ELSE 'Другое' END as category,
      COUNT(DISTINCT o.id) as order_count, SUM(i.quantity) as total_quantity, SUM(i.price * i.quantity) as total_revenue
     FROM items i JOIN orders o ON o.id = i.orderId WHERE ${orderScopeCond}
     GROUP BY category ORDER BY total_revenue DESC`,
    orderScopeParams
  )

  const productTrends = await db.all<any>(
    `SELECT DATE(COALESCE(o.createdAt, o.created_at)) as date, MAX(${itemL}) as product_type, COUNT(DISTINCT o.id) as daily_orders,
      SUM(i.price * i.quantity) as daily_revenue
     FROM items i
     JOIN orders o ON o.id = i.orderId
     ${ORDER_ITEM_PRODUCT_JOIN}
     WHERE ${orderScopeCond}
     GROUP BY DATE(COALESCE(o.createdAt, o.created_at)), (${itemG})
     ORDER BY date DESC, daily_revenue DESC`,
    orderScopeParams
  )

  const averageOrderValue = await db.all<any>(
    `SELECT MAX(${itemL}) as product_type, AVG(i.price * i.quantity) as avg_order_value, COUNT(DISTINCT o.id) as orders_with_product
     FROM items i
     JOIN orders o ON o.id = i.orderId
     ${ORDER_ITEM_PRODUCT_JOIN}
     WHERE ${orderScopeCond}
     GROUP BY (${itemG})
     HAVING COUNT(DISTINCT o.id) >= 3
     ORDER BY avg_order_value DESC`,
    orderScopeParams
  )

  const revenueCond = revenueOrdersCondition('o')
  const periodRevenueRow = await db.get<{ total_revenue: number }>(`
    SELECT COALESCE(SUM(
      (1 - COALESCE(o.discount_percent, 0) / 100.0) * COALESCE(i_totals.raw_total, 0)
    ), 0) as total_revenue
    FROM orders o
    LEFT JOIN (
      SELECT orderId, COALESCE(SUM(
        CASE
          WHEN json_valid(params) = 1
            AND json_type(json_extract(params, '$.storedTotalCost')) IN ('integer', 'real')
          THEN CAST(json_extract(params, '$.storedTotalCost') AS REAL)
          ELSE CAST(price AS REAL) * CAST(MAX(1, COALESCE(quantity, 1)) AS REAL)
        END
      ), 0) as raw_total FROM items GROUP BY orderId
    ) i_totals ON i_totals.orderId = o.id
    WHERE ${dateFilter('o')}
      AND ${revenueCond}
      AND ${notCancelledCond}
      ${fulfillment.clause}
  `, [...dateParams, ...fulfillment.params])
  const total_revenue = Number(periodRevenueRow?.total_revenue ?? 0)

  res.json({
    period: { days, startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined },
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    total_revenue,
    productPopularity,
    categoryStats,
    productTrends,
    averageOrderValue
  })
}))

// GET /api/reports/analytics/financial/profitability — финансовая аналитика
router.get('/analytics/financial/profitability', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const days = endDate ? Math.ceil((endDate.getTime() - startDate.getTime()) / 86400000) : parseInt(String(req.query.period || '30'), 10) || 30
  const db = await getDb()
  const hasIsCancelledFin = await hasColumn('orders', 'is_cancelled')
  const notCancelled = hasIsCancelledFin
    ? `(${notWaitingStatusSql('o.status')} AND COALESCE(o.is_cancelled, 0) = 0)`
    : notWaitingStatusSql('o.status')
  const notCancelledNoAlias = hasIsCancelledFin
    ? `(${notWaitingStatusSql('status')} AND COALESCE(is_cancelled, 0) = 0)`
    : notWaitingStatusSql('status')
  const orderScopeCond = `${dateFilter('o')} AND ${notCancelled}${fulfillment.clause}`
  const orderScopeParams = [...dateParams, ...fulfillment.params]
  const fulfillmentNoAlias = fulfillment.clause.replace(/\bo\./g, '')
  const orderScopeNoAlias = `${dateFilter('')} AND ${notCancelledNoAlias}${fulfillmentNoAlias}`
  const orderScopeNoAliasParams = [...dateParams, ...fulfillment.params]

  const gkF = orderItemProductGroupKeyExpr()
  const labF = orderItemProductLabelExpr()

  const productProfitability = await db.all<any>(`
    SELECT MAX(${labF}) as product_type, SUM(i.price * i.quantity) as total_revenue, COUNT(DISTINCT o.id) as order_count,
      AVG(i.price * i.quantity) as avg_order_value, SUM(i.quantity) as total_items
    FROM items i
    JOIN orders o ON o.id = i.orderId
    ${ORDER_ITEM_PRODUCT_JOIN}
    WHERE ${orderScopeCond}
    GROUP BY (${gkF})
    ORDER BY total_revenue DESC
  `, orderScopeParams)

  const hasPaymentChannelFin = await hasColumn('orders', 'payment_channel').catch(() => false)
  const paidPrepay = paidPrepaymentStatusSql('')
  const unpaidPrepay = unpaidPrepaymentStatusSql('')
  const isInvoice = hasPaymentChannelFin
    ? "(LOWER(TRIM(COALESCE(prepaymentStatus, ''))) = 'bank' OR LOWER(TRIM(COALESCE(payment_channel, ''))) = 'invoice')"
    : "(LOWER(TRIM(COALESCE(prepaymentStatus, ''))) = 'bank')"

  const paymentAnalysis = await db.get<any>(`
    SELECT
      COUNT(CASE WHEN LOWER(COALESCE(paymentMethod, '')) = 'online' AND NOT ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 END) as online_orders,
      COUNT(CASE WHEN ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 END) as invoice_orders,
      COUNT(CASE WHEN LOWER(COALESCE(paymentMethod, '')) NOT IN ('online', 'telegram') AND NOT ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 END) as offline_orders,
      COUNT(CASE WHEN LOWER(COALESCE(paymentMethod, '')) = 'telegram' AND NOT ${isInvoice} AND ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN 1 END) as telegram_orders,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) = 'online' AND NOT ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as online_revenue,
      COALESCE(SUM(CASE WHEN ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as invoice_revenue,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) NOT IN ('online', 'telegram') AND NOT ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as offline_revenue,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(paymentMethod, '')) = 'telegram' AND NOT ${isInvoice} AND ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as telegram_revenue,
      AVG(CASE WHEN ${paidPrepay} AND COALESCE(prepaymentAmount, 0) > 0 THEN prepaymentAmount END) as avg_payment_amount
    FROM orders WHERE ${orderScopeNoAlias}
  `, orderScopeNoAliasParams)

  const prepaymentAnalysis = await db.get<any>(`
    SELECT
      COUNT(CASE WHEN ${paidPrepay} THEN 1 END) as paid_prepayments,
      COUNT(CASE WHEN ${unpaidPrepay} THEN 1 END) as pending_prepayments,
      COALESCE(SUM(CASE WHEN ${paidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as total_paid_prepayment,
      COALESCE(SUM(CASE WHEN ${unpaidPrepay} THEN COALESCE(prepaymentAmount, 0) ELSE 0 END), 0) as total_pending_prepayment,
      AVG(CASE WHEN ${paidPrepay} THEN prepaymentAmount END) as avg_paid_prepayment
    FROM orders WHERE ${orderScopeNoAlias} AND COALESCE(prepaymentAmount, 0) > 0
  `, orderScopeNoAliasParams)

  const createdExpr = 'COALESCE(o.createdAt, o.created_at)'
  const createdDateExpr = `substr(${createdExpr}, 1, 10)`
  const startDateStr = startDate.toISOString().slice(0, 10)
  const endDateStr = endDate ? endDate.toISOString().slice(0, 10) : null
  const currentRangeCondition = endDateStr
    ? `${createdDateExpr} >= ? AND ${createdDateExpr} <= ? AND ${notCancelled}${fulfillment.clause}`
    : `${createdDateExpr} >= ? AND ${notCancelled}${fulfillment.clause}`
  const currentRangeParams = endDateStr
    ? [startDateStr, endDateStr, ...fulfillment.params]
    : [startDateStr, ...fulfillment.params]

  const avgCheckTrend = await db.all<any>(`
    WITH order_totals AS (
      SELECT
        o.id as order_id,
        DATE(${createdExpr}) as date,
        (1 - COALESCE(o.discount_percent, 0) / 100.0) * COALESCE(SUM(i.price * i.quantity), 0) as order_total
      FROM orders o
      LEFT JOIN items i ON i.orderId = o.id
      WHERE ${currentRangeCondition}
      GROUP BY o.id, DATE(${createdExpr})
    )
    SELECT
      date,
      COUNT(order_id) as orders_count,
      COALESCE(SUM(order_total), 0) as total_revenue,
      COALESCE(AVG(order_total), 0) as avg_check
    FROM order_totals
    GROUP BY date
    ORDER BY date
  `, currentRangeParams)

  const currentAvgRow = await db.get<any>(`
    WITH order_totals AS (
      SELECT
        o.id as order_id,
        (1 - COALESCE(o.discount_percent, 0) / 100.0) * COALESCE(SUM(i.price * i.quantity), 0) as order_total
      FROM orders o
      LEFT JOIN items i ON i.orderId = o.id
      WHERE ${currentRangeCondition}
      GROUP BY o.id
    )
    SELECT COALESCE(AVG(order_total), 0) as avg_check, COUNT(order_id) as orders_count
    FROM order_totals
  `, currentRangeParams)

  const compareEnd = endDate ? new Date(endDate) : new Date()
  const compareSpanMs = Math.max(24 * 60 * 60 * 1000, compareEnd.getTime() - startDate.getTime())
  const prevEnd = new Date(startDate.getTime() - 1)
  const prevStart = new Date(prevEnd.getTime() - compareSpanMs)
  const prevRangeParams = [prevStart.toISOString().slice(0, 10), prevEnd.toISOString().slice(0, 10)]
  const prevAvgRow = await db.get<any>(`
    WITH order_totals AS (
      SELECT
        o.id as order_id,
        (1 - COALESCE(o.discount_percent, 0) / 100.0) * COALESCE(SUM(i.price * i.quantity), 0) as order_total
      FROM orders o
      LEFT JOIN items i ON i.orderId = o.id
      WHERE ${createdDateExpr} >= ? AND ${createdDateExpr} <= ? AND ${notWaitingStatusSql('o.status')}
      GROUP BY o.id
    )
    SELECT COALESCE(AVG(order_total), 0) as avg_check, COUNT(order_id) as orders_count
    FROM order_totals
  `, prevRangeParams)

  const currentAvgCheck = Number(currentAvgRow?.avg_check ?? 0)
  const previousAvgCheck = Number(prevAvgRow?.avg_check ?? 0)
  const trendPercent = previousAvgCheck > 0 ? ((currentAvgCheck - previousAvgCheck) / previousAvgCheck) * 100 : null

  res.json({
    period: { days, startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined },
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    productProfitability,
    paymentAnalysis,
    prepaymentAnalysis,
    avgCheckTrend,
    avgCheckSummary: {
      current_avg_check: currentAvgCheck,
      current_orders_count: Number(currentAvgRow?.orders_count ?? 0),
      previous_avg_check: previousAvgCheck,
      previous_orders_count: Number(prevAvgRow?.orders_count ?? 0),
      trend_percent: trendPercent
    }
  })
}))

// GET /api/reports/analytics/orders/status-funnel — анализ статусов заказов
router.get('/analytics/orders/status-funnel', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const days = endDate ? Math.ceil((endDate.getTime() - startDate.getTime()) / 86400000) : parseInt(String(req.query.period || '30'), 10) || 30
  const db = await getDb()
  const hasFunnelIsCancelled = await hasColumn('orders', 'is_cancelled')
  const orderScopeCond = `${dateFilter('o')}${fulfillment.clause}`
  const orderScopeParams = [...dateParams, ...fulfillment.params]
  const fulfillmentNoAlias = fulfillment.clause.replace(/\bo\./g, '')
  const orderScopeNoAlias = `${dateFilter('')}${fulfillmentNoAlias}`
  const orderScopeNoAliasParams = [...dateParams, ...fulfillment.params]

  const statusFunnel = await db.all<any>(`
    SELECT COALESCE(os.name, CASE WHEN o.status = 0 THEN 'Отменён (пул)' ELSE CAST(o.status AS TEXT) END) as status_name,
      o.status, COUNT(*) as count,
      SUM(CASE WHEN ${isWaitingStatusSql('o.status')} THEN 0 ELSE COALESCE(o.prepaymentAmount, 0) END) as total_amount,
      AVG(CASE WHEN ${isWaitingStatusSql('o.status')} THEN NULL ELSE COALESCE(o.prepaymentAmount, 0) END) as avg_amount
    FROM orders o
    LEFT JOIN order_statuses os ON os.id = o.status
    WHERE ${orderScopeCond}
    GROUP BY o.status, status_name ORDER BY o.status
  `, orderScopeParams)

  const totalActiveCond = hasFunnelIsCancelled
    ? `${notWaitingStatusSql('status')} AND COALESCE(is_cancelled, 0) = 0`
    : notWaitingStatusSql('status')
  const notWaitingPlain = notWaitingStatusSql('status')

  const statusConversion = await db.all<any>(`
    SELECT DATE(COALESCE(createdAt, created_at)) as date,
      COUNT(CASE WHEN status >= 2 AND ${notWaitingPlain} THEN 1 END) as confirmed_orders,
      COUNT(CASE WHEN status >= 3 AND ${notWaitingPlain} THEN 1 END) as in_progress_orders,
      COUNT(CASE WHEN status >= 4 AND ${notWaitingPlain} THEN 1 END) as ready_orders,
      COUNT(CASE WHEN ${completedStatusSql('status')} THEN 1 END) as completed_orders,
      COUNT(CASE WHEN ${totalActiveCond} THEN 1 END) as total_active,
      COUNT(CASE WHEN ${totalActiveCond} THEN 1 END) as total_created
    FROM orders WHERE ${orderScopeNoAlias}
    GROUP BY DATE(COALESCE(createdAt, created_at)) ORDER BY date DESC
  `, orderScopeNoAliasParams)

  const avgProcessingTime = await db.all<any>(`
    SELECT AVG(JULIANDAY(COALESCE(updatedAt, updated_at)) - JULIANDAY(COALESCE(createdAt, created_at))) * 24 as avg_hours_to_complete, COUNT(*) as completed_orders
    FROM orders WHERE ${completedStatusSql('status')} AND ${orderScopeNoAlias} AND COALESCE(updatedAt, updated_at) > COALESCE(createdAt, created_at)
  `, orderScopeNoAliasParams)

  const cancelledCond = hasFunnelIsCancelled
    ? `(status = 0 OR COALESCE(is_cancelled, 0) = 1)`
    : 'status = 0'

  const cancellationReasons = await db.all<any>(`
    SELECT COUNT(*) as cancelled_count,
      SUM(CASE WHEN ${isWaitingStatusSql('status')} THEN 0 ELSE COALESCE(prepaymentAmount, 0) END) as cancelled_amount
    FROM orders WHERE ${cancelledCond} AND ${orderScopeNoAlias}
  `, orderScopeNoAliasParams)

  res.json({
    period: { days, startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined },
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    statusFunnel,
    statusConversion,
    avgProcessingTime: avgProcessingTime[0],
    cancellationReasons: cancellationReasons[0]
  })
}))

// GET /api/reports/analytics/revenue/yearly — выручка за последние 12 месяцев, по месяцам
router.get('/analytics/revenue/yearly', asyncHandler(async (req, res) => {
  const db = await getDb()
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const revenueCond = revenueOrdersCondition('o')

  const rows = await db.all<Array<{ month: string; orders: number; revenue: number }>>(`
    SELECT
      strftime('%Y-%m', COALESCE(o.createdAt, o.created_at)) AS month,
      COUNT(*) AS orders,
      SUM(COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0)) AS revenue
    FROM orders o
    LEFT JOIN (${SQL_ITEMS_SUBTOTAL_BY_ORDER}) i_totals ON i_totals.orderId = o.id
    WHERE
      substr(COALESCE(o.createdAt, o.created_at), 1, 10) >= date('now', '-12 months')
      AND ${revenueCond}
      ${fulfillment.clause}
    GROUP BY month
    ORDER BY month
  `, fulfillment.params)

  const total_revenue = rows.reduce((s, r) => s + Number(r.revenue || 0), 0)
  const total_orders = rows.reduce((s, r) => s + Number(r.orders || 0), 0)

  res.json({
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    total_revenue,
    total_orders,
    by_month: rows.map(r => ({
      month: r.month,
      orders: Number(r.orders || 0),
      revenue: Number(r.revenue || 0),
    })),
  })
}))

// GET /api/reports/analytics/revenue/by-location — выручка по точкам исполнения
router.get('/analytics/revenue/by-location', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const includeByMonth = req.query.by_month === '1' || req.query.by_month === 'true'
  const db = await getDb()
  const columnExists = await hasFulfillmentDepartmentColumn()
  const revenueCond = revenueOrdersCondition('o')
  const dateCond = dateFilter('o')

  const departments = await db.all<Array<{ id: number; name: string; code: string | null }>>(
    `SELECT id, name, code FROM departments WHERE COALESCE(is_active, 1) = 1 ORDER BY sort_order ASC, name ASC`,
  )

  const groupExpr = effectiveLocationDepartmentExpr('o', { columnExists })
  const deptJoin = `LEFT JOIN departments d ON d.id = (${groupExpr})`

  const locationRows = await db.all<Array<{ department_id: number | null; name: string | null; orders: number; revenue: number }>>(`
    SELECT ${groupExpr} as department_id,
           MAX(d.name) as name,
           COUNT(*) as orders,
           SUM(COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0)) as revenue
    FROM orders o
    ${deptJoin}
    LEFT JOIN (${SQL_ITEMS_SUBTOTAL_BY_ORDER}) i_totals ON i_totals.orderId = o.id
    WHERE ${dateCond} AND ${revenueCond}
    GROUP BY ${groupExpr}
  `, dateParams)

  const revenueByDept = new Map<number | null, { orders: number; revenue: number; name: string | null }>()
  for (const row of locationRows) {
    const deptId = row.department_id == null ? null : Number(row.department_id)
    revenueByDept.set(deptId, {
      orders: Number(row.orders || 0),
      revenue: Number(row.revenue || 0),
      name: row.name,
    })
  }

  const unassignedRow = revenueByDept.get(null)
  const unassigned = Number(unassignedRow?.revenue || 0)
  revenueByDept.delete(null)

  const locations = departments.map((dept) => {
    const stats = revenueByDept.get(dept.id)
    revenueByDept.delete(dept.id)
    return {
      department_id: dept.id,
      name: dept.name,
      code: dept.code,
      orders: stats?.orders ?? 0,
      revenue: stats?.revenue ?? 0,
    }
  })

  for (const [deptId, stats] of revenueByDept.entries()) {
    if (deptId == null) continue
    locations.push({
      department_id: deptId,
      name: stats.name || `Точка #${deptId}`,
      code: null,
      orders: stats.orders,
      revenue: stats.revenue,
    })
  }

  const company_total = locations.reduce((s, l) => s + l.revenue, 0) + unassigned

  let by_month: Array<{ month: string; revenue: number; orders: number }> | undefined
  if (includeByMonth) {
    const monthRows = await db.all<Array<{ month: string; orders: number; revenue: number }>>(`
      SELECT strftime('%Y-%m', COALESCE(o.createdAt, o.created_at)) as month,
             COUNT(*) as orders,
             SUM(COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0)) as revenue
      FROM orders o
      LEFT JOIN (${SQL_ITEMS_SUBTOTAL_BY_ORDER}) i_totals ON i_totals.orderId = o.id
      WHERE ${dateCond} AND ${revenueCond}
      GROUP BY month
      ORDER BY month
    `, dateParams)
    by_month = monthRows.map((r) => ({
      month: r.month,
      orders: Number(r.orders || 0),
      revenue: Number(r.revenue || 0),
    }))
  }

  res.json({
    period: {
      startDate: startDate.toISOString(),
      endDate: endDate?.toISOString() ?? undefined,
    },
    locations: locations.map(({ department_id, name, revenue, orders }) => ({
      department_id,
      name,
      orders,
      revenue,
    })),
    unassigned,
    company_total,
    ...(by_month ? { by_month } : {}),
  })
}))

// GET /api/reports/analytics/pnl — P&L по точкам исполнения
router.get('/analytics/pnl', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const includePayroll = req.query.include_payroll === '1' || req.query.include_payroll === 'true'
  const includeCogs = req.query.include_cogs === '1' || req.query.include_cogs === 'true'
  const db = await getDb()
  const columnExists = await hasFulfillmentDepartmentColumn()
  const revenueCond = revenueOrdersCondition('o')
  const dateCond = `${dateFilter('o')}${fulfillment.clause}`
  const revenueParams = [...dateParams, ...fulfillment.params]

  const dateFromStr = startDate.toISOString().slice(0, 10)
  const dateToStr = (endDate ?? new Date()).toISOString().slice(0, 10)

  const departments = await db.all<Array<{ id: number; name: string }>>(
    `SELECT id, name FROM departments WHERE COALESCE(is_active, 1) = 1 ORDER BY sort_order ASC, name ASC`,
  )

  const groupExpr = effectiveLocationDepartmentExpr('o', { columnExists })
  const deptJoin = `LEFT JOIN departments d ON d.id = (${groupExpr})`

  const revenueRows = await db.all<Array<{ department_id: number | null; name: string | null; revenue: number }>>(`
    SELECT ${groupExpr} as department_id,
           MAX(d.name) as name,
           SUM(COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0)) as revenue
    FROM orders o
    ${deptJoin}
    LEFT JOIN (${SQL_ITEMS_SUBTOTAL_BY_ORDER}) i_totals ON i_totals.orderId = o.id
    WHERE ${dateCond} AND ${revenueCond}
    GROUP BY ${groupExpr}
  `, revenueParams)

  const revenueByDept = new Map<number | null, number>()
  for (const row of revenueRows) {
    const deptId = row.department_id == null ? null : Number(row.department_id)
    revenueByDept.set(deptId, Number(row.revenue || 0))
  }
  const unassigned_revenue = Number(revenueByDept.get(null) || 0)
  revenueByDept.delete(null)

  const expensesSummary = await loadDetailedExpensesByDepartment(db, dateFromStr, dateToStr)

  const buildLocation = (departmentId: number, name: string) => {
    const revenue = Number(revenueByDept.get(departmentId) || 0)
    const exp = expensesSummary.byDepartment.get(departmentId)
    const totalDeptExp = Number(exp?.total || 0)
    const payrollAmt = Number(exp?.payroll || 0)
    const cogsAmt = Number(exp?.cogs || 0)
    const opexAmt = Number(exp?.opex || 0)
    const taxAmt = Number(exp?.tax || 0)
    // Расходы в expenses уже включают ФОТ и COGS (если синкаются/заведены); показываем их детализацией без двойного вычитания
    const expensesWithoutBreakdown = Math.max(
      0,
      Math.round((totalDeptExp - (includePayroll ? payrollAmt : 0) - (includeCogs ? cogsAmt : 0)) * 100) / 100,
    )
    const result = Math.round((revenue - totalDeptExp) * 100) / 100
    return {
      department_id: departmentId,
      name,
      revenue,
      expenses: includePayroll || includeCogs ? expensesWithoutBreakdown : totalDeptExp,
      expenses_total: totalDeptExp,
      opex: opexAmt,
      tax: taxAmt,
      ...(includePayroll ? { payroll: payrollAmt } : {}),
      ...(includeCogs ? { cogs: cogsAmt } : {}),
      by_category: exp?.by_category ?? [],
      result,
    }
  }

  const locations = departments.map((d) => buildLocation(d.id, d.name))
  for (const [deptId] of revenueByDept.entries()) {
    if (!locations.some((l) => l.department_id === deptId)) {
      locations.push(buildLocation(deptId, `Точка #${deptId}`))
    }
  }
  for (const deptId of expensesSummary.byDepartment.keys()) {
    if (!locations.some((l) => l.department_id === deptId)) {
      locations.push(buildLocation(deptId, `Точка #${deptId}`))
    }
  }

  const cw = expensesSummary.companyWide
  const cwExpensesDisplay = Math.max(
    0,
    Math.round((cw.total - (includePayroll ? cw.payroll : 0) - (includeCogs ? cw.cogs : 0)) * 100) / 100,
  )
  const company_wide: {
    expenses: number
    expenses_total: number
    opex: number
    tax: number
    payroll?: number
    cogs?: number
    by_category: typeof cw.by_category
  } = {
    expenses: includePayroll || includeCogs ? cwExpensesDisplay : cw.total,
    expenses_total: cw.total,
    opex: cw.opex,
    tax: cw.tax,
    by_category: cw.by_category,
  }
  if (includePayroll) company_wide.payroll = cw.payroll
  if (includeCogs) company_wide.cogs = cw.cogs

  const totalRevenue = Math.round((locations.reduce((s, l) => s + l.revenue, 0) + unassigned_revenue) * 100) / 100
  const totalExpensesAll = Math.round((locations.reduce((s, l) => s + l.expenses_total, 0) + cw.total) * 100) / 100
  const totalPayroll = Math.round((locations.reduce((s, l) => s + (l.payroll ?? 0), 0) + (company_wide.payroll ?? 0)) * 100) / 100
  const totalCogs = Math.round((locations.reduce((s, l) => s + (l.cogs ?? 0), 0) + (company_wide.cogs ?? 0)) * 100) / 100
  const totalExpensesDisplay = Math.max(
    0,
    Math.round((totalExpensesAll - (includePayroll ? totalPayroll : 0) - (includeCogs ? totalCogs : 0)) * 100) / 100,
  )

  const totals: {
    revenue: number
    expenses: number
    expenses_total: number
    payroll?: number
    cogs?: number
    result: number
  } = {
    revenue: totalRevenue,
    expenses: includePayroll || includeCogs ? totalExpensesDisplay : totalExpensesAll,
    expenses_total: totalExpensesAll,
    result: Math.round((totalRevenue - totalExpensesAll) * 100) / 100,
  }
  if (includePayroll) totals.payroll = totalPayroll
  if (includeCogs) totals.cogs = totalCogs

  res.json({
    period: {
      startDate: startDate.toISOString(),
      endDate: endDate?.toISOString() ?? undefined,
    },
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    locations,
    company_wide,
    unassigned_revenue,
    totals,
  })
}))

// GET /api/reports/analytics/location-profitability — расширенная рентабельность точек (потоки X/Y/Z, перетоки, P&L, тренд)
router.get('/analytics/location-profitability', asyncHandler(async (req, res) => {
  const { startDate, endDate } = getAnalyticsDateRange(req.query)
  const dateFrom = startDate.toISOString().slice(0, 10)
  const dateTo = (endDate ?? new Date()).toISOString().slice(0, 10)
  const trendMonths = Number(req.query.trend_months) || 6

  const report = await buildLocationProfitabilityReport({
    dateFrom,
    dateTo,
    trendMonths,
  })
  res.json(report)
}))

// GET /api/reports/analytics/company-summary — сводная финансовая отчётность компании (в плюсе / в минусе, 12 мес. P&L + Cash Flow)
router.get('/analytics/company-summary', asyncHandler(async (req, res) => {
  const { startDate, endDate } = getAnalyticsDateRange(req.query)
  const dateFrom = startDate.toISOString().slice(0, 10)
  const dateTo = (endDate ?? new Date()).toISOString().slice(0, 10)
  const months = Number(req.query.months) || 12

  const report = await buildCompanyFinancialReport({
    dateFrom,
    dateTo,
    months,
  })
  res.json(report)
}))

// GET /api/reports/analytics/orders/list — первичка заказов для drill-down из KPI
router.get('/analytics/orders/list', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const db = await getDb()

  const statusFilter = req.query.status ? String(req.query.status) : 'all'
  const reasonFilter = req.query.reason_filter ? String(req.query.reason_filter) : ''
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const departmentId = typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : undefined
  const limitRaw = Number(req.query.limit ?? 100)
  const limit = Math.min(500, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 100))
  const offsetRaw = Number(req.query.offset ?? 0)
  const offset = Math.max(0, Number.isFinite(offsetRaw) ? offsetRaw : 0)
  const hasIsCancelledList = await hasColumn('orders', 'is_cancelled')
  const hasPaymentChannelList = await hasColumn('orders', 'payment_channel').catch(() => false)
  const paidPrepayList = paidPrepaymentStatusSql('o')
  const unpaidPrepayList = unpaidPrepaymentStatusSql('o')
  const cancelledListCond = hasIsCancelledList ? 'COALESCE(o.is_cancelled, 0) = 1' : 'o.status = 0'
  const notCancelledListCond = hasIsCancelledList
    ? `(${notWaitingStatusSql('o.status')} AND COALESCE(o.is_cancelled, 0) = 0)`
    : notWaitingStatusSql('o.status')

  const where: string[] = [dateFilter('o')]
  const params: any[] = [...dateParams]

  if (fulfillment.clause) {
    where.push(fulfillment.clause.trim().replace(/^AND\s+/i, ''))
    params.push(...fulfillment.params)
  }

  if (!statusFilter || statusFilter === 'all') {
    where.push(notWaitingStatusSql('o.status'))
  } else if (statusFilter === 'revenue') {
      where.push(notCancelledListCond)
      where.push(revenueOrdersCondition('o'))
    } else if (statusFilter === 'paid') {
      where.push(notWaitingStatusSql('o.status'))
      where.push(paidPrepayList)
    } else if (statusFilter === 'pending_payment') {
      where.push(notCancelledListCond)
      where.push(unpaidPrepayList)
    } else if (statusFilter === 'completed') {
      where.push(completedStatusSql('o.status'))
    } else if (statusFilter === 'cancelled') {
      where.push(cancelledListCond)
    } else if (statusFilter === 'created') {
      where.push('o.status = 0')
    } else {
      const numericStatus = Number(statusFilter)
      if (Number.isFinite(numericStatus)) {
        where.push('o.status = ?')
        params.push(numericStatus)
      }
    }


  const ageHoursExpr = `(JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24`
  if (reasonFilter) {
    // Отменённые = мягко удалённые (status=0, is_cancelled=1) или жёстко удалённые (нет в БД).
    // Status 5 = «Передан в ПВЗ» — активный статус, не отмена.
    if (reasonFilter === 'cancellation_no_prepayment') {
      where.push(`${cancelledListCond} AND COALESCE(o.prepaymentAmount, 0) = 0`)
    } else if (reasonFilter === 'cancellation_unpaid_prepayment') {
      where.push(`${cancelledListCond} AND ${unpaidPrepayList}`)
    } else if (reasonFilter === 'cancellation_after_paid') {
      where.push(`${cancelledListCond} AND ${paidPrepayList}`)
    } else if (reasonFilter === 'delay_waiting_payment') {
      where.push(`${notWaitingStatusSql('o.status')} AND o.status IN (1,2,3,4,5,6) AND ${unpaidPrepayList} AND ${ageHoursExpr} > 24`)
    } else if (reasonFilter === 'delay_long_production') {
      where.push(`${notWaitingStatusSql('o.status')} AND o.status IN (3,4) AND ${ageHoursExpr} > 48`)
    } else if (reasonFilter === 'delay_initial_stuck') {
      where.push(`${notWaitingStatusSql('o.status')} AND o.status IN (1,2) AND ${ageHoursExpr} > 24`)
    } else {
      const hasCancellationEvents = !!(await db.get(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='order_cancellation_events'"
      ))
      if (hasCancellationEvents) {
        where.push(`EXISTS (
          SELECT 1 FROM order_cancellation_events e
          WHERE e.order_id = o.id AND e.reason_code = ?
        )`)
        params.push(reasonFilter)
      }
    }
  }

  const orderBaseQuery = `
    FROM orders o
    LEFT JOIN users u ON u.id = o.userId
    LEFT JOIN order_statuses os ON os.id = o.status
    LEFT JOIN (${SQL_ITEMS_SUBTOTAL_BY_ORDER}) i_totals ON i_totals.orderId = o.id
    WHERE ${where.join(' AND ')}
  `

  // Суммы по всей выборке без LIMIT — истинные итоги для шапки модалки
  const summaryRow = await db.get<{ total_orders: number; total_revenue: number }>(`
    SELECT
      COUNT(*) as total_orders,
      SUM(COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0)) as total_revenue
    ${orderBaseQuery}
  `, params)

  const rows = await db.all<any>(`
    SELECT
      o.id,
      o.number,
      o.status,
      COALESCE(o.createdAt, o.created_at) as created_at,
      COALESCE(os.name, CASE WHEN o.status = 0 THEN 'Отменён (пул)' ELSE CAST(o.status AS TEXT) END) as status_name,
      o.prepaymentStatus as prepayment_status,
      CASE
        WHEN LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) = 'bank' THEN 'Оплачен (по счёту)'
        WHEN LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) IN ('paid', 'successful', 'succeeded', 'completed') THEN
          CASE WHEN LOWER(COALESCE(o.paymentMethod, '')) = 'online' THEN 'Оплачен (онлайн)' ELSE 'Оплачен' END
        WHEN ${paidPrepayList} THEN 'Оплачен'
        WHEN LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) = 'pending' THEN 'Ожидает оплаты'
        WHEN LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) = 'failed' THEN 'Ошибка оплаты'
        WHEN COALESCE(o.prepaymentAmount, 0) = 0 THEN 'Без предоплаты'
        WHEN o.prepaymentStatus IS NULL OR TRIM(o.prepaymentStatus) = '' THEN '—'
        ELSE o.prepaymentStatus
      END as prepayment_status_label,
      o.paymentMethod as payment_method,
      ${hasPaymentChannelList ? "COALESCE(o.payment_channel, 'cash')" : "'cash'"} as payment_channel,
      COALESCE(o.prepaymentAmount, 0) as prepayment_amount,
      COALESCE(o.discount_percent, 0) as discount_percent,
      u.id as user_id,
      COALESCE(u.name, u.email, 'Без оператора') as user_name,
      COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0) as order_total
    ${orderBaseQuery}
    ORDER BY COALESCE(o.createdAt, o.created_at) DESC
    LIMIT ? OFFSET ?
  `, [...params, limit, offset])

  const summary = {
    total_orders: summaryRow?.total_orders ?? 0,
    total_revenue: summaryRow?.total_revenue ?? 0,
  }

  res.json({
    period: {
      startDate: startDate.toISOString(),
      endDate: endDate?.toISOString() ?? undefined
    },
    filters: {
      status: statusFilter,
      reason_filter: reasonFilter || null,
      department_id: departmentId ?? null,
      limit,
      offset
    },
    summary,
    orders: rows
  })
}))

// GET /api/reports/analytics/orders/reasons — топ причин отмен и задержек (эвристики)
router.get('/analytics/orders/reasons', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const db = await getDb()
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const departmentId = typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : undefined

  const baseWhere: string[] = [dateFilter('o')]
  const baseParams: any[] = [...dateParams]
  if (fulfillment.clause) {
    baseWhere.push(fulfillment.clause.trim().replace(/^AND\s+/i, ''))
    baseParams.push(...fulfillment.params)
  }

  const hasCancellationEvents = !!(await db.get(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='order_cancellation_events'"
  ))

  const paidPrepayReasons = paidPrepaymentStatusSql('o')
  const unpaidPrepayReasons = unpaidPrepaymentStatusSql('o')

  let cancellationRows: any[] = []
  if (hasCancellationEvents) {
    const eventWhere: string[] = []
    const eventParams: any[] = []
    if (endDate) {
      eventWhere.push("substr(e.created_at, 1, 10) >= ? AND substr(e.created_at, 1, 10) <= ?")
      eventParams.push(startDate.toISOString().slice(0, 10), endDate.toISOString().slice(0, 10))
    } else {
      eventWhere.push("substr(e.created_at, 1, 10) >= ?")
      eventParams.push(startDate.toISOString().slice(0, 10))
    }
    if (fulfillment.clause) {
      eventWhere.push(fulfillment.clause.trim().replace(/^AND\s+/i, '').replace(/\bo\./g, 'ord.'))
      eventParams.push(...fulfillment.params)
    }
    cancellationRows = await db.all<any>(`
      SELECT
        COALESCE(e.reason, 'Не указано') as reason,
        COALESCE(e.reason_code, 'unspecified') as reason_code,
        COUNT(*) as count
      FROM order_cancellation_events e
      LEFT JOIN orders ord ON ord.id = e.order_id
      WHERE ${eventWhere.join(' AND ')}
      GROUP BY reason, reason_code
      ORDER BY count DESC
      LIMIT 10
    `, eventParams)
  } else {
    cancellationRows = await db.all<any>(`
      SELECT
        CASE
          WHEN COALESCE(o.prepaymentAmount, 0) = 0 THEN 'Без предоплаты'
          WHEN ${paidPrepayReasons} THEN 'После оплаченной предоплаты'
          WHEN ${unpaidPrepayReasons} THEN 'Неоплаченная предоплата'
          ELSE 'Прочие'
        END as reason,
        CASE
          WHEN COALESCE(o.prepaymentAmount, 0) = 0 THEN 'cancellation_no_prepayment'
          WHEN ${paidPrepayReasons} THEN 'cancellation_after_paid'
          WHEN ${unpaidPrepayReasons} THEN 'cancellation_unpaid_prepayment'
          ELSE 'cancellation_other'
        END as reason_code,
        COUNT(*) as count
      FROM orders o
      WHERE ${baseWhere.join(' AND ')} AND o.status = 0
      GROUP BY reason, reason_code
      ORDER BY count DESC
      LIMIT 10
    `, baseParams)
  }

  const delayedRows = await db.all<any>(`
    SELECT
      CASE
        WHEN ${unpaidPrepayReasons} AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 24 THEN 'Ожидание предоплаты >24ч'
        WHEN o.status IN (3,4) AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 48 THEN 'Длительное производство >48ч'
        WHEN o.status IN (1,2) AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 24 THEN 'Долго в начальных статусах >24ч'
        ELSE 'Прочие задержки'
      END as reason,
      CASE
        WHEN ${unpaidPrepayReasons} AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 24 THEN 'delay_waiting_payment'
        WHEN o.status IN (3,4) AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 48 THEN 'delay_long_production'
        WHEN o.status IN (1,2) AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 24 THEN 'delay_initial_stuck'
        ELSE 'delay_other'
      END as reason_code,
      COUNT(*) as count
    FROM orders o
    WHERE ${baseWhere.join(' AND ')}
      AND o.status IN (1,2,3,4)
      AND (JULIANDAY('now') - JULIANDAY(COALESCE(o.createdAt, o.created_at))) * 24 > 24
    GROUP BY reason, reason_code
    ORDER BY count DESC
    LIMIT 10
  `, baseParams)

  const cancellationTotal = cancellationRows.reduce((s, r) => s + Number(r.count || 0), 0)
  const delayedTotal = delayedRows.reduce((s, r) => s + Number(r.count || 0), 0)

  const withPercent = (rows: any[], total: number) =>
    rows.map((r) => ({
      reason: r.reason,
      reason_code: r.reason_code,
      count: Number(r.count || 0),
      percent: total > 0 ? (Number(r.count || 0) / total) * 100 : 0
    }))

  res.json({
    period: { startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined },
    department_id: departmentId ?? null,
    cancellation_total: cancellationTotal,
    delayed_total: delayedTotal,
    cancellation_reasons: withPercent(cancellationRows, cancellationTotal),
    delay_reasons: withPercent(delayedRows, delayedTotal),
    notes: hasCancellationEvents
      ? 'Причины отмен: фактические (из журнала). Причины задержек: эвристические.'
      : 'Причины рассчитаны эвристически по данным статуса, предоплаты и времени в заказе.'
  })
}))

// GET /api/reports/analytics/reason-presets — пресеты причин для UI отмены/удаления
router.get('/analytics/reason-presets', asyncHandler(async (_req, res) => {
  const db = await getDb()
  await ensureReasonPresetsSettingsTable(db)

  const rows = await db.all<{ setting_key: string; presets_json: string }[]>(
    'SELECT setting_key, presets_json FROM reason_presets_settings WHERE setting_key IN (?, ?, ?)',
    ['delete', 'status_cancel', 'online_cancel']
  )

  const data: Record<string, string[]> = { ...DEFAULT_REASON_PRESETS }
  for (const row of rows as any[]) {
    try {
      const parsed = JSON.parse(row.presets_json)
      data[row.setting_key] = normalizePresets(parsed, DEFAULT_REASON_PRESETS[row.setting_key] || [])
    } catch {
      // ignore broken JSON and keep defaults
    }
  }

  res.json({
    delete: data.delete || DEFAULT_REASON_PRESETS.delete,
    status_cancel: data.status_cancel || DEFAULT_REASON_PRESETS.status_cancel,
    online_cancel: data.online_cancel || DEFAULT_REASON_PRESETS.online_cancel,
  })
}))

// PUT /api/reports/analytics/reason-presets — сохранить пресеты (только admin)
router.put('/analytics/reason-presets', asyncHandler(async (req, res) => {
  const user = (req as any).user as { id?: number; role?: string } | undefined
  if (!user?.id || user.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden' })
    return
  }

  const db = await getDb()
  await ensureReasonPresetsSettingsTable(db)

  const body = (req.body || {}) as Record<string, unknown>
  const payload: Record<string, string[]> = {
    delete: normalizePresets(body.delete, DEFAULT_REASON_PRESETS.delete),
    status_cancel: normalizePresets(body.status_cancel, DEFAULT_REASON_PRESETS.status_cancel),
    online_cancel: normalizePresets(body.online_cancel, DEFAULT_REASON_PRESETS.online_cancel),
  }

  for (const [key, presets] of Object.entries(payload)) {
    const json = JSON.stringify(presets)
    await db.run(
      `INSERT INTO reason_presets_settings (setting_key, presets_json, updated_by, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(setting_key) DO UPDATE SET
         presets_json = excluded.presets_json,
         updated_by = excluded.updated_by,
         updated_at = datetime('now')`,
      [key, json, user.id]
    )
  }

  res.json(payload)
}))

// GET /api/reports/analytics/managers/efficiency — эффективность менеджеров
// Отмена = status=0 (мягко удалённые) или is_cancelled=1. Status 5 = «Передан в ПВЗ», не отмена.
router.get('/analytics/managers/efficiency', asyncHandler(async (req, res) => {
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const departmentId = typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : undefined
  const { startDate, endDate } = getAnalyticsDateRange(req.query)
  const days = endDate ? Math.ceil((endDate.getTime() - startDate.getTime()) / 86400000) : parseInt(String(req.query.period || '30'), 10) || 30

  const startStr = startDate.toISOString().slice(0, 10)
  const endStr = endDate ? endDate.toISOString().slice(0, 10) : null
  const oCreated = 'COALESCE(o.createdAt, o.created_at)'
  const oDate = `substr(${oCreated}, 1, 10)`
  const oCreatedRange = endStr ? `${oDate} >= ? AND ${oDate} <= ?` : `${oDate} >= ?`
  const managerDateParams = endStr ? [startStr, endStr] : [startStr]

  const db = await getDb()
  const orderFulfillmentJoin = fulfillment.clause
    ? fulfillment.clause.trim().replace(/^AND\s+/i, '')
    : ''
  const orderFulfillmentParams = fulfillment.params
  const hasIsCancelled = await hasColumn('orders', 'is_cancelled')
  const cancelledCondition = hasIsCancelled
    ? '(o.status = 0 OR COALESCE(o.is_cancelled, 0) = 1)'
    : 'o.status = 0'
  const oUpdated = 'COALESCE(o.updatedAt, o.updated_at)'

  const managerEfficiency = await db.all<any>(
    `SELECT u.id as user_id, u.name as user_name,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as total_orders,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as completed_orders,
      COUNT(CASE WHEN ${cancelledCondition} THEN 1 END) as cancelled_orders,
      SUM(CASE WHEN ${notWaitingStatusSql('o.status')} THEN COALESCE(o.prepaymentAmount, 0) ELSE 0 END) as total_revenue,
      AVG(CASE WHEN ${notWaitingStatusSql('o.status')} THEN COALESCE(o.prepaymentAmount, 0) END) as avg_order_value,
      AVG(CASE WHEN ${oUpdated} > ${oCreated} THEN JULIANDAY(${oUpdated}) - JULIANDAY(${oCreated}) ELSE NULL END) * 24 as avg_processing_hours,
      COUNT(DISTINCT ${oDate}) as active_days, MAX(${oCreated}) as last_order_date
    FROM users u
    LEFT JOIN orders o ON o.userId = u.id AND ${oCreatedRange}${orderFulfillmentJoin ? ` AND ${orderFulfillmentJoin}` : ''}
    WHERE u.role IN ('admin', 'manager', 'user')
    GROUP BY u.id, u.name HAVING total_orders > 0 ORDER BY total_revenue DESC`,
    [...managerDateParams, ...orderFulfillmentParams]
  )

  const topManagerIds = managerEfficiency.slice(0, 3).map(m => m.user_id)
  const managerDailyStats = topManagerIds.length
    ? await db.all<any>(`
    SELECT o.userId as user_id, ${oDate} as date,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as daily_orders,
      SUM(CASE WHEN ${notWaitingStatusSql('o.status')} THEN COALESCE(o.prepaymentAmount, 0) ELSE 0 END) as daily_revenue,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as daily_completed
    FROM orders o WHERE ${oCreatedRange} AND ${notWaitingStatusSql('o.status')}${orderFulfillmentJoin ? ` AND ${orderFulfillmentJoin}` : ''} AND o.userId IN (${topManagerIds.map(() => '?').join(',')})
    GROUP BY o.userId, ${oDate} ORDER BY date DESC
  `, [...managerDateParams, ...orderFulfillmentParams, ...topManagerIds])
    : []

  const managerConversion = await db.all<any>(
    `SELECT u.id as user_id, u.name as user_name,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as confirmed_orders,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as completed_orders,
      COUNT(CASE WHEN ${notWaitingStatusSql('o.status')} THEN 1 END) as total_orders,
      100.0 as conversion_rate
    FROM users u LEFT JOIN orders o ON o.userId = u.id AND ${oCreatedRange}${orderFulfillmentJoin ? ` AND ${orderFulfillmentJoin}` : ''}
    WHERE u.role IN ('admin', 'manager', 'user')
    GROUP BY u.id, u.name HAVING total_orders > 0 ORDER BY total_orders DESC`,
    [...managerDateParams, ...orderFulfillmentParams]
  )

  res.json({
    period: { days, startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined },
    department_id: departmentId ?? null,
    managerEfficiency,
    managerDailyStats,
    managerConversion
  })
}))

// GET /api/reports/analytics/daily-activity — активность операторов по дням
router.get('/analytics/daily-activity', asyncHandler(async (req, res) => {
  const { startDate, endDate } = getAnalyticsDateRange(req.query)
  const startStr = startDate.toISOString().slice(0, 10)
  const endStr = endDate ? endDate.toISOString().slice(0, 10) : null
  const oCreated = 'COALESCE(o.created_at, o.createdAt)'
  const oDate = `substr(${oCreated}, 1, 10)`
  const oCreatedRange = endStr ? `${oDate} >= ? AND ${oDate} <= ?` : `${oDate} >= ?`
  const dateParams = endStr ? [startStr, endStr] : [startStr]

  const db = await getDb()

  // По каждому дню и оператору: заказы, сумма
  const dailyByUser = await db.all<any>(
    `SELECT ${oDate} as date, u.id as user_id, COALESCE(u.name, u.email, 'Без оператора') as user_name,
       COUNT(o.id) as orders_count,
       COALESCE(SUM(o.prepaymentAmount), 0) as total_amount
     FROM orders o
     LEFT JOIN users u ON o.userId = u.id
     WHERE ${oCreatedRange} AND ${notWaitingStatusSql('o.status')}
     GROUP BY ${oDate}, u.id, u.name, u.email
     ORDER BY date DESC, total_amount DESC`,
    dateParams
  )

  // Итоги по дням (все операторы)
  const dailyTotals = await db.all<any>(
    `SELECT ${oDate} as date,
       COUNT(o.id) as orders_count,
       COALESCE(SUM(o.prepaymentAmount), 0) as total_amount,
       COUNT(DISTINCT o.userId) as operators_count
     FROM orders o
     WHERE ${oCreatedRange} AND ${notWaitingStatusSql('o.status')}
     GROUP BY ${oDate}
     ORDER BY date DESC`,
    dateParams
  )

  // Общая сумма за период
  const overall = await db.get<any>(
    `SELECT COUNT(o.id) as orders_count, COALESCE(SUM(o.prepaymentAmount), 0) as total_amount
     FROM orders o
     WHERE ${oCreatedRange} AND ${notWaitingStatusSql('o.status')}`,
    dateParams
  )

  res.json({
    period: {
      startDate: startStr,
      endDate: endStr ?? startStr,
      days: endStr ? Math.ceil((new Date(endStr).getTime() - new Date(startStr).getTime()) / 86400000) + 1 : 30
    },
    dailyByUser,
    dailyTotals,
    overallTotal: {
      orders_count: Number(overall?.orders_count ?? 0),
      total_amount: Number(overall?.total_amount ?? 0)
    }
  })
}))

// Пустая структура ответа ABC-аналитики материалов (при ошибке или отсутствии данных)
const emptyMaterialsResponse = (period: { days: number; startDate: string; endDate?: string }) => ({
  period,
  abcAnalysis: [] as any[],
  abcSummary: { A: { count: 0, total_cost: 0, percentage: 0 }, B: { count: 0, total_cost: 0, percentage: 0 }, C: { count: 0, total_cost: 0, percentage: 0 } },
  categoryAnalysis: [] as any[],
  totalMaterials: 0,
  totalCost: 0
})

// GET /api/reports/analytics/materials/abc-analysis — ABC-анализ материалов
// material_moves.created_at может быть в формате SQLite (YYYY-MM-DD HH:MM:SS), сравниваем по дате через substr
router.get('/analytics/materials/abc-analysis', asyncHandler(async (req, res) => {
  const { startDate, endDate } = getAnalyticsDateRange(req.query)
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'ord')
  const days = endDate ? Math.ceil((endDate.getTime() - startDate.getTime()) / 86400000) : parseInt(String(req.query.period || '90'), 10) || 90
  const period = { days, startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined }
  const startStr = startDate.toISOString().slice(0, 10)
  const endStr = endDate ? endDate.toISOString().slice(0, 10) : null
  const matDateRange = endStr
    ? 'substr(mm.created_at, 1, 10) >= ? AND substr(mm.created_at, 1, 10) <= ?'
    : 'substr(mm.created_at, 1, 10) >= ?'
  const matDateParams = endStr ? [startStr, endStr] : [startStr]

  const db = await getDb()
  const orderJoin = fulfillment.clause
    ? `LEFT JOIN orders ord ON ord.id = mm.order_id AND ${fulfillment.clause.trim().replace(/^AND\s+/i, '')}`
    : ''
  const orderJoinParams = fulfillment.params

  let materialsConsumption: any[]
  try {
    materialsConsumption = await db.all<any>(`
    SELECT m.id as material_id, m.name as material_name, mc.name as category_name,
      SUM(CASE WHEN mm.delta < 0 THEN -mm.delta ELSE 0 END) as total_consumed,
      SUM(CASE WHEN mm.delta < 0 THEN -mm.delta * COALESCE(mm.price, 0) ELSE 0 END) as total_cost,
      COUNT(DISTINCT substr(mm.created_at, 1, 10)) as usage_days, MAX(mm.created_at) as last_usage,
      AVG(CASE WHEN mm.delta < 0 THEN -mm.delta ELSE NULL END) as avg_daily_consumption
    FROM materials m
    LEFT JOIN material_categories mc ON mc.id = m.category_id
    LEFT JOIN material_moves mm ON mm.material_id = m.id AND ${matDateRange}
    ${orderJoin}
    WHERE ${matDateRange}${fulfillment.clause ? ` AND (mm.order_id IS NULL OR ord.id IS NOT NULL)` : ''}
    GROUP BY m.id, m.name, mc.name HAVING total_consumed > 0 ORDER BY total_cost DESC
  `, [...matDateParams, ...orderJoinParams, ...matDateParams])
  } catch (err) {
    console.error('Materials ABC query failed:', err)
    res.json(emptyMaterialsResponse(period))
    return
  }

  const totalCost = materialsConsumption.reduce((sum, m) => sum + m.total_cost, 0)
  const safeTotal = totalCost > 0 ? totalCost : 1

  let cumulativeCost = 0
  const abcAnalysis = materialsConsumption.map(material => {
    cumulativeCost += material.total_cost
    const cumulativePercentage = (cumulativeCost / safeTotal) * 100

    let abc_class, abc_description
    if (cumulativePercentage <= 80) {
      abc_class = 'A'
      abc_description = 'Высокозначимые материалы'
    } else if (cumulativePercentage <= 95) {
      abc_class = 'B'
      abc_description = 'Среднеззначимые материалы'
    } else {
      abc_class = 'C'
      abc_description = 'Низкозначимые материалы'
    }

    return {
      ...material,
      cumulative_cost: cumulativeCost,
      cumulative_percentage: cumulativePercentage,
      abc_class,
      abc_description
    }
  })

  const abcStats = {
    A: abcAnalysis.filter(m => m.abc_class === 'A'),
    B: abcAnalysis.filter(m => m.abc_class === 'B'),
    C: abcAnalysis.filter(m => m.abc_class === 'C')
  }

  const abcSummary = {
    A: {
      count: abcStats.A.length,
      total_cost: abcStats.A.reduce((sum, m) => sum + m.total_cost, 0),
      percentage: abcStats.A.length > 0 ? (abcStats.A.reduce((sum, m) => sum + m.total_cost, 0) / safeTotal * 100) : 0
    },
    B: {
      count: abcStats.B.length,
      total_cost: abcStats.B.reduce((sum, m) => sum + m.total_cost, 0),
      percentage: abcStats.B.length > 0 ? (abcStats.B.reduce((sum, m) => sum + m.total_cost, 0) / safeTotal * 100) : 0
    },
    C: {
      count: abcStats.C.length,
      total_cost: abcStats.C.reduce((sum, m) => sum + m.total_cost, 0),
      percentage: abcStats.C.length > 0 ? (abcStats.C.reduce((sum, m) => sum + m.total_cost, 0) / safeTotal * 100) : 0
    }
  }

  const categoryAnalysis = await db.all<any>(`
    SELECT mc.name as category_name, COUNT(DISTINCT m.id) as materials_count,
      SUM(CASE WHEN mm.delta < 0 THEN -mm.delta ELSE 0 END) as total_consumed,
      SUM(CASE WHEN mm.delta < 0 THEN -mm.delta * COALESCE(mm.price, 0) ELSE 0 END) as total_cost,
      AVG(CASE WHEN mm.delta < 0 THEN -mm.delta ELSE NULL END) as avg_consumption
    FROM material_categories mc
    LEFT JOIN materials m ON m.category_id = mc.id
    LEFT JOIN material_moves mm ON mm.material_id = m.id AND ${matDateRange}
    ${orderJoin}
    WHERE ${matDateRange}${fulfillment.clause ? ` AND (mm.order_id IS NULL OR ord.id IS NOT NULL)` : ''}
    GROUP BY mc.id, mc.name HAVING total_consumed > 0 ORDER BY total_cost DESC
  `, [...matDateParams, ...orderJoinParams, ...matDateParams])

  res.json({
    period,
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    abcAnalysis,
    abcSummary,
    categoryAnalysis,
    totalMaterials: materialsConsumption.length,
    totalCost
  })
}))

// Рабочие часы: 9:00–20:00. Часы из ISO/SQLite: substr(createdAt, 12, 2)
const WORK_HOUR_START = 9
const WORK_HOUR_END = 20
function workHoursCondition(alias: string): string {
  const col = alias ? `${alias}.createdAt` : 'createdAt'
  const created = `COALESCE(${col}, ${alias ? `${alias}.created_at` : 'created_at'})`
  return `CAST(SUBSTR(${created}, 12, 2) AS INTEGER) BETWEEN ${WORK_HOUR_START} AND ${WORK_HOUR_END}`
}

// GET /api/reports/analytics/time/peak-hours — временная аналитика только по рабочим часам 9–20
router.get('/analytics/time/peak-hours', asyncHandler(async (req, res) => {
  const { startDate, endDate, dateParams, dateFilter } = getAnalyticsDateRange(req.query)
  const fulfillment = await fulfillmentScopeFromQuery(req.query as Record<string, unknown>, 'o')
  const days = endDate ? Math.ceil((endDate.getTime() - startDate.getTime()) / 86400000) : parseInt(String(req.query.period || '30'), 10) || 30
  const db = await getDb()
  const dateAndWorkHours = `${dateFilter('o')} AND ${workHoursCondition('o')} AND ${notWaitingStatusSql('o.status')}${fulfillment.clause}`
  const timeParams = [...dateParams, ...fulfillment.params]

  const hourlyRaw = await db.all<any>(`
    SELECT CAST(SUBSTR(COALESCE(o.createdAt, o.created_at), 12, 2) AS INTEGER) as hour, COUNT(o.id) as orders_count,
      SUM(COALESCE(o.prepaymentAmount, 0)) as total_revenue,
      AVG(COALESCE(o.prepaymentAmount, 0)) as avg_order_value,
      COUNT(DISTINCT substr(COALESCE(o.createdAt, o.created_at), 1, 10)) as active_days
    FROM orders o WHERE ${dateAndWorkHours}
    GROUP BY hour ORDER BY hour
  `, timeParams)

  // Градация по часам 9–20: заполняем все часы, отсутствующие = 0
  const hourMap = new Map<number, { hour: string; orders_count: number; total_revenue: number; avg_order_value: number | null; active_days: number }>()
  for (let h = WORK_HOUR_START; h <= WORK_HOUR_END; h++) {
    hourMap.set(h, { hour: String(h).padStart(2, '0'), orders_count: 0, total_revenue: 0, avg_order_value: null, active_days: 0 })
  }
  for (const row of hourlyRaw) {
    const h = Number(row.hour)
    if (h >= WORK_HOUR_START && h <= WORK_HOUR_END) {
      hourMap.set(h, {
        hour: String(h).padStart(2, '0'),
        orders_count: row.orders_count,
        total_revenue: row.total_revenue,
        avg_order_value: row.avg_order_value,
        active_days: row.active_days
      })
    }
  }
  const hourlyAnalysis = Array.from({ length: WORK_HOUR_END - WORK_HOUR_START + 1 }, (_, i) => hourMap.get(WORK_HOUR_START + i)!)

  const oDateExpr = "substr(COALESCE(o.createdAt, o.created_at), 1, 10) || ' 00:00:00'"
  const weekdayHourlyRaw = await db.all<any>(`
    SELECT CASE strftime('%w', ${oDateExpr}) WHEN '0' THEN 'Воскресенье' WHEN '1' THEN 'Понедельник'
      WHEN '2' THEN 'Вторник' WHEN '3' THEN 'Среда' WHEN '4' THEN 'Четверг' WHEN '5' THEN 'Пятница' WHEN '6' THEN 'Суббота' END as weekday,
      CAST(SUBSTR(COALESCE(o.createdAt, o.created_at), 12, 2) AS INTEGER) as hour, COUNT(o.id) as orders_count, SUM(COALESCE(o.prepaymentAmount, 0)) as total_revenue
    FROM orders o WHERE ${dateAndWorkHours}
    GROUP BY strftime('%w', ${oDateExpr}), hour, weekday ORDER BY strftime('%w', ${oDateExpr}), hour
  `, timeParams)
  const weekdayHourlyAnalysis = weekdayHourlyRaw.filter((r: any) => r.hour >= WORK_HOUR_START && r.hour <= WORK_HOUR_END)

  const peakAmongWorkHours = hourlyAnalysis.length ? hourlyAnalysis.reduce((max, h) => h.orders_count > max.orders_count ? h : max, hourlyAnalysis[0]) : { hour: '09', orders_count: 0 }
  const peakPeriods = {
    peakHour: peakAmongWorkHours,
    peakWeekday: await db.get<any>(`
      SELECT CASE strftime('%w', ${oDateExpr}) WHEN '0' THEN 'Воскресенье' WHEN '1' THEN 'Понедельник' WHEN '2' THEN 'Вторник'
        WHEN '3' THEN 'Среда' WHEN '4' THEN 'Четверг' WHEN '5' THEN 'Пятница' WHEN '6' THEN 'Суббота' END as weekday,
        COUNT(o.id) as orders_count, SUM(COALESCE(o.prepaymentAmount, 0)) as total_revenue
      FROM orders o WHERE ${dateAndWorkHours}
      GROUP BY strftime('%w', ${oDateExpr}), weekday ORDER BY orders_count DESC LIMIT 1
    `, timeParams) || { weekday: '—', orders_count: 0, total_revenue: 0 },
    busiestTimeSlot: hourlyAnalysis.length ? peakAmongWorkHours : { hour: '09', orders_count: 0 }
  }

  // Сегменты внутри рабочих часов: 9–12, 12–15, 15–18, 18–20
  const timeOfDayTrends = {
    morning: hourlyAnalysis.filter(h => parseInt(h.hour) >= 9 && parseInt(h.hour) < 12).reduce((sum, h) => sum + h.orders_count, 0),
    afternoon: hourlyAnalysis.filter(h => parseInt(h.hour) >= 12 && parseInt(h.hour) < 15).reduce((sum, h) => sum + h.orders_count, 0),
    evening: hourlyAnalysis.filter(h => parseInt(h.hour) >= 15 && parseInt(h.hour) < 18).reduce((sum, h) => sum + h.orders_count, 0),
    night: hourlyAnalysis.filter(h => parseInt(h.hour) >= 18 && parseInt(h.hour) <= 20).reduce((sum, h) => sum + h.orders_count, 0)
  }

  res.json({
    period: { days, startDate: startDate.toISOString(), endDate: endDate?.toISOString() ?? undefined },
    department_id: typeof fulfillment.departmentId === 'number' ? fulfillment.departmentId : null,
    workHours: { start: WORK_HOUR_START, end: WORK_HOUR_END },
    hourlyAnalysis,
    weekdayHourlyAnalysis,
    peakPeriods,
    timeOfDayTrends
  })
}))

// GET /api/materials/report/top — топ материалов по расходу
router.get('/materials/top', asyncHandler(async (req, res) => {
  const { from, to, limit = 10 } = req.query as any
  const where: string[] = []
  const params: any[] = []
  if (from) { where.push('mm.created_at >= ?'); params.push(String(from)) }
  if (to) { where.push('mm.created_at <= ?'); params.push(String(to)) }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : ''
  const db = await getDb()
  const rows = await db.all<any>(
    `SELECT m.id, m.name, SUM(CASE WHEN mm.delta < 0 THEN -mm.delta ELSE 0 END) AS spent
       FROM material_moves mm
       JOIN materials m ON m.id = mm.material_id
      ${whereSql}
      GROUP BY m.id, m.name
      ORDER BY spent DESC
      LIMIT ?`,
    ...params,
    Number(limit)
  )
  res.json(rows)
}))

// GET /api/materials/report/forecast — прогноз заказов материалов
router.get('/materials/forecast', asyncHandler(async (req, res) => {
  const db = await getDb()
  const rows = await db.all<any>(
    `SELECT m.id, m.name, m.unit, m.quantity, m.min_quantity,
            ROUND(m.quantity * 0.5, 2) AS suggested_order
       FROM materials m
      WHERE m.min_quantity IS NOT NULL AND m.quantity <= m.min_quantity
      ORDER BY (m.min_quantity - m.quantity) DESC`
  )
  res.json(rows)
}))

export default router
