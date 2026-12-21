import { Database } from 'sqlite'

type TableInfoRow = { name: string }

async function tableExists(db: Database, table: string): Promise<boolean> {
  const row = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [table],
  )
  return Boolean(row?.name)
}

async function columnExists(db: Database, table: string, column: string): Promise<boolean> {
  if (!(await tableExists(db, table))) return false
  const rows = (await db.all<TableInfoRow[]>(`PRAGMA table_info('${table}')`)) as TableInfoRow[]
  return rows.some((row) => row.name === column)
}

/**
 * Клиентская бонусная система (по правилам сайта printcore.by):
 * - customer_bonus_transactions: журнал операций earned / spent / refund / adjust
 * - orders.bonus_spent: сумма бонусов, списанная на заказ (вычитается из суммы к оплате)
 *
 * Уникальные partial-индексы гарантируют отсутствие дублей earned/spent/refund на уровне БД.
 */
export async function up(db: Database): Promise<void> {
  if (await tableExists(db, 'orders')) {
    if (!(await columnExists(db, 'orders', 'bonus_spent'))) {
      await db.exec(`ALTER TABLE orders ADD COLUMN bonus_spent REAL NOT NULL DEFAULT 0`)
    }
  }

  await db.exec(`
    CREATE TABLE IF NOT EXISTS customer_bonus_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      order_id INTEGER,
      order_number TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK (kind IN ('earned', 'spent', 'refund', 'adjust')),
      amount REAL NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by_user_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `)

  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_cbt_customer_id ON customer_bonus_transactions (customer_id, created_at DESC)`,
  )
  await db.exec(
    `CREATE INDEX IF NOT EXISTS idx_cbt_order_id ON customer_bonus_transactions (order_id)`,
  )
  await db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_cbt_order_earned
    ON customer_bonus_transactions (order_id)
    WHERE kind = 'earned' AND order_id IS NOT NULL
  `)
  await db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_cbt_order_spent
    ON customer_bonus_transactions (order_id)
    WHERE kind = 'spent' AND order_id IS NOT NULL
  `)
  await db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_cbt_order_refund
    ON customer_bonus_transactions (order_id)
    WHERE kind = 'refund' AND order_id IS NOT NULL
  `)
}

export async function down(db: Database): Promise<void> {
  await db.exec(`DROP INDEX IF EXISTS ux_cbt_order_refund`)
  await db.exec(`DROP INDEX IF EXISTS ux_cbt_order_spent`)
  await db.exec(`DROP INDEX IF EXISTS ux_cbt_order_earned`)
  await db.exec(`DROP INDEX IF EXISTS idx_cbt_order_id`)
  await db.exec(`DROP INDEX IF EXISTS idx_cbt_customer_id`)
  await db.exec(`DROP TABLE IF EXISTS customer_bonus_transactions`)
}
