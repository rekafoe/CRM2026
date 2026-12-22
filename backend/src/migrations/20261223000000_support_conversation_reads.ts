import { Database } from 'sqlite'

/**
 * Персональные отметки прочтения клиентских чатов для каждого оператора.
 */
export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS support_conversation_reads (
      conversation_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_support_conv_reads_user
      ON support_conversation_reads(user_id);
  `)
}

export async function down(db: Database): Promise<void> {
  await db.exec(`
    DROP INDEX IF EXISTS idx_support_conv_reads_user;
    DROP TABLE IF EXISTS support_conversation_reads;
  `)
}
