import { Database } from 'sqlite'

/**
 * Подключённые Telegram-аккаунты (бот / MTProto / business / provider)
 * и привязка диалогов support_conversations к конкретному аккаунту.
 */
async function addColumn(db: Database, table: string, column: string, definition: string) {
  const columns = await db.all<Array<{ name: string }>>(`PRAGMA table_info(${table})`)
  if (columns.some((item) => item.name === column)) return
  await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_key TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      transport TEXT NOT NULL DEFAULT 'mtproto',
      external_id TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)

  await addColumn(db, 'support_conversations', 'telegram_account_key', 'TEXT')
  await addColumn(db, 'support_conversations', 'telegram_account_label', 'TEXT')

  await db.exec(`
    CREATE INDEX IF NOT EXISTS idx_support_conversations_tg_account
      ON support_conversations(channel, telegram_account_key, website_user_id);
  `)

  const defaults: Array<[string, string, string]> = [
    ['bot', 'Telegram Бот', 'bot'],
    ['account_1', 'TG Аккаунт 1', 'mtproto'],
    ['account_2', 'TG Аккаунт 2', 'mtproto'],
  ]

  for (const [accountKey, label, transport] of defaults) {
    await db.run(
      `INSERT OR IGNORE INTO telegram_accounts (account_key, label, transport, is_active)
       VALUES (?, ?, ?, 1)`,
      accountKey,
      label,
      transport,
    )
  }
}

export async function down(db: Database): Promise<void> {
  await db.exec('DROP INDEX IF EXISTS idx_support_conversations_tg_account')
  await db.exec('DROP TABLE IF EXISTS telegram_accounts')
}
