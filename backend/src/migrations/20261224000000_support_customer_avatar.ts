import { Database } from 'sqlite'

/**
 * Поле аватара клиента (Telegram и другие каналы) в support_conversations.
 */
async function addColumn(db: Database, column: string, definition: string) {
  const columns = await db.all<Array<{ name: string }>>('PRAGMA table_info(support_conversations)')
  if (columns.some((item) => item.name === column)) return
  await db.exec(`ALTER TABLE support_conversations ADD COLUMN ${column} ${definition}`)
}

export async function up(db: Database): Promise<void> {
  await addColumn(db, 'customer_avatar', 'TEXT')
}

export async function down(_db: Database): Promise<void> {
  // SQLite does not safely DROP COLUMN without table rebuild.
}
