import { Database } from 'sqlite'

function normalizeBody(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

function preview(text: string): string {
  return normalizeBody(text).slice(0, 140)
}

/**
 * Склеивает существующие открытые дубликаты чатов сайта для одного клиента, темы и заказа.
 * Сохраняет основной диалог (с назначенным оператором / ответами), переносит уникальные
 * входящие сообщения и удаляет пустые/дублирующие неотвеченные треды.
 */
export async function up(db: Database): Promise<void> {
  const table = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'support_conversations'`,
  )
  if (!table) return

  const groups = await db.all<Array<{
    website_user_id: string
    topic: string
    order_key: string
  }>>(
    `SELECT
       website_user_id,
       topic,
       LOWER(COALESCE(order_ref, '')) AS order_key
     FROM support_conversations
     WHERE channel = 'website' AND status != 'closed'
     GROUP BY website_user_id, topic, LOWER(COALESCE(order_ref, ''))
     HAVING COUNT(1) > 1`,
  )

  for (const group of groups) {
    const rows = await db.all<Array<{
      id: number
      assigned_user_id: number | null
      out_count: number
      last_message_at: string
    }>>(
      `SELECT
         c.id,
         c.assigned_user_id,
         (SELECT COUNT(1) FROM support_messages m WHERE m.conversation_id = c.id AND m.direction = 'out') AS out_count,
         c.last_message_at
       FROM support_conversations c
       WHERE c.channel = 'website'
         AND c.status != 'closed'
         AND c.website_user_id = ?
         AND c.topic = ?
         AND LOWER(COALESCE(c.order_ref, '')) = ?
       ORDER BY
         (c.assigned_user_id IS NOT NULL) DESC,
         out_count DESC,
         datetime(c.last_message_at) DESC,
         c.id ASC`,
      group.website_user_id,
      group.topic,
      group.order_key,
    )

    if (rows.length < 2) continue
    const primary = rows[0]

    const primaryInbound = await db.all<Array<{ body: string }>>(
      `SELECT body FROM support_messages WHERE conversation_id = ? AND direction = 'in'`,
      primary.id,
    )
    const seenInbound = new Set(primaryInbound.map((m) => normalizeBody(m.body)))
    let movedAny = false

    for (const dup of rows.slice(1)) {
      // Не трогаем дубликат, в котором оператор уже успел ответить отдельно
      if (Number(dup.out_count || 0) > 0) continue

      const dupMessages = await db.all<Array<{ id: number; direction: string; body: string }>>(
        `SELECT id, direction, body FROM support_messages WHERE conversation_id = ? ORDER BY id ASC`,
        dup.id,
      )
      for (const msg of dupMessages) {
        if (msg.direction !== 'in') continue
        const key = normalizeBody(msg.body)
        if (!seenInbound.has(key)) {
          await db.run(
            `UPDATE support_messages SET conversation_id = ? WHERE id = ?`,
            primary.id,
            msg.id,
          )
          seenInbound.add(key)
          movedAny = true
        }
      }

      await db.run(`DELETE FROM support_conversations WHERE id = ?`, dup.id)
    }

    if (movedAny) {
      const latest = await db.get<{ body: string; created_at: string }>(
        `SELECT body, created_at FROM support_messages
         WHERE conversation_id = ?
         ORDER BY datetime(created_at) DESC, id DESC
         LIMIT 1`,
        primary.id,
      )
      if (latest) {
        await db.run(
          `UPDATE support_conversations
           SET last_message_at = ?, last_message_preview = ?, updated_at = ?
           WHERE id = ?`,
          latest.created_at,
          preview(latest.body),
          latest.created_at,
          primary.id,
        )
      }
    }
  }
}

export async function down(_db: Database): Promise<void> {
  // Data deduplication migration is irreversible
}
