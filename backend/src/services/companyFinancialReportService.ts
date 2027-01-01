import { getDb } from '../config/database'
import { hasColumn } from '../utils/tableSchemaCache'
import {
  ensureExpensesSynced,
  loadDetailedExpensesByDepartment,
  queryOrderFlows,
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

async function loadWarehouseMaterialCost(
  db: Awaited<ReturnType<typeof getDb>>,
  fullFrom: string,
  fullTo: string,
  periodFrom: string,
  periodTo: string,
): Promise<{ periodTotal: number; byMonth: Map<string, number> }> {
  const byMonth = new Map<string, number>()
  let periodTotal = 0
  try {
    const exists = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_moves'")
    if (!exists) return { periodTotal: 0, byMonth }
    const rows = await db.all<Array<{ d: string; total_cost: number }>>(
      `SELECT substr(created_at, 1, 10) AS d,
              SUM(CASE WHEN delta < 0 THEN -delta * COALESCE(price, 0) ELSE 0 END) AS total_cost
         FROM material_moves
        WHERE substr(created_at, 1, 10) >= ?
          AND substr(created_at, 1, 10) <= ?
        GROUP BY d`,
      [fullFrom, fullTo],
    )
    for (const r of rows) {
      const cost = roundMoney(Number(r.total_cost || 0))
      if (!r.d || cost === 0) continue
      const m = r.d.slice(0, 7)
      byMonth.set(m, roundMoney((byMonth.get(m) || 0) + cost))
      if (r.d >= periodFrom && r.d <= periodTo) {
        periodTotal = roundMoney(periodTotal + cost)
      }
    }
  } catch {
    // Graceful fallback
  }
  return { periodTotal, byMonth }
}

async function loadMonthlyExpenseBuckets(
  db: Awaited<ReturnType<typeof getDb>>,
  dateFrom: string,
  dateTo: string,
): Promise<Map<string, { total: number; opex: number; payroll: number; tax: number; cogs: number }>> {
  const byMonth = new Map<string, { total: number; opex: number; payroll: number; tax: number; cogs: number }>()
  try {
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

  // Единый охватывающий диапазон для чтения; синхронизируем расходы ТОЛЬКО за выбранный период (не 12 мес. подряд!)
  const fullFrom = [dateFrom, prev.dateFrom, annualFrom].sort()[0]
  const fullTo = [dateTo, prev.dateTo, annualTo].sort().slice(-1)[0]

  try {
    await ensureExpensesSynced(dateFrom, dateTo)
  } catch {
    // Не блокируем отчёт, если автосинк временно занят
  }

  const hasDeptTable = Boolean(
    await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='departments'"),
  )

  const [
    allOrders,
    periodExp,
    prevExp,
    annualExpByMonth,
    materials,
    departments,
  ] = await Promise.all([
    queryOrderFlows(db, fullFrom, fullTo),
    loadDetailedExpensesByDepartment(db, dateFrom, dateTo, { skipSync: true }),
    loadDetailedExpensesByDepartment(db, prev.dateFrom, prev.dateTo, { skipSync: true }),
    loadMonthlyExpenseBuckets(db, annualFrom, annualTo),
    loadWarehouseMaterialCost(db, fullFrom, fullTo, dateFrom, dateTo),
    hasDeptTable
      ? db.all<Array<{ id: number; name: string }>>(
          `SELECT id, name FROM departments WHERE COALESCE(is_active, 1) = 1 ORDER BY sort_order ASC, name ASC`,
        )
      : Promise.resolve([]),
  ])

  // 1. В памяти за один проход раскладываем заказы на: текущий период, прошлый период, 12 месяцев и точки
  const cur = {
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
  }
  let prevRev = 0
  let prevPaid = 0

  const monthOrdersAgg = new Map<string, { orders: number; revenue: number; paid: number }>()
  const locSalesRev = new Map<number, number>()
  const locFulfRev = new Map<number, number>()

  for (const o of allOrders) {
    // 12-месячный агрегат
    if (o.order_date >= annualFrom && o.order_date <= annualTo) {
      let mAgg = monthOrdersAgg.get(o.month)
      if (!mAgg) {
        mAgg = { orders: 0, revenue: 0, paid: 0 }
        monthOrdersAgg.set(o.month, mAgg)
      }
      mAgg.orders += 1
      mAgg.revenue = roundMoney(mAgg.revenue + o.revenue)
      mAgg.paid = roundMoney(mAgg.paid + o.paid_amount)
    }

    // Предыдущий период
    if (o.order_date >= prev.dateFrom && o.order_date <= prev.dateTo) {
      prevRev = roundMoney(prevRev + o.revenue)
      prevPaid = roundMoney(prevPaid + o.paid_amount)
    }

    // Текущий период
    if (o.order_date >= dateFrom && o.order_date <= dateTo) {
      cur.orders += 1
      cur.revenue = roundMoney(cur.revenue + o.revenue)
      cur.paid = roundMoney(cur.paid + o.paid_amount)
      if (o.payment_kind === 'invoice') cur.invoice_paid = roundMoney(cur.invoice_paid + o.paid_amount)
      else if (o.payment_kind === 'online') cur.online_paid = roundMoney(cur.online_paid + o.paid_amount)
      else cur.cash_paid = roundMoney(cur.cash_paid + o.paid_amount)

      const isOnline = o.source === 'website' || o.source === 'telegram' || o.source === 'mini_app'
      if (o.source === 'website') cur.website_rev = roundMoney(cur.website_rev + o.revenue)
      else if (o.source === 'telegram') cur.telegram_rev = roundMoney(cur.telegram_rev + o.revenue)
      else if (o.source === 'mini_app') cur.mini_app_rev = roundMoney(cur.mini_app_rev + o.revenue)
      else cur.crm_rev = roundMoney(cur.crm_rev + o.revenue)

      // Вклад точек (sales_point = X1 + X2 + Z, fulfillment = X1 + Y + Z)
      if (o.fulfillment_department_id != null) {
        locFulfRev.set(
          o.fulfillment_department_id,
          roundMoney((locFulfRev.get(o.fulfillment_department_id) || 0) + o.revenue),
        )
      }
      if (isOnline) {
        if (o.fulfillment_department_id != null) {
          locSalesRev.set(
            o.fulfillment_department_id,
            roundMoney((locSalesRev.get(o.fulfillment_department_id) || 0) + o.revenue),
          )
        }
      } else {
        const salesDept = o.origin_department_id ?? o.fulfillment_department_id
        if (salesDept != null) {
          locSalesRev.set(salesDept, roundMoney((locSalesRev.get(salesDept) || 0) + o.revenue))
        }
      }
    }
  }

  // 2. Расходы периода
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

  // 3. Точка безубыточности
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

  // 4. Предыдущий период
  let prevExpTotal = prevExp.companyWide.total
  for (const dExp of prevExp.byDepartment.values()) {
    prevExpTotal = roundMoney(prevExpTotal + dExp.total)
  }
  const prevProfit = roundMoney(prevRev - prevExpTotal)

  // 5. Вклад точек
  const deptIds = new Set<number>(departments.map((d) => Number(d.id)))
  for (const id of locSalesRev.keys()) deptIds.add(id)
  for (const id of locFulfRev.keys()) deptIds.add(id)
  for (const id of periodExp.byDepartment.keys()) deptIds.add(id)
  const deptNameMap = new Map<number, string>(departments.map((d) => [Number(d.id), d.name]))

  const locations_summary = Array.from(deptIds).map((deptId) => {
    const revSales = locSalesRev.get(deptId) || 0
    const revFulf = locFulfRev.get(deptId) || 0
    const exp = periodExp.byDepartment.get(deptId)?.total || 0
    return {
      department_id: deptId,
      name: deptNameMap.get(deptId) || `Точка #${deptId}`,
      revenue_sales_point: revSales,
      revenue_fulfillment: revFulf,
      expenses: exp,
      result_sales_point: roundMoney(revSales - exp),
      result_fulfillment: roundMoney(revFulf - exp),
    }
  })

  // 6. 12-месячный отчёт
  let cumulativeProfit = 0
  const monthly_statement: CompanyMonthlyRow[] = monthList.map((m) => {
    const o = monthOrdersAgg.get(m)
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
      warehouse_materials: materials.byMonth.get(m) ?? 0,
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
      warehouse_materials_cost: materials.periodTotal,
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
    locations_summary,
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
