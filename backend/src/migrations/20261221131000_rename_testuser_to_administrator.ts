import { Database } from 'sqlite'

/**
 * Переименовывает пользователя testuser в administrator (в users и в истории сообщений чатов).
 */
export async function up(db: Database): Promise<void> {
  const usersTable = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'`,
  )
  if (usersTable) {
    const existingAdmin = await db.get<{ id: number }>(
      `SELECT id FROM users WHERE LOWER(TRIM(name)) = 'administrator' LIMIT 1`,
    )
    if (!existingAdmin) {
      await db.run(
        `UPDATE users SET name = 'administrator' WHERE LOWER(TRIM(name)) = 'testuser'`,
      )
    }
  }

  const messagesTable = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'support_messages'`,
  )
  if (messagesTable) {
    await db.run(
      `UPDATE support_messages SET operator_name = 'administrator' WHERE LOWER(TRIM(COALESCE(operator_name, ''))) = 'testuser'`,
    )
  }
}

export async function down(_db: Database): Promise<void> {
  // User rename migration is irreversible
}
