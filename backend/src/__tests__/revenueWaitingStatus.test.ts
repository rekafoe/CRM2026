import 'dotenv/config'
import { initDB, getDb } from '../config/database'
import {
  paidPrepaymentStatusSql,
  revenueOrdersCondition,
  unpaidPrepaymentStatusSql,
} from '../utils/orderFulfillmentScope'

describe('revenueOrdersCondition', () => {
  beforeAll(async () => {
    await initDB()
  })

  afterEach(async () => {
    const db = await getDb()
    await db.run(`DELETE FROM items WHERE type = 'TEST-WAIT-REV'`)
    await db.run(`DELETE FROM orders WHERE number LIKE 'TEST-WAIT-REV%'`)
  })

  it('does not count a paid order while its status is Ожидает', async () => {
    const db = await getDb()
    await db.run(
      `INSERT OR IGNORE INTO order_statuses (name, color, sort_order) VALUES ('Ожидает', '#9e9e9e', 1)`,
    )
    await db.run(
      `INSERT OR IGNORE INTO order_statuses (name, color, sort_order) VALUES ('Оформлен', '#1976d2', 2)`,
    )
    await db.run(
      `INSERT OR IGNORE INTO order_statuses (name, color, sort_order) VALUES ('Завершён', '#1b5e20', 7)`,
    )
    const waiting = await db.get<{ id: number }>(`SELECT id FROM order_statuses WHERE name = 'Ожидает' LIMIT 1`)
    const issued = await db.get<{ id: number }>(`SELECT id FROM order_statuses WHERE name = 'Оформлен' LIMIT 1`)
    const done = await db.get<{ id: number }>(`SELECT id FROM order_statuses WHERE name = 'Завершён' LIMIT 1`)
    if (waiting?.id == null || issued?.id == null || done?.id == null) throw new Error('Не удалось создать статусы')

    const insert = async (number: string, statusId: number) => {
      const order = await db.run(
        `INSERT INTO orders (number, status, createdAt, created_at, prepaymentAmount, prepaymentStatus, paymentMethod)
         VALUES (?, ?, '2026-09-15 12:00:00', '2026-09-15 12:00:00', 800, 'paid', 'offline')`,
        [number, statusId],
      )
      await db.run(
        `INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'TEST-WAIT-REV', '{}', 800, 1)`,
        [Number(order.lastID)],
      )
    }

    await insert('TEST-WAIT-REV-WAIT', waiting.id)
    await insert('TEST-WAIT-REV-POOL', 0)
    await insert('TEST-WAIT-REV-ISSUED', issued.id)
    await insert('TEST-WAIT-REV-DONE', done.id)

    const row = await db.get<{
      waiting_revenue: number
      pool_revenue: number
      issued_revenue: number
      done_revenue: number
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN o.number = 'TEST-WAIT-REV-WAIT' THEN i.price ELSE 0 END), 0) as waiting_revenue,
         COALESCE(SUM(CASE WHEN o.number = 'TEST-WAIT-REV-POOL' THEN i.price ELSE 0 END), 0) as pool_revenue,
         COALESCE(SUM(CASE WHEN o.number = 'TEST-WAIT-REV-ISSUED' THEN i.price ELSE 0 END), 0) as issued_revenue,
         COALESCE(SUM(CASE WHEN o.number = 'TEST-WAIT-REV-DONE' THEN i.price ELSE 0 END), 0) as done_revenue
       FROM orders o
       JOIN items i ON i.orderId = o.id
       WHERE o.number LIKE 'TEST-WAIT-REV%'
         AND ${revenueOrdersCondition('o')}`,
    )

    expect(Number(row?.waiting_revenue)).toBe(0)
    expect(Number(row?.pool_revenue)).toBe(0)
    expect(Number(row?.issued_revenue)).toBe(800)
    expect(Number(row?.done_revenue)).toBe(800)
  })

  it('treats bank, settled statuses, and legacy offline prepayments as paid in revenue and analytics SQL', async () => {
    const db = await getDb()
    await db.run(
      `INSERT OR IGNORE INTO order_statuses (name, color, sort_order) VALUES ('Ожидает', '#9e9e9e', 1)`,
    )
    await db.run(
      `INSERT OR IGNORE INTO order_statuses (name, color, sort_order) VALUES ('Оформлен', '#1976d2', 2)`,
    )
    const waiting = await db.get<{ id: number }>(`SELECT id FROM order_statuses WHERE name = 'Ожидает' LIMIT 1`)
    const issued = await db.get<{ id: number }>(`SELECT id FROM order_statuses WHERE name = 'Оформлен' LIMIT 1`)
    if (waiting?.id == null || issued?.id == null) throw new Error('Не удалось создать статусы')

    const insert = async (
      number: string,
      statusId: number,
      amount: number,
      prepaymentStatus: string | null,
      paymentMethod: string | null,
    ) => {
      const order = await db.run(
        `INSERT INTO orders (number, status, createdAt, created_at, prepaymentAmount, prepaymentStatus, paymentMethod)
         VALUES (?, ?, '2026-09-15 12:00:00', '2026-09-15 12:00:00', ?, ?, ?)`,
        [number, statusId, amount, prepaymentStatus, paymentMethod],
      )
      await db.run(
        `INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'TEST-WAIT-REV', '{}', 100, 1)`,
        [Number(order.lastID)],
      )
    }

    await insert('TEST-WAIT-REV-BANK', issued.id, 100, 'bank', 'online')
    await insert('TEST-WAIT-REV-PAID', issued.id, 100, 'paid', 'offline')
    await insert('TEST-WAIT-REV-SUCCESSFUL', issued.id, 100, 'successful', 'online')
    await insert('TEST-WAIT-REV-SUCCEEDED', issued.id, 100, 'succeeded', 'online')
    await insert('TEST-WAIT-REV-COMPLETED', issued.id, 100, 'completed', 'online')
    await insert('TEST-WAIT-REV-LEGACY-OFF', issued.id, 100, null, 'offline')
    await insert('TEST-WAIT-REV-ONLINE-NULL', issued.id, 100, null, 'online')
    await insert('TEST-WAIT-REV-PENDING', issued.id, 100, 'pending', 'online')
    await insert('TEST-WAIT-REV-FAILED', issued.id, 100, 'failed', 'online')
    await insert('TEST-WAIT-REV-ZERO', issued.id, 0, null, 'offline')
    await insert('TEST-WAIT-REV-BANK-WAIT', waiting.id, 100, 'bank', 'online')
    await insert('TEST-WAIT-REV-BANK-POOL', 0, 100, 'bank', 'online')

    const rows = await db.all<Array<{
      number: string
      is_paid: number
      is_unpaid: number
      in_revenue: number
    }>>(
      `SELECT
         o.number,
         CASE WHEN ${paidPrepaymentStatusSql('o')} THEN 1 ELSE 0 END as is_paid,
         CASE WHEN ${unpaidPrepaymentStatusSql('o')} THEN 1 ELSE 0 END as is_unpaid,
         CASE WHEN ${revenueOrdersCondition('o')} THEN 1 ELSE 0 END as in_revenue
       FROM orders o
       WHERE o.number LIKE 'TEST-WAIT-REV-%'`,
    )

    const byNum = new Map(rows.map((r) => [r.number, r]))
    for (const paidNum of [
      'TEST-WAIT-REV-BANK',
      'TEST-WAIT-REV-PAID',
      'TEST-WAIT-REV-SUCCESSFUL',
      'TEST-WAIT-REV-SUCCEEDED',
      'TEST-WAIT-REV-COMPLETED',
      'TEST-WAIT-REV-LEGACY-OFF',
    ]) {
      expect(byNum.get(paidNum)).toEqual({ number: paidNum, is_paid: 1, is_unpaid: 0, in_revenue: 1 })
    }
    for (const unpaidNum of [
      'TEST-WAIT-REV-ONLINE-NULL',
      'TEST-WAIT-REV-PENDING',
      'TEST-WAIT-REV-FAILED',
    ]) {
      expect(byNum.get(unpaidNum)).toEqual({ number: unpaidNum, is_paid: 0, is_unpaid: 1, in_revenue: 0 })
    }
    expect(byNum.get('TEST-WAIT-REV-ZERO')).toEqual({
      number: 'TEST-WAIT-REV-ZERO',
      is_paid: 0,
      is_unpaid: 0,
      in_revenue: 0,
    })
    expect(byNum.get('TEST-WAIT-REV-BANK-WAIT')).toEqual({
      number: 'TEST-WAIT-REV-BANK-WAIT',
      is_paid: 1,
      is_unpaid: 0,
      in_revenue: 0,
    })
    expect(byNum.get('TEST-WAIT-REV-BANK-POOL')).toEqual({
      number: 'TEST-WAIT-REV-BANK-POOL',
      is_paid: 1,
      is_unpaid: 0,
      in_revenue: 0,
    })
  })
})
