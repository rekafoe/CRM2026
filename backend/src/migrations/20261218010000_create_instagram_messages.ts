import { Database } from 'sqlite'

export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS instagram_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ig_user_id TEXT NOT NULL UNIQUE,
      ig_account_id TEXT,
      username TEXT,
      full_name TEXT,
      avatar_url TEXT,
      last_message_preview TEXT NOT NULL DEFAULT '',
      last_message_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_incoming_at TEXT,
      unread_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'archived')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  await db.exec(`
    CREATE TABLE IF NOT EXISTS instagram_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES instagram_conversations(id) ON DELETE CASCADE,
      ig_message_id TEXT UNIQUE,
      direction TEXT NOT NULL CHECK(direction IN ('in', 'out')),
      sender_id TEXT,
      sender_name TEXT,
      message_type TEXT NOT NULL DEFAULT 'text',
      text TEXT NOT NULL DEFAULT '',
      attachments_json TEXT,
      raw_payload_json TEXT,
      is_echo INTEGER NOT NULL DEFAULT 0,
      sent_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_ig_conv_last_msg ON instagram_conversations (status, last_message_at DESC)',
  )
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_ig_msg_conv ON instagram_messages (conversation_id, id ASC)',
  )
}

export async function down(_db: Database): Promise<void> {
  // SQLite: таблицы не удаляем
}
