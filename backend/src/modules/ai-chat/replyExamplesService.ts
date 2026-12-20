import { getDb } from '../../db'
import { logger } from '../../utils/logger'
import type { ClientReplyExample } from './replyExamples'

export type AiReplyExampleStatus = 'pending' | 'approved' | 'rejected'

export interface AiReplyExampleRecord {
  id: number
  channel: string
  conversationId: number | null
  category: string
  tags: string[]
  clientQuestion: string
  aiDraft: string | null
  operatorReply: string
  sanitizedReply: string
  status: AiReplyExampleStatus
  notes: string | null
  createdByUserId: number | null
  approvedByUserId: number | null
  createdAt: string
  updatedAt: string
}

let tableEnsured = false

async function ensureTable(): Promise<void> {
  if (tableEnsured) return
  const db = await getDb()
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
  tableEnsured = true
}

/**
 * Автоматически маскирует конкретные суммы в BYN/р./руб., чтобы бот перенимал
 * формулировки и логику оператора, но никогда не запоминал устаревшие цены.
 * Базовые пороги регламента (20р мин. заказ, 50р предоплата, 100/300р доставка) сохраняются.
 */
export function sanitizeReplyPrices(text: string): string {
  const policyContext = /(мин\.?\s*заказ|предоплат|бесплатн|доставк|от\s+(20|50|100|300)|до\s+(20|100|300)|дизайн)/i
  return text.replace(
    /(\d[\d\s]{0,6}(?:[.,]\d{1,2})?)\s*(BYN|byn|руб\.?|р\.(?!\s*[сc])|р(?=\s|$|[.,!?;)\n/]))/g,
    (match, _num, _unit, offset: number, full: string) => {
      const windowBefore = full.slice(Math.max(0, offset - 35), offset)
      if (policyContext.test(windowBefore)) {
        return match
      }
      return '[цена из CRM]'
    },
  )
}

function normalize(text: string): string {
  return text
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function mapRow(row: any): AiReplyExampleRecord {
  const tags = String(row.tags || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  return {
    id: Number(row.id),
    channel: String(row.channel || 'instagram'),
    conversationId: row.conversation_id != null ? Number(row.conversation_id) : null,
    category: String(row.category || 'Общее'),
    tags,
    clientQuestion: String(row.client_question || ''),
    aiDraft: row.ai_draft != null ? String(row.ai_draft) : null,
    operatorReply: String(row.operator_reply || ''),
    sanitizedReply: String(row.sanitized_reply || ''),
    status: (row.status as AiReplyExampleStatus) || 'pending',
    notes: row.notes != null ? String(row.notes) : null,
    createdByUserId: row.created_by_user_id != null ? Number(row.created_by_user_id) : null,
    approvedByUserId: row.approved_by_user_id != null ? Number(row.approved_by_user_id) : null,
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  }
}

export class AiReplyExamplesService {
  static async createExample(input: {
    channel?: string
    conversationId?: number | null
    category?: string
    tags?: string[] | string
    clientQuestion: string
    aiDraft?: string | null
    operatorReply: string
    status?: AiReplyExampleStatus
    notes?: string | null
    actorUserId?: number | null
  }): Promise<AiReplyExampleRecord> {
    await ensureTable()
    const db = await getDb()

    const clientQuestion = String(input.clientQuestion || '').trim().slice(0, 4000)
    const operatorReply = String(input.operatorReply || '').trim().slice(0, 6000)
    if (!clientQuestion || !operatorReply) {
      throw new Error('Нужны текст вопроса клиента и ответ оператора')
    }

    const aiDraft = input.aiDraft ? String(input.aiDraft).trim().slice(0, 6000) : null
    const sanitizedReply = sanitizeReplyPrices(operatorReply)
    const status: AiReplyExampleStatus =
      input.status === 'approved' || input.status === 'rejected' ? input.status : 'pending'
    const tagsStr = Array.isArray(input.tags)
      ? input.tags.map((t) => t.trim()).filter(Boolean).join(', ')
      : String(input.tags || '').trim()
    const category = String(input.category || 'Из чатов').trim() || 'Из чатов'
    const approvedBy = status === 'approved' ? (input.actorUserId ?? null) : null

    const result = await db.run(
      `INSERT INTO ai_reply_examples
        (channel, conversation_id, category, tags, client_question, ai_draft, operator_reply, sanitized_reply, status, notes, created_by_user_id, approved_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [
        input.channel || 'instagram',
        input.conversationId ?? null,
        category,
        tagsStr,
        clientQuestion,
        aiDraft,
        operatorReply,
        sanitizedReply,
        status,
        input.notes ?? null,
        input.actorUserId ?? null,
        approvedBy,
      ],
    )
    const insertedId = (result as any).lastID
    const row = await db.get<any>('SELECT * FROM ai_reply_examples WHERE id = ?', [insertedId])
    return mapRow(row)
  }

  static async listExamples(status?: string): Promise<{
    items: AiReplyExampleRecord[]
    pendingCount: number
    approvedCount: number
  }> {
    await ensureTable()
    const db = await getDb()
    const filter = status === 'pending' || status === 'approved' || status === 'rejected' ? status : null
    const rows = filter
      ? await db.all<any[]>(
          'SELECT * FROM ai_reply_examples WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT 100',
          [filter],
        )
      : await db.all<any[]>(
          'SELECT * FROM ai_reply_examples ORDER BY CASE status WHEN \'pending\' THEN 0 WHEN \'approved\' THEN 1 ELSE 2 END, updated_at DESC, id DESC LIMIT 100',
        )

    const counts = await db.get<{ pending_cnt: number; approved_cnt: number }>(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_cnt,
         SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved_cnt
       FROM ai_reply_examples`,
    )

    return {
      items: rows.map(mapRow),
      pendingCount: Number(counts?.pending_cnt || 0),
      approvedCount: Number(counts?.approved_cnt || 0),
    }
  }

  static async updateExample(
    id: number,
    patch: {
      status?: AiReplyExampleStatus
      category?: string
      tags?: string[] | string
      sanitizedReply?: string
      notes?: string | null
    },
    actorUserId?: number | null,
  ): Promise<AiReplyExampleRecord | null> {
    await ensureTable()
    const db = await getDb()
    const existing = await db.get<any>('SELECT * FROM ai_reply_examples WHERE id = ?', [id])
    if (!existing) return null

    const nextStatus: AiReplyExampleStatus =
      patch.status === 'pending' || patch.status === 'approved' || patch.status === 'rejected'
        ? patch.status
        : existing.status
    const nextCategory = patch.category != null ? String(patch.category).trim() || existing.category : existing.category
    const nextTags =
      patch.tags !== undefined
        ? Array.isArray(patch.tags)
          ? patch.tags.map((t) => t.trim()).filter(Boolean).join(', ')
          : String(patch.tags).trim()
        : existing.tags
    const nextSanitized =
      patch.sanitizedReply != null && patch.sanitizedReply.trim()
        ? patch.sanitizedReply.trim()
        : existing.sanitized_reply
    const nextNotes = patch.notes !== undefined ? patch.notes : existing.notes
    const approvedBy =
      nextStatus === 'approved' ? (actorUserId ?? existing.approved_by_user_id ?? null) : existing.approved_by_user_id

    await db.run(
      `UPDATE ai_reply_examples
       SET status = ?, category = ?, tags = ?, sanitized_reply = ?, notes = ?, approved_by_user_id = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [nextStatus, nextCategory, nextTags, nextSanitized, nextNotes, approvedBy, id],
    )

    const updated = await db.get<any>('SELECT * FROM ai_reply_examples WHERE id = ?', [id])
    return updated ? mapRow(updated) : null
  }

  static async deleteExample(id: number): Promise<boolean> {
    await ensureTable()
    const db = await getDb()
    const res = await db.run('DELETE FROM ai_reply_examples WHERE id = ?', [id])
    return Number((res as any).changes || 0) > 0
  }

  /**
   * Поиск одобренных операторами/админом эталонов из БД для инструмента get_reply_examples.
   */
  static async findApprovedForTopic(topic: string, limit = 3): Promise<ClientReplyExample[]> {
    try {
      await ensureTable()
      const db = await getDb()
      const rows = await db.all<any[]>(
        `SELECT * FROM ai_reply_examples
         WHERE status = 'approved'
         ORDER BY updated_at DESC, id DESC
         LIMIT 100`,
      )
      if (rows.length === 0) return []

      const normQuery = normalize(topic || '')
      const tokens = normQuery.split(' ').filter((t) => t.length >= 2)

      const scored = rows.map((row) => {
        const rec = mapRow(row)
        const haystack = normalize(
          `${rec.category} ${rec.tags.join(' ')} ${rec.clientQuestion} ${rec.sanitizedReply} ${rec.notes || ''}`,
        )
        let score = 0
        if (normQuery && haystack.includes(normQuery)) score += 8
        for (const tok of tokens) {
          if (rec.tags.some((tag) => normalize(tag).includes(tok))) score += 5
          else if (haystack.includes(tok)) score += 2
        }
        return { rec, score }
      })

      scored.sort((a, b) => b.score - a.score)
      const matched = (normQuery ? scored.filter((s) => s.score > 0) : scored).slice(0, limit)
      return matched.map(({ rec }) => ({
        id: `db-${rec.id}`,
        category: `${rec.category} (одобрено оператором)`,
        tags: rec.tags,
        clientQuestion: rec.clientQuestion,
        idealReply: rec.sanitizedReply,
        notes: rec.notes || 'Одобренная правка из реального диалога PrintCore. Цены всегда брать из CRM.',
      }))
    } catch (err) {
      logger.warn('Failed to query approved ai_reply_examples', { error: (err as Error).message })
      return []
    }
  }
}
