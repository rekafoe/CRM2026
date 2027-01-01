import { getDb } from '../config/database'
import { hasColumn } from '../utils/tableSchemaCache'
import { SQL_ITEMS_SUBTOTAL_BY_ORDER } from '../utils/orderAmountsSql'
import {
  paidPrepaymentStatusSql,
  revenueOrdersCondition,
} from '../utils/orderFulfillmentScope'
import { completedStatusSql } from '../utils/orderStatusCatalog'
import {
  buildLocationProfitabilityReport,
  loadDetailedExpensesByDepartment,
} from './locationProfitabilityService'

export interface CompanyMonthlyRow {
  month: string
  orders: number
  revenue: number
  paid: number
  debt: number
  expenses_total: number
  opex: number
  payroll: number
  tax: number
  cogs: number
  warehouse_materials: number
  net_profit: number
  cash_flow_net: number
  margin_pct: number | null
  cumulative_profit: number
}

export interface CompanyFinancialReport {
  period: {
    date_from: string
    date_to: string
    days: number
  }
  summary: {
    verdict: 'profit' | 'breakeven' | 'loss'
    orders_count: number
    revenue: number
    avg_check: number
    revenue_by_channel: {
      crm: number
      website: number
      telegram: number
      mini_app: number
    }
    cashflow: {
      paid_total: number
      cash: number
      online: number
      invoice: number
      debt: number
      collection_rate_pct: number | null
    }
    expenses: {
      total: number
      departments_total: number
      company_wide_total: number
      opex: number
      payroll: number
      tax: number
      cogs: number
      by_category: Array<{
        category_name: string
        kind: string
        amount: number
        share_pct: number
      }>
    }
    warehouse_materials_cost: number
    net_profit: number
    net_margin_pct: number | null
    cash_flow_net: number
    breakeven: {
      fixed_costs: number
      variable_costs: number
      variable_ratio_pct: number
      breakeven_revenue: number | null
      safety_margin_amount: number | null
      safety_margin_pct: number | null
    }
  }
  previous_period: {
    date_from: string
    date_to: string
    revenue: number
    paid_total: number
    expenses_total: number
    net_profit: number
    revenue_delta_pct: number | null
    expenses_delta_pct: number | null
    profit_delta_amount: number
  }
  locations_summary: Array<{
    department_id: number
    name: string
    revenue_sales_point: number
    revenue_fulfillment: number
    expenses: number
    result_sales_point: number
    result_fulfillment: number
  }>
  monthly_statement: CompanyMonthlyRow[]
  annual_totals: {
    months_count: number
    active_months_count: number
    profitable_months: number
    loss_months: number
    orders: number
    revenue: number
    paid: number
    expenses_total: number
    opex: number
    payroll: number
    tax: number
    cogs: number
    warehouse_materials: number
    net_profit: number
    cash_flow_net: number
    margin_pct: number | null
    avg_monthly_revenue: number
    avg_monthly_expenses: number
    avg_monthly_profit: number
  }
}

function roundMoney(v: number): number {
  return Math.round((Number(v) || 0) * 100) / 100
}

function computePreviousPeriod(dateFrom: string, dateTo: string): { dateFrom: string; dateTo: string; days: number } {
  const fromDt = new Date(`${dateFrom}T00:00:00.000Z`)
  const toDt = new Date(`${dateTo}T00:00:00.000Z`)
  const days = Math.max(1, Math.round((toDt.getTime() - fromDt.getTime()) / 86400000) + 1)

  // Если выбран ровно календарный месяц (1-е число -> последний день месяца), берём предыдущий календарный месяц
  const isFullCalendarMonth =
    fromDt.getUTCDate() === 1 &&
    new Date(Date.UTC(toDt.getUTCFullYear(), toDt.getUTCMonth() + 1, 0)).getUTCDate() === toDt.getUTCDate() &&
    fromDt.getUTCFullYear() === toDt.getUTCFullYear() &&
    fromDt.getUTCMonth() === toDt.getUTCMonth()

  if (isFullCalendarMonth) {
    const prevStart = new Date(Date.UTC(fromDt.getUTCFullYear(), fromDt.getUTCMonth() - 1, 1))
    const prevEnd = new Date(Date.UTC(fromDt.getUTCFullYear(), fromDt.getUTCMonth(), 0))
    return {
      dateFrom: prevStart.toISOString().slice(0, 10),
      dateTo: prevEnd.toISOString().slice(0, 10),
      days,
    }
  }

  const prevEnd = new Date(fromDt.getTime() - 86400000)
  const prevStart = new Date(prevEnd.getTime() - (days - 1) * 86400000)
  return {
    dateFrom: prevStart.toISOString().slice(0, 10),
    dateTo: prevEnd.toISOString().slice(0, 10),
    days,
  }
}

function buildMonthList(endDateStr: string, monthsCount: number): string[] {
  const [yStr, mStr] = endDateStr.slice(0, 7).split('-')
  const endYear = Number(yStr) || new Date().getUTCFullYear()
  const endMonth = (Number(mStr) || new Date().getUTCMonth() + 1) - 1
  const months: string[] = []
  for (let i = monthsCount - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(endYear, endMonth - i, 1))
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }
  return months
}

function monthEndDate(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${ym}-${String(lastDay).padStart(2, '0')}`
}

async function loadWarehouseMaterialCostByMonth(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
): Promise<{ total: number; byMonth: Map<string, number> }> {
  const byMonth = new Map<string, number>()
  let total = 0
  try {
    const exists = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_moves'")
    if (!exists) return { total: 0, byMonth }
    const rows = await db.all<Array<{ month: string; total_cost: number }>>(
      `SELECT substr(created_at, 1, 7) AS month,
              SUM(CASE WHEN delta < 0 THEN -delta * COALESCE(price, 0) ELSE 0 END) AS total_cost
         FROM material_moves
        WHERE substr(created_at, 1, 10) >= ?
          AND substr(created_at, 1, 10) <= ?
        GROUP BY month`,
      [dateFrom, dateTo],
    )
    for (const r of rows) {
      const cost = roundMoney(Number(r.total_cost || 0))
      if (r.month) byMonth.set(r.month, cost)
      total = roundMoney(total + cost)
    }
  } catch {
    // Graceful fallback
  }
  return { total, byMonth }
}

type OrderAggregateRow = {
  month: string
  orders: number
  revenue: number
  paid: number
  cash_paid: number
  online_paid: number
  invoice_paid: number
  crm_rev: number
  website_rev: number
  telegram_rev: number
  mini_app_rev: number
}

async function queryCompanyOrdersAggregated(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
): Promise<OrderAggregateRow[]> {
  const hasBonus = await hasColumn('orders', 'bonus_spent').catch(() => false)
  const hasCancelled = await hasColumn('orders', 'is_cancelled').catch(() => false)
  const hasInternal = await hasColumn('orders', 'is_internal').catch(() => false)
  const hasSource = await hasColumn('orders', 'source').catch(() => false)
  const hasPaymentChannel = await hasColumn('orders', 'payment_channel').catch(() => false)
  const hasPaymentMethod = await hasColumn('orders', 'paymentMethod').catch(() => false)

  const createdExpr = 'COALESCE(o.createdAt, o.created_at)'
  const sourceExpr = hasSource ? "LOWER(TRIM(COALESCE(o.source, 'crm')))" : "'crm'"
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

  const isInvoiceSql = `(${paymentChannelExpr} = 'invoice' OR LOWER(TRIM(COALESCE(o.prepaymentStatus, ''))) = 'bank')`
  const isOnlinePaySql = `(NOT ${isInvoiceSql} AND ${paymentMethodExpr} IN ('online', 'telegram'))`

  const filters: string[] = [revenueOrdersCondition('o')]
  if (hasCancelled) filters.push('COALESCE(o.is_cancelled, 0) = 0')
  if (hasInternal) filters.push('COALESCE(o.is_internal, 0) = 0')

  const rows = await db.all<OrderAggregateRow[]>(
    `SELECT substr(${createdExpr}, 1, 7) AS month,
            COUNT(*) AS orders,
            SUM(${orderTotalExpr}) AS revenue,
            SUM(${paidExpr}) AS paid,
            SUM(CASE WHEN NOT ${isInvoiceSql} AND NOT ${isOnlinePaySql} THEN ${paidExpr} ELSE 0 END) AS cash_paid,
            SUM(CASE WHEN ${isOnlinePaySql} THEN ${paidExpr} ELSE 0 END) AS online_paid,
            SUM(CASE WHEN ${isInvoiceSql} THEN ${paidExpr} ELSE 0 END) AS invoice_paid,
            SUM(CASE WHEN ${sourceExpr} NOT IN ('website', 'telegram', 'mini_app') THEN ${orderTotalExpr} ELSE 0 END) AS crm_rev,
            SUM(CASE WHEN ${sourceExpr} = 'website' THEN ${orderTotalExpr} ELSE 0 END) AS website_rev,
            SUM(CASE WHEN ${sourceExpr} = 'telegram' THEN ${orderTotalExpr} ELSE 0 END) AS telegram_rev,
            SUM(CASE WHEN ${sourceExpr} = 'mini_app' THEN ${orderTotalExpr} ELSE 0 END) AS mini_app_rev
       FROM orders o
       LEFT JOIN (${SQL_ITEMS_SUBTOTAL_BY_ORDER}) i_totals ON i_totals.orderId = o.id
      WHERE substr(${createdExpr}, 1, 10) >= ?
        AND substr(${createdExpr}, 1, 10) <= ?
        AND ${filters.join(' AND ')}
      GROUP BY month
      ORDER BY month ASC`,
    [dateFrom, dateTo],
  )

  return rows.map((r) => ({
    month: String(r.month || ''),
    orders: Number(r.orders || 0),
    revenue: roundMoney(r.revenue),
    paid: roundMoney(r.paid),
    cash_paid: roundMoney(r.cash_paid),
    online_paid: roundMoney(r.online_paid),
    invoice_paid: roundMoney(r.invoice_paid),
    crm_rev: roundMoney(r.crm_rev),
    website_rev: roundMoney(r.website_rev),
    telegram_rev: roundMoney(r.telegram_rev),
    mini_app_rev: roundMoney(r.mini_app_rev),
  }))
}

async function loadMonthlyExpenseBuckets(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
): Promise<Map<string, { total: number; opex: number; payroll: number; tax: number; cogs: number }>> {
  const byMonth = new Map<string, { total: number; opex: number; payroll: number; tax: number; cogs: number }>()
  try {
    // Синхронизацию уже вызвали в loadDetailedExpensesByDepartment, просто агрегируем по месяцам и типам
    const table = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expenses'")
    if (!table) return byMonth
    const hasCatTable = Boolean(
      await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expense_categories'"),
    )
    const hasNotes = await hasColumn('expenses', 'notes')
    const rows = await db.all<Array<{
      month: string
      notes: string | null
      category_name: string | null
      kind: string | null
      amount: number
    }>>(
      `SELECT substr(COALESCE(e.expense_date, e.created_at), 1, 7) AS month,
              ${hasNotes ? 'e.notes' : 'NULL'} AS notes,
              ${hasCatTable ? 'c.name' : 'NULL'} AS category_name,
              ${hasCatTable ? "COALESCE(c.kind, 'opex')" : "'opex'"} AS kind,
              COALESCE(e.amount, 0) AS amount
         FROM expenses e
         ${hasCatTable ? 'LEFT JOIN expense_categories c ON c.id = e.category_id' : ''}
        WHERE substr(COALESCE(e.expense_date, e.created_at), 1, 10) >= ?
          AND substr(COALESCE(e.expense_date, e.created_at), 1, 10) <= ?`,
      [dateFrom, dateTo],
    )
    for (const r of rows) {
      if (!r.month) continue
      const amt = Number(r.amount || 0)
      if (!Number.isFinite(amt) || amt === 0) continue
      let b = byMonth.get(r.month)
      if (!b) {
        b = { total: 0, opex: 0, payroll: 0, tax: 0, cogs: 0 }
        byMonth.set(r.month, b)
      }
      b.total = roundMoney(b.total + amt)
      const notes = String(r.notes ?? '').trim().toLowerCase()
      const cat = String(r.category_name ?? '').trim().toLowerCase()
      const kind = String(r.kind ?? '').trim().toLowerCase()
      if (notes === 'payroll-auto' || cat.includes('зарплат') || cat.includes('фот')) {
        b.payroll = roundMoney(b.payroll + amt)
      } else if (notes.startsWith('tax-auto:') || cat.includes('налог')) {
        b.tax = roundMoney(b.tax + amt)
      } else if (kind === 'cogs') {
        b.cogs = roundMoney(b.cogs + amt)
      } else {
        b.opex = roundMoney(b.opex + amt)
      }
    }
  } catch {
    // ignore
  }
  return byMonth
}

export async function buildCompanyFinancialReport(options: {
  dateFrom: string
  dateTo: string
  months?: number
}): Promise<CompanyFinancialReport> {
  const db = await getDb()
  const { dateFrom, dateTo } = options
  const monthsCount = Math.min(24, Math.max(3, options.months ?? 12))
  const prev = computePreviousPeriod(dateFrom, dateTo)

  const monthList = buildMonthList(dateTo, monthsCount)
  const annualFrom = `${monthList[0]}-01`
  const annualTo = monthEndDate(monthList[monthList.length - 1])

  const [
    periodOrders,
    prevOrders,
    periodExp,
    prevExp,
    periodMaterials,
    locReport,
    annualOrders,
    annualMaterials,
  ] = await Promise.all([
    queryCompanyOrdersAggregated(db, dateFrom, dateTo),
    queryCompanyOrdersAggregated(db, prev.dateFrom, prev.dateTo),
    loadDetailedExpensesByDepartment(db, dateFrom, dateTo),
    loadDetailedExpensesByDepartment(db, prev.dateFrom, prev.dateTo),
    loadWarehouseMaterialCostByMonth(db, dateFrom, dateTo),
    buildLocationProfitabilityReport({ dateFrom, dateTo, trendMonths: 1 }),
    queryCompanyOrdersAggregated(db, annualFrom, annualTo),
    loadWarehouseMaterialCostByMonth(db, annualFrom, annualTo),
  ])

  // Убедимся, что расходы за весь 12-месячный диапазон синхронизированы, затем разложим по месяцам
  await loadDetailedExpensesByDepartment(db, annualFrom, annualTo)
  const annualExpByMonth = await loadMonthlyExpenseBuckets(db, annualFrom, annualTo)

  // Агрегация текущего периода
  const cur = periodOrders.reduce(
    (acc, r) => ({
      orders: acc.orders + r.orders,
      revenue: roundMoney(acc.revenue + r.revenue),
      paid: roundMoney(acc.paid + r.paid),
      cash_paid: roundMoney(acc.cash_paid + r.cash_paid),
      online_paid: roundMoney(acc.online_paid + r.online_paid),
      invoice_paid: roundMoney(acc.invoice_paid + r.invoice_paid),
      crm_rev: roundMoney(acc.crm_rev + r.crm_rev),
      website_rev: roundMoney(acc.website_rev + r.website_rev),
      telegram_rev: roundMoney(acc.telegram_rev + r.telegram_rev),
      mini_app_rev: roundMoney(acc.mini_app_rev + r.mini_app_rev),
    }),
    {
      orders: 0,
      revenue: 0,
      paid: 0,
      cash_paid: 0,
      online_paid: 0,
      invoice_paid: 0,
      crm_rev: 0,
      website_rev: 0,
      telegram_rev: 0,
      mini_app_rev: 0,
    },
  )

  // Объединяем все расходы периода (точки + общефирменные) и их категории
  let deptExpTotal = 0
  let opexTotal = periodExp.companyWide.opex
  let payrollTotal = periodExp.companyWide.payroll
  let taxTotal = periodExp.companyWide.tax
  let cogsTotal = periodExp.companyWide.cogs
  const catAgg = new Map<string, { category_name: string; kind: string; amount: number }>()

  const mergeCats = (cats: Array<{ category_name: string; kind: string; amount: number }>) => {
    for (const c of cats) {
      const key = `${c.category_name}::${c.kind}`
      const ex = catAgg.get(key)
      if (ex) ex.amount = roundMoney(ex.amount + c.amount)
      else catAgg.set(key, { category_name: c.category_name, kind: c.kind, amount: c.amount })
    }
  }
  mergeCats(periodExp.companyWide.by_category)
  for (const dExp of periodExp.byDepartment.values()) {
    deptExpTotal = roundMoney(deptExpTotal + dExp.total)
    opexTotal = roundMoney(opexTotal + dExp.opex)
    payrollTotal = roundMoney(payrollTotal + dExp.payroll)
    taxTotal = roundMoney(taxTotal + dExp.tax)
    cogsTotal = roundMoney(cogsTotal + dExp.cogs)
    mergeCats(dExp.by_category)
  }

  const companyWideTotal = periodExp.companyWide.total
  const expensesTotal = roundMoney(deptExpTotal + companyWideTotal)
  const byCategory = Array.from(catAgg.values())
    .sort((a, b) => b.amount - a.amount)
    .map((c) => ({
      ...c,
      share_pct: expensesTotal > 0 ? roundMoney((c.amount / expensesTotal) * 100) : 0,
    }))

  const netProfit = roundMoney(cur.revenue - expensesTotal)
  const netMarginPct = cur.revenue > 0 ? roundMoney((netProfit / cur.revenue) * 100) : null
  const cashFlowNet = roundMoney(cur.paid - expensesTotal)
  const debt = roundMoney(Math.max(0, cur.revenue - cur.paid))

  let verdict: 'profit' | 'breakeven' | 'loss' = 'breakeven'
  if (netProfit > 100 && (netMarginPct == null || netMarginPct >= 2)) {
    verdict = 'profit'
  } else if (netProfit < -100 || (netMarginPct != null && netMarginPct <= -2)) {
    verdict = 'loss'
  }

  // Точка безубыточности
  const fixedCosts = roundMoney(opexTotal + payrollTotal)
  const variableCosts = roundMoney(cogsTotal + taxTotal)
  const variableRatio = cur.revenue > 0 ? Math.min(0.99, Math.max(0, variableCosts / cur.revenue)) : 0
  const breakevenRevenue = fixedCosts > 0 && variableRatio < 0.99
    ? roundMoney(fixedCosts / (1 - variableRatio))
    : fixedCosts === 0
      ? 0
      : null
  const safetyMarginAmount = breakevenRevenue != null ? roundMoney(cur.revenue - breakevenRevenue) : null
  const safetyMarginPct =
    breakevenRevenue != null && cur.revenue > 0
      ? roundMoney(((cur.revenue - breakevenRevenue) / cur.revenue) * 100)
      : null

  // Предыдущий период
  const prevRev = roundMoney(prevOrders.reduce((s, r) => s + r.revenue, 0))
  const prevPaid = roundMoney(prevOrders.reduce((s, r) => s + r.paid, 0))
  let prevExpTotal = prevExp.companyWide.total
  for (const dExp of prevExp.byDepartment.values()) {
    prevExpTotal = roundMoney(prevExpTotal + dExp.total)
  }
  const prevProfit = roundMoney(prevRev - prevExpTotal)

  // 12-месячный отчёт
  const annualOrdersByMonth = new Map<string, OrderAggregateRow>()
  for (const r of annualOrders) annualOrdersByMonth.set(r.month, r)

  let cumulativeProfit = 0
  const monthly_statement: CompanyMonthlyRow[] = monthList.map((m) => {
    const o = annualOrdersByMonth.get(m)
    const e = annualExpByMonth.get(m) ?? { total: 0, opex: 0, payroll: 0, tax: 0, cogs: 0 }
    const rev = o?.revenue ?? 0
    const paid = o?.paid ?? 0
    const mDebt = roundMoney(Math.max(0, rev - paid))
    const mProfit = roundMoney(rev - e.total)
    const mCashNet = roundMoney(paid - e.total)
    cumulativeProfit = roundMoney(cumulativeProfit + mProfit)
    return {
      month: m,
      orders: o?.orders ?? 0,
      revenue: rev,
      paid,
      debt: mDebt,
      expenses_total: e.total,
      opex: e.opex,
      payroll: e.payroll,
      tax: e.tax,
      cogs: e.cogs,
      warehouse_materials: annualMaterials.byMonth.get(m) ?? 0,
      net_profit: mProfit,
      cash_flow_net: mCashNet,
      margin_pct: rev > 0 ? roundMoney((mProfit / rev) * 100) : null,
      cumulative_profit: cumulativeProfit,
    }
  })

  const activeMonths = monthly_statement.filter((m) => m.orders > 0 || m.revenue > 0 || m.expenses_total > 0)
  const annualSum = monthly_statement.reduce(
    (acc, m) => ({
      orders: acc.orders + m.orders,
      revenue: roundMoney(acc.revenue + m.revenue),
      paid: roundMoney(acc.paid + m.paid),
      expenses_total: roundMoney(acc.expenses_total + m.expenses_total),
      opex: roundMoney(acc.opex + m.opex),
      payroll: roundMoney(acc.payroll + m.payroll),
      tax: roundMoney(acc.tax + m.tax),
      cogs: roundMoney(acc.cogs + m.cogs),
      warehouse_materials: roundMoney(acc.warehouse_materials + m.warehouse_materials),
      profitable_months: acc.profitable_months + (m.net_profit > 0 ? 1 : 0),
      loss_months: acc.loss_months + (m.net_profit < 0 ? 1 : 0),
    }),
    {
      orders: 0,
      revenue: 0,
      paid: 0,
      expenses_total: 0,
      opex: 0,
      payroll: 0,
      tax: 0,
      cogs: 0,
      warehouse_materials: 0,
      profitable_months: 0,
      loss_months: 0,
    },
  )
  const annualNetProfit = roundMoney(annualSum.revenue - annualSum.expenses_total)
  const annualCashFlow = roundMoney(annualSum.paid - annualSum.expenses_total)
  const denom = Math.max(1, activeMonths.length)

  return {
    period: {
      date_from: dateFrom,
      date_to: dateTo,
      days: prev.days,
    },
    summary: {
      verdict,
      orders_count: cur.orders,
      revenue: cur.revenue,
      avg_check: cur.orders > 0 ? roundMoney(cur.revenue / cur.orders) : 0,
      revenue_by_channel: {
        crm: cur.crm_rev,
        website: cur.website_rev,
        telegram: cur.telegram_rev,
        mini_app: cur.mini_app_rev,
      },
      cashflow: {
        paid_total: cur.paid,
        cash: cur.cash_paid,
        online: cur.online_paid,
        invoice: cur.invoice_paid,
        debt,
        collection_rate_pct: cur.revenue > 0 ? roundMoney((cur.paid / cur.revenue) * 100) : null,
      },
      expenses: {
        total: expensesTotal,
        departments_total: deptExpTotal,
        company_wide_total: companyWideTotal,
        opex: opexTotal,
        payroll: payrollTotal,
        tax: taxTotal,
        cogs: cogsTotal,
        by_category: byCategory,
      },
      warehouse_materials_cost: periodMaterials.total,
      net_profit: netProfit,
      net_margin_pct: netMarginPct,
      cash_flow_net: cashFlowNet,
      breakeven: {
        fixed_costs: fixedCosts,
        variable_costs: variableCosts,
        variable_ratio_pct: roundMoney(variableRatio * 100),
        breakeven_revenue: breakevenRevenue,
        safety_margin_amount: safetyMarginAmount,
        safety_margin_pct: safetyMarginPct,
      },
    },
    previous_period: {
      date_from: prev.dateFrom,
      date_to: prev.dateTo,
      revenue: prevRev,
      paid_total: prevPaid,
      expenses_total: prevExpTotal,
      net_profit: prevProfit,
      revenue_delta_pct: prevRev > 0 ? roundMoney(((cur.revenue - prevRev) / prevRev) * 100) : null,
      expenses_delta_pct: prevExpTotal > 0 ? roundMoney(((expensesTotal - prevExpTotal) / prevExpTotal) * 100) : null,
      profit_delta_amount: roundMoney(netProfit - prevProfit),
    },
    locations_summary: locReport.locations.map((l) => ({
      department_id: l.department_id,
      name: l.name,
      revenue_sales_point: l.local_plus_online.revenue,
      revenue_fulfillment: l.fulfillment_total.revenue,
      expenses: l.expenses.total,
      result_sales_point: l.pnl.as_sales_point,
      result_fulfillment: l.pnl.as_production,
    })),
    monthly_statement,
    annual_totals: {
      months_count: monthly_statement.length,
      active_months_count: activeMonths.length,
      profitable_months: annualSum.profitable_months,
      loss_months: annualSum.loss_months,
      orders: annualSum.orders,
      revenue: annualSum.revenue,
      paid: annualSum.paid,
      expenses_total: annualSum.expenses_total,
      opex: annualSum.opex,
      payroll: annualSum.payroll,
      tax: annualSum.tax,
      cogs: annualSum.cogs,
      warehouse_materials: annualSum.warehouse_materials,
      net_profit: annualNetProfit,
      cash_flow_net: annualCashFlow,
      margin_pct: annualSum.revenue > 0 ? roundMoney((annualNetProfit / annualSum.revenue) * 100) : null,
      avg_monthly_revenue: activeMonths.length > 0 ? roundMoney(annualSum.revenue / denom) : 0,
      avg_monthly_expenses: activeMonths.length > 0 ? roundMoney(annualSum.expenses_total / denom) : 0,
      avg_monthly_profit: activeMonths.length > 0 ? roundMoney(annualNetProfit / denom) : 0,
    },
  }
}
