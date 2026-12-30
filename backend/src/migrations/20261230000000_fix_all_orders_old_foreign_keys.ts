import { Database } from 'sqlite'

type TableRow = { name: string; sql: string | null }
type SchemaObjectRow = { name: string; sql: string | null }
type ForeignKeyRow = { table?: string | null }

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const replaceOrdersOldReference = (sql: string): string =>
  sql
    .replace(/(\bmain\s*\.\s*)?"orders_old"/gi, '$1"orders"')
    .replace(/(\bmain\s*\.\s*)?'orders_old'/gi, "$1'orders'")
    .replace(/(\bmain\s*\.\s*)?`orders_old`/gi, '$1`orders`')
    .replace(/(\bmain\s*\.\s*)?\[orders_old\]/gi, '$1[orders]')
    .replace(/(\bmain\s*\.\s*)?\borders_old\b/gi, '$1orders')

const replaceCreateTableName = (
  sql: string,
  tableName: string,
  tempName: string
): string => {
  const escaped = escapeRegExp(tableName)
  const pattern = new RegExp(
    `^\\s*CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"${escaped}"|'${escaped}'|\`${escaped}\`|\\[${escaped}\\]|${escaped})(?=\\s|\\()`,
    'i'
  )
  const replaced = sql.replace(pattern, `CREATE TABLE ${quoteIdent(tempName)}`)
  if (replaced === sql) {
    throw new Error(`Could not rewrite CREATE TABLE statement for "${tableName}"`)
  }
  return replaced
}

async function tableReferencesOrdersOld(
  db: Database,
  table: TableRow
): Promise<boolean> {
  if (!table.sql) return false
  if (/\borders_old\b/i.test(table.sql)) {
    return true
  }
  try {
    const fkList = (await db.all(
      `PRAGMA foreign_key_list(${quoteIdent(table.name)})`
    )) as ForeignKeyRow[]
    return (fkList || []).some(
      (fk) => String(fk.table || '').toLowerCase() === 'orders_old'
    )
  } catch {
    return false
  }
}

/**
 * Безопасное и идемпотентное исправление всех битых внешних ключей,
 * ссылающихся на несуществующую таблицу orders_old (последствие старой миграции
 * с ALTER TABLE orders RENAME TO orders_old без PRAGMA legacy_alter_table = ON).
 *
 * В отличие от отключённой 20260323000000_force_recreate_items_fk:
 * - чинит ВСЕ затронутые таблицы (items, debt_closed_events, order_files и др.);
 * - использует исходный DDL из sqlite_master (не ломает DEFAULT/CHECK/UNIQUE);
 * - сохраняет и восстанавливает все индексы и триггеры каждой таблицы;
 * - включает PRAGMA legacy_alter_table = ON при RENAME, чтобы не переписать FK в других таблицах.
 */
export async function up(db: Database): Promise<void> {
  const ordersExists = await db.get(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orders'`
  )
  if (!ordersExists) return

  const allTables = (await db.all(
    `SELECT name, sql
     FROM sqlite_master
     WHERE type = 'table'
       AND name NOT LIKE 'sqlite_%'
       AND name != 'orders_old'
       AND sql IS NOT NULL`
  )) as TableRow[]

  const brokenTables: TableRow[] = []
  for (const table of allTables) {
    if (await tableReferencesOrdersOld(db, table)) {
      brokenTables.push(table)
    }
  }

  if (brokenTables.length === 0) {
    return
  }

  console.log(
    `[fix_all_orders_old_fk] Found ${brokenTables.length} table(s) referencing orders_old:`,
    brokenTables.map((t) => t.name).join(', ')
  )

  await db.exec('PRAGMA foreign_keys = OFF;')
  await db.exec('PRAGMA legacy_alter_table = ON;')

  try {
    for (const table of brokenTables) {
      if (!table.sql) continue

      const tableName = table.name
      const tempName = `${tableName}__fk_fix`

      const indexes = (await db.all(
        `SELECT name, sql
         FROM sqlite_master
         WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        [tableName]
      )) as SchemaObjectRow[]

      const triggers = (await db.all(
        `SELECT name, sql
         FROM sqlite_master
         WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL`,
        [tableName]
      )) as SchemaObjectRow[]

      const columns = (await db.all(
        `PRAGMA table_info(${quoteIdent(tableName)})`
      )) as Array<{ name: string }>
      const columnList = columns.map((c) => quoteIdent(c.name)).join(', ')

      const fixedCreateSql = replaceCreateTableName(
        replaceOrdersOldReference(table.sql),
        tableName,
        tempName
      )

      await db.exec('BEGIN TRANSACTION;')
      try {
        await db.exec(`DROP TABLE IF EXISTS ${quoteIdent(tempName)}`)
        await db.exec(fixedCreateSql)

        if (columnList.length > 0) {
          await db.exec(
            `INSERT INTO ${quoteIdent(tempName)} (${columnList}) SELECT ${columnList} FROM ${quoteIdent(tableName)}`
          )
        }

        await db.exec(`DROP TABLE ${quoteIdent(tableName)}`)
        await db.exec(
          `ALTER TABLE ${quoteIdent(tempName)} RENAME TO ${quoteIdent(tableName)}`
        )

        for (const index of indexes) {
          if (index.sql) {
            await db.exec(replaceOrdersOldReference(index.sql))
          }
        }

        for (const trigger of triggers) {
          if (trigger.sql) {
            await db.exec(replaceOrdersOldReference(trigger.sql))
          }
        }

        await db.exec('COMMIT;')
        console.log(
          `[fix_all_orders_old_fk] Repaired "${tableName}" (indexes: ${indexes.length}, triggers: ${triggers.length})`
        )
      } catch (error) {
        await db.exec('ROLLBACK;')
        throw error
      }
    }
  } finally {
    await db.exec('PRAGMA legacy_alter_table = OFF;')
    await db.exec('PRAGMA foreign_keys = ON;')
  }
}

export async function down(): Promise<void> {
  // Forward-only repair migration for broken legacy orders_old foreign keys
}
