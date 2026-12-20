import { Database } from 'sqlite'

export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_reply_examples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL DEFAULT 'instagram',
      conversation_id INTEGER,
      category TEXT NOT NULL DEFAULT 'Общее',
      tags TEXT NOT NULL DEFAULT '',
      client_question TEXT NOT NULL,
      ai_draft TEXT,
      operator_reply TEXT NOT NULL,
      sanitized_reply TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
      notes TEXT,
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_reply_examples_status ON ai_reply_examples (status, updated_at DESC)')
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_reply_examples_conv ON ai_reply_examples (conversation_id)')
}

export async function down(_db: Database): Promise<void> {
  // SQLite: таблицы не удаляем
}
