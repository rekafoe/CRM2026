import {
  BONUS_CAP,
  BONUS_EARN_RATE,
  BONUS_MAX_REDEEM_RATIO,
  calculateBonusEarnAmount,
  calculateMaxBonusRedeem,
} from '../modules/customers/utils/bonusConstants'
import { up as createCustomerBonusSystem } from '../migrations/20261221233500_create_customer_bonus_system'

describe('bonusConstants (parity with printcore-backend)', () => {
  it('exposes canonical constants', () => {
    expect(BONUS_EARN_RATE).toBe(0.02)
    expect(BONUS_CAP).toBe(100)
    expect(BONUS_MAX_REDEEM_RATIO).toBe(0.5)
  })

  it('caps redemption at 50% of goods subtotal and available balance', () => {
    expect(calculateMaxBonusRedeem(80, 100)).toBe(50)
    expect(calculateMaxBonusRedeem(15, 100)).toBe(15)
    expect(calculateMaxBonusRedeem(10, 0)).toBe(0)
    expect(calculateMaxBonusRedeem(-5, 100)).toBe(0)
  })

  it('earns 2% capped by BONUS_CAP (100 BYN)', () => {
    expect(calculateBonusEarnAmount(250, 0)).toBe(5)
    expect(calculateBonusEarnAmount(500, 96)).toBe(4)
    expect(calculateBonusEarnAmount(500, BONUS_CAP)).toBe(0)
    expect(calculateBonusEarnAmount(0, 10)).toBe(0)
  })
})

describe('createCustomerBonusSystem migration', () => {
  it('adds bonus_spent column, table, and unique partial indexes', async () => {
    const executed: string[] = []
    const db = {
      get: jest.fn(async (sql: string) => {
        if (sql.includes("name = 'orders'")) return { name: 'orders' }
        return undefined
      }),
      all: jest.fn(async () => [{ name: 'id' }, { name: 'number' }]),
      exec: jest.fn(async (sql: string) => {
        executed.push(sql)
      }),
    }

    await createCustomerBonusSystem(db as any)

    const joined = executed.join('\n')
    expect(joined).toContain('ALTER TABLE orders ADD COLUMN bonus_spent REAL NOT NULL DEFAULT 0')
    expect(joined).toContain('CREATE TABLE IF NOT EXISTS customer_bonus_transactions')
    expect(joined).toContain('ux_cbt_order_earned')
    expect(joined).toContain('ux_cbt_order_spent')
    expect(joined).toContain('ux_cbt_order_refund')
  })
})
