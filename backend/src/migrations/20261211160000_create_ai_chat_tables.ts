import { Database } from 'sqlite'

export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_chat_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT 'Новый чат',
      model TEXT NOT NULL DEFAULT 'gemini-4-neon',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES ai_chat_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      tool_calls_json TEXT,
      model TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user ON ai_chat_sessions (user_id, updated_at DESC)')
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_session ON ai_chat_messages (session_id, id ASC)')
}

export async function down(_db: Database): Promise<void> {
  // SQLite: таблицы не удаляем
}
