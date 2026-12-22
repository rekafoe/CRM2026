import { Database } from 'sqlite'

/**
 * Полнотекстовый индекс FTS5 для быстрого поиска по support_messages.body.
 * Оборачиваем в try/catch на случай сборки SQLite без модуля FTS5.
 */
export async function up(db: Database): Promise<void> {
  try {
    await db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS support_messages_fts
      USING fts5(body, content='support_messages', content_rowid='id', tokenize='unicode61');

      CREATE TRIGGER IF NOT EXISTS support_messages_fts_ai
      AFTER INSERT ON support_messages BEGIN
        INSERT INTO support_messages_fts(rowid, body) VALUES (new.id, COALESCE(new.body, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS support_messages_fts_ad
      AFTER DELETE ON support_messages BEGIN
        INSERT INTO support_messages_fts(support_messages_fts, rowid, body)
        VALUES ('delete', old.id, COALESCE(old.body, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS support_messages_fts_au
      AFTER UPDATE OF body ON support_messages BEGIN
        INSERT INTO support_messages_fts(support_messages_fts, rowid, body)
        VALUES ('delete', old.id, COALESCE(old.body, ''));
        INSERT INTO support_messages_fts(rowid, body) VALUES (new.id, COALESCE(new.body, ''));
      END;

      INSERT INTO support_messages_fts(support_messages_fts) VALUES ('rebuild');
    `)
  } catch (err) {
    console.warn('[migration] FTS5 unavailable, search will fall back to LIKE:', (err as Error).message)
  }
}

export async function down(db: Database): Promise<void> {
  await db.exec(`
    DROP TRIGGER IF EXISTS support_messages_fts_ai;
    DROP TRIGGER IF EXISTS support_messages_fts_ad;
    DROP TRIGGER IF EXISTS support_messages_fts_au;
    DROP TABLE IF EXISTS support_messages_fts;
  `)
}
