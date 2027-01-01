import { getDb } from '../config/database'
import { hasColumn } from '../utils/tableSchemaCache'
import { SQL_ITEMS_SUBTOTAL_BY_ORDER } from '../utils/orderAmountsSql'
import {
  effectiveLocationDepartmentExpr,
  hasFulfillmentDepartmentColumn,
  hasOriginDepartmentColumn,
  paidPrepaymentStatusSql,
  revenueOrdersCondition,
} from '../utils/orderFulfillmentScope'
import { completedStatusSql } from '../utils/orderStatusCatalog'
import { syncPayrollExpenses } from './payrollExpenseSync'
import { syncTurnoverTaxExpenses } from './turnoverTaxExpenseSync'
import { syncRecurringExpenses } from './recurringExpenseSync'

export interface FlowMetrics {
  orders: number
  revenue: number
  paid: number
}

export interface ExpenseCategoryBreakdown {
  category_id: number | null
  category_name: string
  kind: string
  amount: number
}

export interface DepartmentExpensesBreakdown {
  total: number
  opex: number
  payroll: number
  tax: number
  cogs: number
  by_category: ExpenseCategoryBreakdown[]
}

export interface LocationFlowRow {
  department_id: number
  name: string
  code: string | null
  /** X1: CRM-заказы, созданные на этой точке и сделанные на ней */
  own_local: FlowMetrics
  /** X2: CRM-заказы, созданные на этой точке, но переданные делать на другую точку */
  own_transferred_out: FlowMetrics
  /** Y: CRM-заказы, созданные на другой точке, но переданные делать сюда (оборудование) */
  transferred_in: FlowMetrics
  /** Z: Онлайн-заказы (сайт / telegram / mini_app) с выдачей/исполнением на этой точке */
  online_pickup: FlowMetrics & {
    by_source: {
      website: FlowMetrics
      telegram: FlowMetrics
      mini_app: FlowMetrics
    }
  }
  /** Итого локальный трафик (X1 + X2) */
  origin_total: FlowMetrics
  /** Итого исполнение/выдача (X1 + Y + Z) — совпадает со старой метрикой by-location */
  fulfillment_total: FlowMetrics
  /** Локальный вклад адреса (X1 + X2 + Z) */
  local_plus_online: FlowMetrics
  /** Разбивка оплат по заказам, исполняемым на точке (X1 + Y + Z) */
  payments: {
    cash: number
    online: number
    invoice: number
    debt: number
  }
  /** Разбивка расходов точки за период */
  expenses: DepartmentExpensesBreakdown
  /** P&L оценки без доп. % COGS (пользователь может задать % себестоимости в UI) */
  pnl: {
    /** (X1 + X2 + Z) - expenses */
    as_sales_point: number
    /** (X1 + Y + Z) - expenses */
    as_production: number
    /** (X1 + 0.5*X2 + 0.5*Y + Z) - expenses */
    split_50_50: number
  }
  /** Среднемесячные показатели за окно тренда (для калькулятора «остаться / переехать») */
  avg_monthly: {
    months_count: number
    own_local_revenue: number
    own_transferred_out_revenue: number
    transferred_in_revenue: number
    online_pickup_revenue: number
    sales_point_revenue: number
    production_revenue: number
    expenses: number
    opex: number
    payroll: number
    tax: number
    cogs: number
    pnl_sales_point: number
    pnl_production: number
  }
}

export interface TransferMatrixRow {
  from_department_id: number
  from_name: string
  to_department_id: number
  to_name: string
  orders: number
  revenue: number
}

export interface MonthlyLocationTrendItem {
  month: string
  locations: Array<{
    department_id: number
    name: string
    own_local: number
    own_transferred_out: number
    transferred_in: number
    online_pickup: number
    expenses: number
    pnl_sales_point: number
    pnl_production: number
  }>
  company_wide_expenses: number
  total_revenue: number
  total_expenses: number
}

export interface LocationProfitabilityReport {
  period: {
    date_from: string
    date_to: string
  }
  locations: LocationFlowRow[]
  unassigned: {
    crm_orders: number
    crm_revenue: number
    online_orders: number
    online_revenue: number
    total_orders: number
    total_revenue: number
  }
  transfer_matrix: TransferMatrixRow[]
  company_wide_expenses: DepartmentExpensesBreakdown
  totals: {
    orders: number
    revenue: number
    paid: number
    expenses_departments: number
    expenses_company_wide: number
    expenses_total: number
    payroll_total: number
    tax_total: number
    cogs_total: number
    opex_total: number
    result: number
  }
  monthly_trend: MonthlyLocationTrendItem[]
}

function roundMoney(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100
}

function emptyFlow(): FlowMetrics {
  return { orders: 0, revenue: 0, paid: 0 }
}

function addFlow(target: FlowMetrics, revenue: number, paid: number): void {
  target.orders += 1
  target.revenue = roundMoney(target.revenue + revenue)
  target.paid = roundMoney(target.paid + paid)
}

function emptyExpenses(): DepartmentExpensesBreakdown {
  return {
    total: 0,
    opex: 0,
    payroll: 0,
    tax: 0,
    cogs: 0,
    by_category: [],
  }
}

function classifyExpenseRow(row: { notes?: string | null; category_name?: string | null; kind?: string | null }): 'payroll' | 'tax' | 'cogs' | 'opex' {
  const notes = String(row.notes ?? '').trim().toLowerCase()
  const catName = String(row.category_name ?? '').trim().toLowerCase()
  const kind = String(row.kind ?? '').trim().toLowerCase()

  if (notes === 'payroll-auto' || catName.includes('зарплат') || catName.includes('фот')) {
    return 'payroll'
  }
  if (notes.startsWith('tax-auto:') || catName.includes('налог')) {
    return 'tax'
  }
  if (kind === 'cogs') {
    return 'cogs'
  }
  return 'opex'
}

const EXPENSE_SYNC_TTL_MS = 30_000
const expenseSyncCache = new Map<string, { syncedAt: number; promise?: Promise<void> }>()

/**
 * Дедуплицирует и кэширует на 30 сек синхронизацию ФОТ, налога с оборота и повторяющихся расходов,
 * чтобы переключение вкладок и составные отчёты не гоняли тяжёлые sync-транзакции по 5 раз подряд.
 */
export async function ensureExpensesSynced(dateFrom: string, dateTo: string): Promise<void> {
  const key = `${dateFrom}..${dateTo}`
  const now = Date.now()
  // Если уже есть свежий sync, полностью покрывающий [dateFrom, dateTo], пропускаем
  for (const [cachedKey, entry] of expenseSyncCache.entries()) {
    if (now - entry.syncedAt > EXPENSE_SYNC_TTL_MS && !entry.promise) {
      expenseSyncCache.delete(cachedKey)
      continue
    }
    const [cFrom, cTo] = cachedKey.split('..')
    if (cFrom <= dateFrom && cTo >= dateTo) {
      if (entry.promise) {
        await entry.promise
      }
      return
    }
  }

  const run = (async () => {
    await syncPayrollExpenses(dateFrom, dateTo)
    await syncTurnoverTaxExpenses(dateFrom, dateTo)
    await syncRecurringExpenses()
  })()

  expenseSyncCache.set(key, { syncedAt: now, promise: run })
  try {
    await run
    expenseSyncCache.set(key, { syncedAt: Date.now() })
  } catch (err) {
    expenseSyncCache.delete(key)
    throw err
  }
}

export function resetExpenseSyncCacheForTests(): void {
  expenseSyncCache.clear()
}

export async function loadDetailedExpensesByDepartment(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
  options?: { skipSync?: boolean },
): Promise<{
  byDepartment: Map<number, DepartmentExpensesBreakdown>
  companyWide: DepartmentExpensesBreakdown
  byMonthAndDepartment: Map<string, Map<number | null, number>>
}> {
  const byDepartment = new Map<number, DepartmentExpensesBreakdown>()
  const companyWide = emptyExpenses()
  const byMonthAndDepartment = new Map<string, Map<number | null, number>>()

  try {
    if (!options?.skipSync) {
      await ensureExpensesSynced(dateFrom, dateTo)
    }

    const table = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expenses'")
    if (!table) return { byDepartment, companyWide, byMonthAndDepartment }

    const hasDeptCol = await hasColumn('expenses', 'department_id')
    const hasCatTable = Boolean(
      await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expense_categories'"),
    )
    const hasNotes = await hasColumn('expenses', 'notes')

    const rows = await db.all<Array<{
      department_id: number | null
      category_id: number | null
      category_name: string | null
      kind: string | null
      notes: string | null
      month: string
      amount: number
    }>>(
      `SELECT ${hasDeptCol ? 'e.department_id' : 'NULL'} AS department_id,
              e.category_id AS category_id,
              ${hasCatTable ? 'c.name' : 'NULL'} AS category_name,
              ${hasCatTable ? "COALESCE(c.kind, 'opex')" : "'opex'"} AS kind,
              ${hasNotes ? 'e.notes' : 'NULL'} AS notes,
              substr(COALESCE(e.expense_date, e.created_at), 1, 7) AS month,
              COALESCE(e.amount, 0) AS amount
         FROM expenses e
         ${hasCatTable ? 'LEFT JOIN expense_categories c ON c.id = e.category_id' : ''}
        WHERE substr(COALESCE(e.expense_date, e.created_at), 1, 10) >= ?
          AND substr(COALESCE(e.expense_date, e.created_at), 1, 10) <= ?`,
      [dateFrom, dateTo],
    )

    const catMaps = new Map<number | null, Map<string, ExpenseCategoryBreakdown>>()
    const getCatMap = (deptId: number | null) => {
      let m = catMaps.get(deptId)
      if (!m) {
        m = new Map()
        catMaps.set(deptId, m)
      }
      return m
    }

    for (const row of rows) {
      const deptId = row.department_id == null ? null : Number(row.department_id)
      const amt = Number(row.amount || 0)
      if (!Number.isFinite(amt) || amt === 0) continue

      let target: DepartmentExpensesBreakdown
      if (deptId == null) {
        target = companyWide
      } else {
        let existing = byDepartment.get(deptId)
        if (!existing) {
          existing = emptyExpenses()
          byDepartment.set(deptId, existing)
        }
        target = existing
      }

      const bucket = classifyExpenseRow(row)
      target.total = roundMoney(target.total + amt)
      target[bucket] = roundMoney(target[bucket] + amt)

      const catName = String(row.category_name || 'Без категории').trim() || 'Без категории'
      const catKey = `${row.category_id ?? 'null'}::${catName}`
      const cm = getCatMap(deptId)
      const prevCat = cm.get(catKey)
      if (prevCat) {
        prevCat.amount = roundMoney(prevCat.amount + amt)
      } else {
        cm.set(catKey, {
          category_id: row.category_id == null ? null : Number(row.category_id),
          category_name: catName,
          kind: String(row.kind || 'opex'),
          amount: roundMoney(amt),
        })
      }

      if (row.month) {
        let mMap = byMonthAndDepartment.get(row.month)
        if (!mMap) {
          mMap = new Map()
          byMonthAndDepartment.set(row.month, mMap)
        }
        mMap.set(deptId, roundMoney((mMap.get(deptId) || 0) + amt))
      }
    }

    for (const [deptId, cm] of catMaps.entries()) {
      const sorted = Array.from(cm.values()).sort((a, b) => b.amount - a.amount)
      if (deptId == null) {
        companyWide.by_category = sorted
      } else {
        const target = byDepartment.get(deptId)
        if (target) target.by_category = sorted
      }
    }
  } catch {
    // Graceful fallback if expenses table is absent in minimal test DB
  }

  return { byDepartment, companyWide, byMonthAndDepartment }
}

type RawOrderRow = {
  id: number
  order_date: string
  month: string
  source: string | null
  origin_department_id: number | null
  fulfillment_department_id: number | null
  revenue: number
  paid_amount: number
  payment_kind: 'cash' | 'online' | 'invoice'
}

export async function queryOrderFlows(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
): Promise<RawOrderRow[]> {
  const hasFulfillment = await hasFulfillmentDepartmentColumn()
  const hasOrigin = await hasOriginDepartmentColumn()
  const hasBonus = await hasColumn('orders', 'bonus_spent').catch(() => false)
  const hasCancelled = await hasColumn('orders', 'is_cancelled').catch(() => false)
  const hasInternal = await hasColumn('orders', 'is_internal').catch(() => false)
  const hasContactUser = await hasColumn('orders', 'contact_user_id').catch(() => false)
  const hasSource = await hasColumn('orders', 'source').catch(() => false)
  const hasPaymentChannel = await hasColumn('orders', 'payment_channel').catch(() => false)
  const hasPaymentMethod = await hasColumn('orders', 'paymentMethod').catch(() => false)
  const hasUsersDept = await hasColumn('users', 'department_id').catch(() => false)

  const createdExpr = 'COALESCE(o.createdAt, o.created_at)'
  const fulfillmentExpr = hasUsersDept
    ? effectiveLocationDepartmentExpr('o', { columnExists: hasFulfillment })
    : hasFulfillment
      ? 'o.fulfillment_department_id'
      : 'NULL'

  const userOriginSubquery = hasUsersDept
    ? hasContactUser
      ? '(SELECT u.department_id FROM users u WHERE u.id = COALESCE(o.contact_user_id, o.userId))'
      : '(SELECT u.department_id FROM users u WHERE u.id = o.userId)'
    : 'NULL'

  const sourceExpr = hasSource ? "LOWER(TRIM(COALESCE(o.source, 'crm')))" : "'crm'"
  const isOnlineSql = `${sourceExpr} IN ('website', 'telegram', 'mini_app')`

  const crmOriginExpr = hasOrigin
    ? `COALESCE(o.origin_department_id, ${userOriginSubquery}, ${fulfillmentExpr})`
    : `COALESCE(${userOriginSubquery}, ${fulfillmentExpr})`

  const originExpr = `CASE WHEN ${isOnlineSql} THEN NULL ELSE ${crmOriginExpr} END`

  const bonusExpr = hasBonus ? 'COALESCE(o.bonus_spent, 0)' : '0'
  const orderTotalExpr = `MAX(0, COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0) - ${bonusExpr})`

  const isCompletedSql = completedStatusSql('o.status')
  const isPaidPrepaySql = paidPrepaymentStatusSql('o')
  const paymentChannelExpr = hasPaymentChannel ? "LOWER(TRIM(COALESCE(o.payment_channel, '')))" : "''"
  const paymentMethodExpr = hasPaymentMethod ? "LOWER(TRIM(COALESCE(o.paymentMethod, '')))" : "''"

  const paidExpr = `CASE
    WHEN ${isCompletedSql} AND ${paymentChannelExpr} != 'not_cashed' THEN ${orderTotalExpr}
    WHEN ${isPaidPrepaySql} THEN MIN(${orderTotalExpr}, MAX(0, COALESCE(o.prepaymentAmount, 0)))
    ELSE 0
  END`

  const paymentKindExpr = `CASE
    WHEN ${paymentChannelExpr} = 'invoice' OR LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) = 'bank' THEN 'invoice'
    WHEN ${paymentMethodExpr} IN ('online', 'telegram') THEN 'online'
    ELSE 'cash'
  END`

  const extraFilters: string[] = [revenueOrdersCondition('o')]
  if (hasCancelled) extraFilters.push('COALESCE(o.is_cancelled, 0) = 0')
  if (hasInternal) extraFilters.push('COALESCE(o.is_internal, 0) = 0')

  const rows = await db.all<Array<{
    id: number
    order_date: string
    month: string
    source: string | null
    origin_department_id: number | null
    fulfillment_department_id: number | null
    revenue: number
    paid_amount: number
    payment_kind: 'cash' | 'online' | 'invoice'
  }>>(
    `WITH scoped_orders AS (
       SELECT o.id,
              substr(${createdExpr}, 1, 10) AS order_date,
              substr(${createdExpr}, 1, 7) AS month,
              ${sourceExpr} AS source,
              ${originExpr} AS origin_department_id,
              ${fulfillmentExpr} AS fulfillment_department_id,
              o.status,
              o.discount_percent,
              ${hasBonus ? 'o.bonus_spent' : '0 AS bonus_spent'},
              o.prepaymentAmount,
              o.prepaymentStatus,
              ${hasPaymentChannel ? 'o.payment_channel' : "'' AS payment_channel"},
              ${hasPaymentMethod ? 'o.paymentMethod' : "'' AS paymentMethod"}
         FROM orders o
        WHERE substr(${createdExpr}, 1, 10) >= ?
          AND substr(${createdExpr}, 1, 10) <= ?
          AND ${extraFilters.join(' AND ')}
     ),
     i_totals AS (
       SELECT orderId, SUM(price * quantity) AS totalAmount
         FROM items
        WHERE orderId IN (SELECT id FROM scoped_orders)
        GROUP BY orderId
     )
     SELECT o.id,
            o.order_date,
            o.month,
            o.source,
            o.origin_department_id,
            o.fulfillment_department_id,
            MAX(0, COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0) - COALESCE(o.bonus_spent, 0)) AS revenue,
            CASE
              WHEN ${isCompletedSql} AND LOWER(TRIM(COALESCE(o.payment_channel, ''))) != 'not_cashed'
                THEN MAX(0, COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0) - COALESCE(o.bonus_spent, 0))
              WHEN ${isPaidPrepaySql}
                THEN MIN(
                  MAX(0, COALESCE(i_totals.totalAmount, 0) * (1 - COALESCE(o.discount_percent, 0) / 100.0) - COALESCE(o.bonus_spent, 0)),
                  MAX(0, COALESCE(o.prepaymentAmount, 0))
                )
              ELSE 0
            END AS paid_amount,
            CASE
              WHEN LOWER(TRIM(COALESCE(o.payment_channel, ''))) = 'invoice' OR LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) = 'bank' THEN 'invoice'
              WHEN LOWER(TRIM(COALESCE(o.paymentMethod, ''))) IN ('online', 'telegram') THEN 'online'
              ELSE 'cash'
            END AS payment_kind
       FROM scoped_orders o
       LEFT JOIN i_totals ON i_totals.orderId = o.id`,
    [dateFrom, dateTo],
  )

  return rows.map((r) => ({
    id: Number(r.id),
    order_date: String(r.order_date || ''),
    month: String(r.month || ''),
    source: r.source ? String(r.source) : 'crm',
    origin_department_id: r.origin_department_id == null ? null : Number(r.origin_department_id),
    fulfillment_department_id: r.fulfillment_department_id == null ? null : Number(r.fulfillment_department_id),
    revenue: roundMoney(Number(r.revenue || 0)),
    paid_amount: roundMoney(Number(r.paid_amount || 0)),
    payment_kind: r.payment_kind,
  }))
}

function buildMonthList(endDateStr: string, monthsCount: number): string[] {
  const [yStr, mStr] = endDateStr.slice(0, 7).split('-')
  const endYear = Number(yStr) || new Date().getUTCFullYear()
  const endMonth = (Number(mStr) || new Date().getUTCMonth() + 1) - 1
  const months: string[] = []
  for (let i = monthsCount - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(endYear, endMonth - i, 1))
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
    months.push(ym)
  }
  return months
}

function monthStartDate(ym: string): string {
  return `${ym}-01`
}

function monthEndDate(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${ym}-${String(lastDay).padStart(2, '0')}`
}

export async function buildLocationProfitabilityReport(options: {
  dateFrom: string
  dateTo: string
  trendMonths?: number
}): Promise<LocationProfitabilityReport> {
  const db = await getDb()
  const { dateFrom, dateTo } = options
  const trendMonthsCount = Math.min(12, Math.max(1, options.trendMonths ?? 6))

  const hasDeptTable = Boolean(
    await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='departments'"),
  )
  const departments = hasDeptTable
    ? await db.all<Array<{ id: number; name: string; code: string | null }>>(
        `SELECT id, name, code FROM departments WHERE COALESCE(is_active, 1) = 1 ORDER BY sort_order ASC, name ASC`,
      )
    : []

  const deptMeta = new Map<number, { name: string; code: string | null }>()
  for (const d of departments) {
    deptMeta.set(Number(d.id), { name: d.name, code: d.code ?? null })
  }

  // 1. Синхронизируем расходы ТОЛЬКО за выбранный период (не за 6-12 мес. истории, чтобы не упираться в таймаут)
  const months = buildMonthList(dateTo, trendMonthsCount)
  const trendFrom = monthStartDate(months[0])
  const trendTo = monthEndDate(months[months.length - 1])
  const fullFrom = dateFrom < trendFrom ? dateFrom : trendFrom
  const fullTo = dateTo > trendTo ? dateTo : trendTo

  try {
    await ensureExpensesSynced(dateFrom, dateTo)
  } catch {
    // Не блокируем отчёт, если автосинк временно занят
  }

  const [allOrders, periodExpenses, trendExpenses] = await Promise.all([
    queryOrderFlows(db, fullFrom, fullTo),
    loadDetailedExpensesByDepartment(db, dateFrom, dateTo, { skipSync: true }),
    loadDetailedExpensesByDepartment(db, trendFrom, trendTo, { skipSync: true }),
  ])

  const periodOrders = allOrders.filter((o) => o.order_date >= dateFrom && o.order_date <= dateTo)
  const trendOrders = allOrders.filter((o) => o.order_date >= trendFrom && o.order_date <= trendTo)

  // Убедимся, что все встречающиеся department_id (даже неактивные) попали в список
  const ensureDept = (deptId: number | null) => {
    if (deptId == null) return
    if (!deptMeta.has(deptId)) {
      deptMeta.set(deptId, { name: `Точка #${deptId}`, code: null })
    }
  }
  for (const o of periodOrders) {
    ensureDept(o.origin_department_id)
    ensureDept(o.fulfillment_department_id)
  }
  for (const deptId of periodExpenses.byDepartment.keys()) {
    ensureDept(deptId)
  }

  const locationMap = new Map<number, LocationFlowRow>()
  for (const [deptId, meta] of deptMeta.entries()) {
    const exp = periodExpenses.byDepartment.get(deptId) ?? emptyExpenses()
    locationMap.set(deptId, {
      department_id: deptId,
      name: meta.name,
      code: meta.code,
      own_local: emptyFlow(),
      own_transferred_out: emptyFlow(),
      transferred_in: emptyFlow(),
      online_pickup: {
        ...emptyFlow(),
        by_source: {
          website: emptyFlow(),
          telegram: emptyFlow(),
          mini_app: emptyFlow(),
        },
      },
      origin_total: emptyFlow(),
      fulfillment_total: emptyFlow(),
      local_plus_online: emptyFlow(),
      payments: { cash: 0, online: 0, invoice: 0, debt: 0 },
      expenses: exp,
      pnl: { as_sales_point: 0, as_production: 0, split_50_50: 0 },
      avg_monthly: {
        months_count: 0,
        own_local_revenue: 0,
        own_transferred_out_revenue: 0,
        transferred_in_revenue: 0,
        online_pickup_revenue: 0,
        sales_point_revenue: 0,
        production_revenue: 0,
        expenses: 0,
        opex: 0,
        payroll: 0,
        tax: 0,
        cogs: 0,
        pnl_sales_point: 0,
        pnl_production: 0,
      },
    })
  }

  const transferMap = new Map<string, TransferMatrixRow>()
  const unassigned = {
    crm_orders: 0,
    crm_revenue: 0,
    online_orders: 0,
    online_revenue: 0,
    total_orders: 0,
    total_revenue: 0,
  }

  let totalOrders = 0
  let totalRevenue = 0
  let totalPaid = 0

  for (const o of periodOrders) {
    totalOrders += 1
    totalRevenue = roundMoney(totalRevenue + o.revenue)
    totalPaid = roundMoney(totalPaid + o.paid_amount)

    const isOnline = o.source === 'website' || o.source === 'telegram' || o.source === 'mini_app'
    const originId = o.origin_department_id
    const fulfillId = o.fulfillment_department_id
    const debt = roundMoney(Math.max(0, o.revenue - o.paid_amount))

    if (fulfillId != null) {
      const fLoc = locationMap.get(fulfillId)
      if (fLoc) {
        fLoc.payments[o.payment_kind] = roundMoney(fLoc.payments[o.payment_kind] + o.paid_amount)
        fLoc.payments.debt = roundMoney(fLoc.payments.debt + debt)
      }
    }

    if (isOnline) {
      if (fulfillId != null) {
        const fLoc = locationMap.get(fulfillId)
        if (fLoc) {
          addFlow(fLoc.online_pickup, o.revenue, o.paid_amount)
          if (o.source === 'website' || o.source === 'telegram' || o.source === 'mini_app') {
            addFlow(fLoc.online_pickup.by_source[o.source], o.revenue, o.paid_amount)
          }
        }
      } else {
        unassigned.online_orders += 1
        unassigned.online_revenue = roundMoney(unassigned.online_revenue + o.revenue)
        unassigned.total_orders += 1
        unassigned.total_revenue = roundMoney(unassigned.total_revenue + o.revenue)
      }
      continue
    }

    // CRM-заказ
    if (originId == null && fulfillId == null) {
      unassigned.crm_orders += 1
      unassigned.crm_revenue = roundMoney(unassigned.crm_revenue + o.revenue)
      unassigned.total_orders += 1
      unassigned.total_revenue = roundMoney(unassigned.total_revenue + o.revenue)
      continue
    }

    if (originId != null && (fulfillId == null || originId === fulfillId)) {
      const loc = locationMap.get(originId)
      if (loc) addFlow(loc.own_local, o.revenue, o.paid_amount)
    } else if (originId != null && fulfillId != null && originId !== fulfillId) {
      const originLoc = locationMap.get(originId)
      const fulfillLoc = locationMap.get(fulfillId)
      if (originLoc) addFlow(originLoc.own_transferred_out, o.revenue, o.paid_amount)
      if (fulfillLoc) addFlow(fulfillLoc.transferred_in, o.revenue, o.paid_amount)

      const key = `${originId}->${fulfillId}`
      const existing = transferMap.get(key)
      if (existing) {
        existing.orders += 1
        existing.revenue = roundMoney(existing.revenue + o.revenue)
      } else {
        transferMap.set(key, {
          from_department_id: originId,
          from_name: deptMeta.get(originId)?.name ?? `Точка #${originId}`,
          to_department_id: fulfillId,
          to_name: deptMeta.get(fulfillId)?.name ?? `Точка #${fulfillId}`,
          orders: 1,
          revenue: o.revenue,
        })
      }
    } else if (originId == null && fulfillId != null) {
      const fulfillLoc = locationMap.get(fulfillId)
      if (fulfillLoc) addFlow(fulfillLoc.own_local, o.revenue, o.paid_amount)
    }
  }

  for (const loc of locationMap.values()) {
    loc.origin_total = {
      orders: loc.own_local.orders + loc.own_transferred_out.orders,
      revenue: roundMoney(loc.own_local.revenue + loc.own_transferred_out.revenue),
      paid: roundMoney(loc.own_local.paid + loc.own_transferred_out.paid),
    }
    loc.fulfillment_total = {
      orders: loc.own_local.orders + loc.transferred_in.orders + loc.online_pickup.orders,
      revenue: roundMoney(loc.own_local.revenue + loc.transferred_in.revenue + loc.online_pickup.revenue),
      paid: roundMoney(loc.own_local.paid + loc.transferred_in.paid + loc.online_pickup.paid),
    }
    loc.local_plus_online = {
      orders: loc.own_local.orders + loc.own_transferred_out.orders + loc.online_pickup.orders,
      revenue: roundMoney(loc.own_local.revenue + loc.own_transferred_out.revenue + loc.online_pickup.revenue),
      paid: roundMoney(loc.own_local.paid + loc.own_transferred_out.paid + loc.online_pickup.paid),
    }
    const expTotal = loc.expenses.total
    loc.pnl = {
      as_sales_point: roundMoney(loc.local_plus_online.revenue - expTotal),
      as_production: roundMoney(loc.fulfillment_total.revenue - expTotal),
      split_50_50: roundMoney(
        loc.own_local.revenue
        + 0.5 * loc.own_transferred_out.revenue
        + 0.5 * loc.transferred_in.revenue
        + loc.online_pickup.revenue
        - expTotal,
      ),
    }
  }

  // 2. Помесячный тренд (последние N месяцев до dateTo — используем уже загруженные trendOrders и trendExpenses)

  type MonthBucket = {
    own_local: number
    own_transferred_out: number
    transferred_in: number
    online_pickup: number
  }
  const monthBuckets = new Map<string, Map<number, MonthBucket>>()
  const monthTotalRev = new Map<string, number>()
  for (const m of months) {
    monthBuckets.set(m, new Map())
    monthTotalRev.set(m, 0)
  }

  const getBucket = (m: string, deptId: number): MonthBucket | null => {
    const mMap = monthBuckets.get(m)
    if (!mMap) return null
    let b = mMap.get(deptId)
    if (!b) {
      b = { own_local: 0, own_transferred_out: 0, transferred_in: 0, online_pickup: 0 }
      mMap.set(deptId, b)
    }
    return b
  }

  for (const o of trendOrders) {
    if (!monthBuckets.has(o.month)) continue
    monthTotalRev.set(o.month, roundMoney((monthTotalRev.get(o.month) || 0) + o.revenue))
    const isOnline = o.source === 'website' || o.source === 'telegram' || o.source === 'mini_app'
    if (isOnline) {
      if (o.fulfillment_department_id != null) {
        const b = getBucket(o.month, o.fulfillment_department_id)
        if (b) b.online_pickup = roundMoney(b.online_pickup + o.revenue)
      }
      continue
    }
    const orig = o.origin_department_id
    const fulf = o.fulfillment_department_id
    if (orig != null && (fulf == null || orig === fulf)) {
      const b = getBucket(o.month, orig)
      if (b) b.own_local = roundMoney(b.own_local + o.revenue)
    } else if (orig != null && fulf != null && orig !== fulf) {
      const bOrig = getBucket(o.month, orig)
      const bFulf = getBucket(o.month, fulf)
      if (bOrig) bOrig.own_transferred_out = roundMoney(bOrig.own_transferred_out + o.revenue)
      if (bFulf) bFulf.transferred_in = roundMoney(bFulf.transferred_in + o.revenue)
    } else if (orig == null && fulf != null) {
      const b = getBucket(o.month, fulf)
      if (b) b.own_local = roundMoney(b.own_local + o.revenue)
    }
  }

  const orderedDeptIds = Array.from(locationMap.keys())
  const monthly_trend: MonthlyLocationTrendItem[] = months.map((m) => {
    const expMap = trendExpenses.byMonthAndDepartment.get(m) ?? new Map<number | null, number>()
    const companyWideExp = roundMoney(expMap.get(null) || 0)
    let deptExpSum = 0

    const locs = orderedDeptIds.map((deptId) => {
      const b = monthBuckets.get(m)?.get(deptId) ?? {
        own_local: 0,
        own_transferred_out: 0,
        transferred_in: 0,
        online_pickup: 0,
      }
      const exp = roundMoney(expMap.get(deptId) || 0)
      deptExpSum = roundMoney(deptExpSum + exp)
      const salesRev = roundMoney(b.own_local + b.own_transferred_out + b.online_pickup)
      const prodRev = roundMoney(b.own_local + b.transferred_in + b.online_pickup)
      return {
        department_id: deptId,
        name: deptMeta.get(deptId)?.name ?? `Точка #${deptId}`,
        own_local: b.own_local,
        own_transferred_out: b.own_transferred_out,
        transferred_in: b.transferred_in,
        online_pickup: b.online_pickup,
        expenses: exp,
        pnl_sales_point: roundMoney(salesRev - exp),
        pnl_production: roundMoney(prodRev - exp),
      }
    })

    return {
      month: m,
      locations: locs,
      company_wide_expenses: companyWideExp,
      total_revenue: monthTotalRev.get(m) || 0,
      total_expenses: roundMoney(deptExpSum + companyWideExp),
    }
  })

  // Среднемесячные показатели по активным месяцам тренда (где были заказы или расходы у точки)
  for (const loc of locationMap.values()) {
    const activeMonths = monthly_trend
      .map((mt) => mt.locations.find((l) => l.department_id === loc.department_id))
      .filter((l): l is NonNullable<typeof l> =>
        Boolean(l && (l.own_local > 0 || l.own_transferred_out > 0 || l.transferred_in > 0 || l.online_pickup > 0 || l.expenses > 0)),
      )
    const count = activeMonths.length
    if (count > 0) {
      const sum = activeMonths.reduce(
        (acc, m) => ({
          own_local: acc.own_local + m.own_local,
          own_transferred_out: acc.own_transferred_out + m.own_transferred_out,
          transferred_in: acc.transferred_in + m.transferred_in,
          online_pickup: acc.online_pickup + m.online_pickup,
          expenses: acc.expenses + m.expenses,
        }),
        { own_local: 0, own_transferred_out: 0, transferred_in: 0, online_pickup: 0, expenses: 0 },
      )
      const trendDeptExp = trendExpenses.byDepartment.get(loc.department_id) ?? emptyExpenses()
      const ownLocalAvg = roundMoney(sum.own_local / count)
      const ownOutAvg = roundMoney(sum.own_transferred_out / count)
      const transInAvg = roundMoney(sum.transferred_in / count)
      const onlineAvg = roundMoney(sum.online_pickup / count)
      const expAvg = roundMoney(sum.expenses / count)
      const salesRevAvg = roundMoney(ownLocalAvg + ownOutAvg + onlineAvg)
      const prodRevAvg = roundMoney(ownLocalAvg + transInAvg + onlineAvg)

      loc.avg_monthly = {
        months_count: count,
        own_local_revenue: ownLocalAvg,
        own_transferred_out_revenue: ownOutAvg,
        transferred_in_revenue: transInAvg,
        online_pickup_revenue: onlineAvg,
        sales_point_revenue: salesRevAvg,
        production_revenue: prodRevAvg,
        expenses: expAvg,
        opex: roundMoney(trendDeptExp.opex / count),
        payroll: roundMoney(trendDeptExp.payroll / count),
        tax: roundMoney(trendDeptExp.tax / count),
        cogs: roundMoney(trendDeptExp.cogs / count),
        pnl_sales_point: roundMoney(salesRevAvg - expAvg),
        pnl_production: roundMoney(prodRevAvg - expAvg),
      }
    }
  }

  const locations = Array.from(locationMap.values())
  const expensesDepartments = roundMoney(locations.reduce((s, l) => s + l.expenses.total, 0))
  const expensesCompanyWide = periodExpenses.companyWide.total
  const expensesTotal = roundMoney(expensesDepartments + expensesCompanyWide)
  const payrollTotal = roundMoney(
    locations.reduce((s, l) => s + l.expenses.payroll, 0) + periodExpenses.companyWide.payroll,
  )
  const taxTotal = roundMoney(
    locations.reduce((s, l) => s + l.expenses.tax, 0) + periodExpenses.companyWide.tax,
  )
  const cogsTotal = roundMoney(
    locations.reduce((s, l) => s + l.expenses.cogs, 0) + periodExpenses.companyWide.cogs,
  )
  const opexTotal = roundMoney(
    locations.reduce((s, l) => s + l.expenses.opex, 0) + periodExpenses.companyWide.opex,
  )

  return {
    period: { date_from: dateFrom, date_to: dateTo },
    locations,
    unassigned,
    transfer_matrix: Array.from(transferMap.values()).sort((a, b) => b.revenue - a.revenue),
    company_wide_expenses: periodExpenses.companyWide,
    totals: {
      orders: totalOrders,
      revenue: totalRevenue,
      paid: totalPaid,
      expenses_departments: expensesDepartments,
      expenses_company_wide: expensesCompanyWide,
      expenses_total: expensesTotal,
      payroll_total: payrollTotal,
      tax_total: taxTotal,
      cogs_total: cogsTotal,
      opex_total: opexTotal,
      result: roundMoney(totalRevenue - expensesTotal),
    },
    monthly_trend,
  }
}
