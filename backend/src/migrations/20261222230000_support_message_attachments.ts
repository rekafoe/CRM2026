import { Database } from 'sqlite'

/**
 * Поля вложений (фото / документы / макеты) в support_messages.
 */
async function addColumn(db: Database, column: string, definition: string) {
  const columns = await db.all<Array<{ name: string }>>('PRAGMA table_info(support_messages)')
  if (columns.some((item) => item.name === column)) return
  await db.exec(`ALTER TABLE support_messages ADD COLUMN ${column} ${definition}`)
}

export async function up(db: Database): Promise<void> {
  await addColumn(db, 'attachment_name', 'TEXT')
  await addColumn(db, 'attachment_mime', 'TEXT')
  await addColumn(db, 'attachment_size', 'INTEGER')
  await addColumn(db, 'attachment_file', 'TEXT')
}

export async function down(_db: Database): Promise<void> {
  // SQLite does not support DROP COLUMN in older versions safely without table rebuild.
}
