import { Database } from 'sqlite'

type ColumnInfo = { name: string }

async function tableExists(db: Database, tableName: string): Promise<boolean> {
  const row = await db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    tableName,
  )
  return Boolean(row?.name)
}

/**
 * Добавляет неизменяемое поле origin_department_id в orders — точка происхождения CRM-заказа.
 * Для онлайн-заказов (website / telegram / mini_app) остаётся NULL (происхождение = онлайн),
 * а для CRM-заказов фиксируется точка, в которой клиент оформил заказ (даже если позже заказ
 * передали в другой павильон через transfer_pavilion).
 *
 * Исторический backfill:
 * 1) Если по заказу было событие transfer_pavilion в order_activity — берём old_value самого первого переноса.
 * 2) Иначе — department_id контактёра (contact_user_id) или создателя (userId).
 * 3) Fallback — текущий fulfillment_department_id.
 */
export async function up(db: Database): Promise<void> {
  if (!(await tableExists(db, 'orders'))) return

  const cols = await db.all<ColumnInfo[]>('PRAGMA table_info(orders)')
  const colNames = new Set((cols || []).map((c) => c.name))

  if (!colNames.has('origin_department_id')) {
    await db.exec('ALTER TABLE orders ADD COLUMN origin_department_id INTEGER')
  }

  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_orders_origin_department_id ON orders(origin_department_id)',
  )

  const hasSource = colNames.has('source')
  const hasContactUser = colNames.has('contact_user_id')
  const hasUserId = colNames.has('userId')
  const hasFulfillment = colNames.has('fulfillment_department_id')
  const hasActivity = await tableExists(db, 'order_activity_events')
  const hasUsers = await tableExists(db, 'users')
  const hasUsersDept = hasUsers
    ? new Set(((await db.all<ColumnInfo[]>('PRAGMA table_info(users)')) || []).map((c) => c.name)).has('department_id')
    : false

  const crmOnlyCond = hasSource
    ? `LOWER(TRIM(COALESCE(source, 'crm'))) IN ('', 'crm')`
    : '1=1'

  // Шаг 1: Если заказ переносили между павильонами, исходная точка — old_value первого события transfer_pavilion.
  if (hasActivity) {
    const actCols = new Set(
      ((await db.all<ColumnInfo[]>('PRAGMA table_info(order_activity_events)')) || []).map((c) => c.name),
    )
    if (actCols.has('order_id') && actCols.has('event_type') && actCols.has('old_value')) {
      await db.exec(`
        UPDATE orders
        SET origin_department_id = CAST((
          SELECT oa.old_value
          FROM order_activity_events oa
          WHERE oa.order_id = orders.id
            AND oa.event_type = 'transfer_pavilion'
            AND oa.old_value IS NOT NULL
            AND TRIM(oa.old_value) != ''
            AND CAST(oa.old_value AS INTEGER) > 0
          ORDER BY oa.id ASC
          LIMIT 1
        ) AS INTEGER)
        WHERE origin_department_id IS NULL
          AND ${crmOnlyCond}
          AND EXISTS (
            SELECT 1 FROM order_activity_events oa
            WHERE oa.order_id = orders.id
              AND oa.event_type = 'transfer_pavilion'
              AND oa.old_value IS NOT NULL
              AND TRIM(oa.old_value) != ''
              AND CAST(oa.old_value AS INTEGER) > 0
          )
      `)
    }
  }

  // Шаг 2: Департамент контактёра (он сохраняется при передаче в другой павильон) или userId.
  if (hasUsersDept && (hasContactUser || hasUserId)) {
    const userRef = hasContactUser && hasUserId
      ? 'COALESCE(orders.contact_user_id, orders.userId)'
      : hasContactUser
        ? 'orders.contact_user_id'
        : 'orders.userId'
    await db.exec(`
      UPDATE orders
      SET origin_department_id = (
        SELECT u.department_id
        FROM users u
        WHERE u.id = ${userRef}
      )
      WHERE origin_department_id IS NULL
        AND ${crmOnlyCond}
        AND ${userRef} IS NOT NULL
        AND (SELECT u.department_id FROM users u WHERE u.id = ${userRef}) IS NOT NULL
    `)
  }

  // Шаг 3: Fallback на текущий fulfillment_department_id для оставшихся CRM-заказов.
  if (hasFulfillment) {
    await db.exec(`
      UPDATE orders
      SET origin_department_id = fulfillment_department_id
      WHERE origin_department_id IS NULL
        AND ${crmOnlyCond}
        AND fulfillment_department_id IS NOT NULL
    `)
  }
}
