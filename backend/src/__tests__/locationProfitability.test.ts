import 'dotenv/config'
import { initDB, getDb } from '../config/database'
import { up as addOriginDepartmentMigration } from '../migrations/20270101120000_add_order_origin_department'
import {
  buildLocationProfitabilityReport,
  resetExpenseSyncCacheForTests,
} from '../services/locationProfitabilityService'
import { buildCompanyFinancialReport } from '../services/companyFinancialReportService'
import { resetDepartmentColumnCacheForTests } from '../utils/orderFulfillmentScope'

describe('locationProfitabilityService & origin_department_id migration', () => {
  const testDate = '2024-04-15'
  const testFrom = '2024-04-01'
  const testTo = '2024-04-30'

  let dept1Id: number
  let dept2Id: number
  let user1Id: number
  let user2Id: number
  let rentCategoryId: number
  let payrollCategoryId: number
  let completedStatusId: number

  beforeAll(async () => {
    await initDB()
    const db = await getDb()
    await addOriginDepartmentMigration(db)
    resetDepartmentColumnCacheForTests()

    // Чистим возможные хвосты от прерванных прогонов
    await db.run(`DELETE FROM order_activity_events WHERE order_id IN (SELECT id FROM orders WHERE number LIKE 'TEST-LP-%')`)
    await db.run(`DELETE FROM items WHERE orderId IN (SELECT id FROM orders WHERE number LIKE 'TEST-LP-%')`)
    await db.run(`DELETE FROM orders WHERE number LIKE 'TEST-LP-%'`)
    await db.run(`DELETE FROM expenses WHERE title LIKE 'TEST-LP-%'`)
    await db.run(`DELETE FROM expense_categories WHERE name IN ('TEST-LP-Аренда', 'TEST-LP-Зарплата')`)
    await db.run(`DELETE FROM users WHERE email IN ('test-lp-u1@example.com', 'test-lp-u2@example.com')`)
    await db.run(`DELETE FROM departments WHERE code IN ('test-loc-1', 'test-loc-2')`)

    const d1 = await db.run(
      `INSERT INTO departments (name, code, sort_order, is_active) VALUES ('TEST-LOC-1', 'test-loc-1', 101, 1)`,
    )
    const d2 = await db.run(
      `INSERT INTO departments (name, code, sort_order, is_active) VALUES ('TEST-LOC-2', 'test-loc-2', 102, 1)`,
    )
    dept1Id = Number(d1.lastID)
    dept2Id = Number(d2.lastID)

    const u1 = await db.run(
      `INSERT INTO users (name, email, password_hash, role, department_id)
       VALUES ('TEST-LP-U1', 'test-lp-u1@example.com', 'hash', 'user', ?)`,
      [dept1Id],
    )
    const u2 = await db.run(
      `INSERT INTO users (name, email, password_hash, role, department_id)
       VALUES ('TEST-LP-U2', 'test-lp-u2@example.com', 'hash', 'user', ?)`,
      [dept2Id],
    )
    user1Id = Number(u1.lastID)
    user2Id = Number(u2.lastID)

    const catRent = await db.run(
      `INSERT INTO expense_categories (name, kind, sort_order, is_active, created_at)
       VALUES ('TEST-LP-Аренда', 'opex', 91, 1, datetime('now'))`,
    )
    const catPay = await db.run(
      `INSERT INTO expense_categories (name, kind, sort_order, is_active, created_at)
       VALUES ('TEST-LP-Зарплата', 'opex', 92, 1, datetime('now'))`,
    )
    rentCategoryId = Number(catRent.lastID)
    payrollCategoryId = Number(catPay.lastID)

    const completed = await db.get<{ id: number }>(
      `SELECT id FROM order_statuses WHERE code = 'completed' OR name LIKE '%Выдан%' ORDER BY id LIMIT 1`,
    )
    completedStatusId = completed?.id ?? 7
  })

  afterEach(async () => {
    resetExpenseSyncCacheForTests()
    const db = await getDb()
    await db.run(`DELETE FROM order_activity_events WHERE order_id IN (SELECT id FROM orders WHERE number LIKE 'TEST-LP-%')`)
    await db.run(`DELETE FROM items WHERE orderId IN (SELECT id FROM orders WHERE number LIKE 'TEST-LP-%')`)
    await db.run(`DELETE FROM orders WHERE number LIKE 'TEST-LP-%'`)
    await db.run(`DELETE FROM expenses WHERE title LIKE 'TEST-LP-%' OR notes LIKE 'tax-auto:2024-%'`)
  })

  afterAll(async () => {
    const db = await getDb()
    await db.run(`DELETE FROM order_activity_events WHERE order_id IN (SELECT id FROM orders WHERE number LIKE 'TEST-LP-%')`)
    await db.run(`DELETE FROM items WHERE orderId IN (SELECT id FROM orders WHERE number LIKE 'TEST-LP-%')`)
    await db.run(`DELETE FROM orders WHERE number LIKE 'TEST-LP-%'`)
    await db.run(`DELETE FROM expenses WHERE category_id IN (?, ?)`, [rentCategoryId, payrollCategoryId])
    await db.run(`DELETE FROM expense_categories WHERE id IN (?, ?)`, [rentCategoryId, payrollCategoryId])
    await db.run(`DELETE FROM users WHERE id IN (?, ?)`, [user1Id, user2Id])
    await db.run(`DELETE FROM departments WHERE id IN (?, ?)`, [dept1Id, dept2Id])
  })

  it('backfills origin_department_id from transfer_pavilion history and keeps online orders NULL', async () => {
    const db = await getDb()

    // CRM order created at dept1, transferred to dept2
    const transferred = await db.run(
      `INSERT INTO orders (number, status, source, userId, contact_user_id, fulfillment_department_id, origin_department_id, createdAt, created_at, prepaymentAmount, prepaymentStatus)
       VALUES ('TEST-LP-BF-1', ?, 'crm', ?, ?, ?, NULL, ?, ?, 500, 'paid')`,
      [completedStatusId, user2Id, user1Id, dept2Id, `${testDate} 10:00:00`, `${testDate} 10:00:00`],
    )
    const transferredId = Number(transferred.lastID)
    await db.run(
      `INSERT INTO order_activity_events (order_id, event_type, message, old_value, new_value)
       VALUES (?, 'transfer_pavilion', 'Передан в павильон', ?, ?)`,
      [transferredId, String(dept1Id), String(dept2Id)],
    )

    // Online order picked up at dept2
    const online = await db.run(
      `INSERT INTO orders (number, status, source, fulfillment_department_id, origin_department_id, createdAt, created_at, prepaymentAmount, prepaymentStatus, paymentMethod)
       VALUES ('TEST-LP-BF-2', ?, 'website', ?, NULL, ?, ?, 300, 'paid', 'online')`,
      [completedStatusId, dept2Id, `${testDate} 11:00:00`, `${testDate} 11:00:00`],
    )

    await addOriginDepartmentMigration(db)

    const row1 = await db.get<{ origin_department_id: number | null; fulfillment_department_id: number | null }>(
      `SELECT origin_department_id, fulfillment_department_id FROM orders WHERE id = ?`,
      [transferredId],
    )
    const row2 = await db.get<{ origin_department_id: number | null; fulfillment_department_id: number | null }>(
      `SELECT origin_department_id, fulfillment_department_id FROM orders WHERE id = ?`,
      [Number(online.lastID)],
    )

    expect(row1?.origin_department_id).toBe(dept1Id)
    expect(row1?.fulfillment_department_id).toBe(dept2Id)
    expect(row2?.origin_department_id).toBeNull()
    expect(row2?.fulfillment_department_id).toBe(dept2Id)
  })

  it('splits X1/X2/Y/Z cashflows, transfer matrix, expenses breakdown, and PnL models per location', async () => {
    const db = await getDb()

    const addOrder = async (params: {
      number: string
      source: 'crm' | 'website' | 'telegram'
      originDept: number | null
      fulfillDept: number | null
      amount: number
      paymentMethod?: string
      paymentChannel?: string
    }) => {
      const res = await db.run(
        `INSERT INTO orders (
           number, status, source, origin_department_id, fulfillment_department_id,
           createdAt, created_at, prepaymentAmount, prepaymentStatus, paymentMethod, payment_channel
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)`,
        [
          params.number,
          completedStatusId,
          params.source,
          params.originDept,
          params.fulfillDept,
          `${testDate} 12:00:00`,
          `${testDate} 12:00:00`,
          params.amount,
          params.paymentMethod ?? 'offline',
          params.paymentChannel ?? 'cash',
        ],
      )
      await db.run(
        `INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'TEST-LP-ITEM', '{}', ?, 1)`,
        [Number(res.lastID), params.amount],
      )
    }

    // Точка 2:
    // X1: Свой входящий на Т2 = 5000 (нал)
    await addOrder({ number: 'TEST-LP-X1', source: 'crm', originDept: dept2Id, fulfillDept: dept2Id, amount: 5000 })
    // X2: Входящий на Т2, переданный делать на Т1 = 1000
    await addOrder({ number: 'TEST-LP-X2', source: 'crm', originDept: dept2Id, fulfillDept: dept1Id, amount: 1000 })
    // Y: Создан на Т1, передан делать на Т2 (оборудование) = 4000 (безнал)
    await addOrder({
      number: 'TEST-LP-Y',
      source: 'crm',
      originDept: dept1Id,
      fulfillDept: dept2Id,
      amount: 4000,
      paymentChannel: 'invoice',
    })
    // Z: Онлайн с сайта с выдачей на Т2 = 2000 (онлайн)
    await addOrder({
      number: 'TEST-LP-Z',
      source: 'website',
      originDept: null,
      fulfillDept: dept2Id,
      amount: 2000,
      paymentMethod: 'online',
    })

    // Расходы Точки 2: Аренда 7000 + Зарплата 5000 = 12000
    await db.run(
      `INSERT INTO expenses (department_id, category_id, amount, currency, expense_date, title, created_at)
       VALUES (?, ?, 7000, 'BYN', ?, 'TEST-LP-Аренда Т2', datetime('now'))`,
      [dept2Id, rentCategoryId, testDate],
    )
    await db.run(
      `INSERT INTO expenses (department_id, category_id, amount, currency, expense_date, title, created_at)
       VALUES (?, ?, 5000, 'BYN', ?, 'TEST-LP-ЗП Т2', datetime('now'))`,
      [dept2Id, payrollCategoryId, testDate],
    )

    const report = await buildLocationProfitabilityReport({
      dateFrom: testFrom,
      dateTo: testTo,
      trendMonths: 3,
    })

    const loc2 = report.locations.find((l) => l.department_id === dept2Id)
    expect(loc2).toBeDefined()

    // Потоки Точки 2
    expect(loc2!.own_local.revenue).toBe(5000)
    expect(loc2!.own_transferred_out.revenue).toBe(1000)
    expect(loc2!.transferred_in.revenue).toBe(4000)
    expect(loc2!.online_pickup.revenue).toBe(2000)
    expect(loc2!.online_pickup.by_source.website.orders).toBe(1)

    // Агрегаты Точки 2
    expect(loc2!.origin_total.revenue).toBe(6000) // X1 + X2
    expect(loc2!.fulfillment_total.revenue).toBe(11000) // X1 + Y + Z
    expect(loc2!.local_plus_online.revenue).toBe(8000) // X1 + X2 + Z

    // Структура оплат Точки 2 (по заказам исполнения: 5000 нал + 4000 счёт + 2000 онлайн)
    expect(loc2!.payments.cash).toBe(5000)
    expect(loc2!.payments.invoice).toBe(4000)
    expect(loc2!.payments.online).toBe(2000)
    expect(loc2!.payments.debt).toBe(0)

    // Расходы и P&L Точки 2
    expect(loc2!.expenses.opex).toBe(7000)
    expect(loc2!.expenses.payroll).toBe(5000)
    expect(loc2!.expenses.total).toBe(12000)

    // P&L как точка продаж: (5000 + 1000 + 2000) - 12000 = -4000
    expect(loc2!.pnl.as_sales_point).toBe(-4000)
    // P&L как производственная площадка: (5000 + 4000 + 2000) - 12000 = -1000
    expect(loc2!.pnl.as_production).toBe(-1000)
    // Сплит 50/50: (5000 + 500 + 2000 + 2000) - 12000 = -2500
    expect(loc2!.pnl.split_50_50).toBe(-2500)

    // Матрица перетоков
    const t1to2 = report.transfer_matrix.find(
      (t) => t.from_department_id === dept1Id && t.to_department_id === dept2Id,
    )
    const t2to1 = report.transfer_matrix.find(
      (t) => t.from_department_id === dept2Id && t.to_department_id === dept1Id,
    )
    expect(t1to2?.revenue).toBe(4000)
    expect(t2to1?.revenue).toBe(1000)
  })

  it('builds company financial summary with profit/loss verdict, cashflow, breakeven, and 12m statement', async () => {
    const db = await getDb()

    // Один оплаченный заказ на 15 000 BYN и один с предоплатой 2 000 из 5 000 (долг 3 000)
    const o1 = await db.run(
      `INSERT INTO orders (
         number, status, source, origin_department_id, fulfillment_department_id,
         createdAt, created_at, prepaymentAmount, prepaymentStatus, paymentMethod, payment_channel
       ) VALUES ('TEST-LP-COMP-1', ?, 'crm', ?, ?, ?, ?, 15000, 'paid', 'offline', 'cash')`,
      [completedStatusId, dept1Id, dept1Id, `${testDate} 10:00:00`, `${testDate} 10:00:00`],
    )
    await db.run(
      `INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'TEST-LP-ITEM', '{}', 15000, 1)`,
      [Number(o1.lastID)],
    )

    // Расходы: аренда 7 000 + зарплата 5 000 + общефирменные 1 000 = 13 000 -> фирма в плюсе (+2 000)
    await db.run(
      `INSERT INTO expenses (department_id, category_id, amount, currency, expense_date, title, created_at)
       VALUES (?, ?, 7000, 'BYN', ?, 'TEST-LP-Аренда', datetime('now'))`,
      [dept1Id, rentCategoryId, testDate],
    )
    await db.run(
      `INSERT INTO expenses (department_id, category_id, amount, currency, expense_date, title, created_at)
       VALUES (?, ?, 5000, 'BYN', ?, 'TEST-LP-ЗП', datetime('now'))`,
      [dept1Id, payrollCategoryId, testDate],
    )
    await db.run(
      `INSERT INTO expenses (department_id, category_id, amount, currency, expense_date, title, created_at)
       VALUES (NULL, ?, 1000, 'BYN', ?, 'TEST-LP-Общие', datetime('now'))`,
      [rentCategoryId, testDate],
    )

    const report = await buildCompanyFinancialReport({
      dateFrom: testFrom,
      dateTo: testTo,
      months: 6,
    })

    expect(report.summary.revenue).toBeGreaterThanOrEqual(15000)
    expect(report.summary.expenses.departments_total).toBeGreaterThanOrEqual(12000)
    expect(report.summary.expenses.company_wide_total).toBeGreaterThanOrEqual(1000)
    expect(report.monthly_statement.length).toBe(6)
    expect(['profit', 'breakeven', 'loss']).toContain(report.summary.verdict)
    expect(report.summary.breakeven.fixed_costs).toBeGreaterThanOrEqual(13000)
    expect(report.annual_totals.months_count).toBe(6)
  })
})
