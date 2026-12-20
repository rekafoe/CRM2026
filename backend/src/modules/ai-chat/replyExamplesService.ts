import { getDb } from '../../db'
import { logger } from '../../utils/logger'
import { CLIENT_REPLY_EXAMPLES, type ClientReplyExample } from './replyExamples'

export type AiReplyExampleStatus = 'pending' | 'approved' | 'rejected'

export interface AiReplyConflictItem {
  targetId: string
  targetDbId: number | null
  targetTitle: string
  severity: 'high' | 'medium'
  reason: string
  suggestion: string
}

export interface AiReplyConflictCheckResult {
  hasConflict: boolean
  checkedAgainstCount: number
  usedAiCheck: boolean
  conflicts: AiReplyConflictItem[]
}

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

  /**
   * Проверка нового/редактируемого эталона на противоречия с:
   * 1) жёсткими правилами регламента v2 (мгновенная детерминированная проверка),
   * 2) уже одобренными эталонами из БД и базового каталога (семантическая проверка через Gemini).
   */
  static async checkConflicts(input: {
    excludeId?: number | null
    clientQuestion: string
    operatorReply: string
    category?: string
  }): Promise<AiReplyConflictCheckResult> {
    const clientQuestion = String(input.clientQuestion || '').trim()
    const operatorReply = String(input.operatorReply || '').trim()
    const sanitized = sanitizeReplyPrices(operatorReply)

    const conflicts: AiReplyConflictItem[] = []

    // 1. Быстрые детерминированные проверки на нарушение регламента v2
    const v2RuleChecks: Array<{ pat: RegExp; reason: string; suggestion: string }> = [
      {
        pat: /минимальн\w*\s+заказ[^\n.]{0,20}\b15\s*(р|руб|byn)/i,
        reason: 'Указан минимальный заказ 15 BYN, но по регламенту v2 минимальный заказ через оператора — 20 BYN.',
        suggestion: 'Исправьте минимальную сумму заказа на 20 BYN.',
      },
      {
        pat: /односторонн\w*\s+ламинац/i,
        reason: 'Упоминается односторонняя ламинация — по регламенту v2 в PrintCore оставлена только двухсторонняя ламинация.',
        suggestion: 'Уберите упоминание односторонней ламинации и предлагайте двухстороннюю.',
      },
      {
        pat: /(двухсторонн|двусторонн)\w*[^\n.]{0,30}(прозрачн|пвх\s*прозрач)/i,
        reason: 'Упоминается двухсторонняя печать на прозрачном материале — по регламенту v2 прозрачные карты печатаются только с одной стороны.',
        suggestion: 'Укажите, что на прозрачной основе печать возможна только с одной стороны.',
      },
      {
        pat: /сублимац\w*[^\n.]{0,40}(ваш\w*\s+(футболк|ткан|одежд)|хлопк)/i,
        reason: 'Упоминается сублимация на ткани/футболке клиента — по регламенту v2 сублимация делается только на нашей белой синтетике (на ткани клиента — DTF или флекс).',
        suggestion: 'Разделите: сублимация — на нашей футболке, на одежде клиента — DTF или флекс.',
      },
      {
        pat: /(а3|a3)[^\n.]{0,25}на\s+скоб/i,
        reason: 'Упоминается переплёт формата А3 на скобу — по регламенту v2 А3 на скобу не делается (только металлическая пружина).',
        suggestion: 'Замените скобу для А3 на металлическую пружину по короткой стороне.',
      },
      {
        pat: /(dtf|дтф)[^\n.]{0,35}(сегодня|завтра|1\s*(день|час)|2-3\s*часа|срочн\w*\s+готов)/i,
        reason: 'Обещается срочный DTF — по регламенту v2 DTF принимается только несрочно (5–7 дней) без подтверждения производства.',
        suggestion: 'Укажите стандартный срок DTF (5–7 дней) или предложите сублимацию на нашей футболке.',
      },
      {
        pat: /карандаш/i,
        reason: 'В клиентском ответе упоминается партнёрский калькулятор «Карандаш» — это внутренняя кухня, которую нельзя показывать клиенту.',
        suggestion: 'Уберите упоминание «Карандаша» из текста ответа.',
      },
    ]

    for (const rule of v2RuleChecks) {
      if (rule.pat.test(operatorReply)) {
        conflicts.push({
          targetId: 'policy-v2',
          targetDbId: null,
          targetTitle: 'Регламент PrintCore v2',
          severity: 'high',
          reason: rule.reason,
          suggestion: rule.suggestion,
        })
      }
    }

    if (/(через\s+сайт|на\s+сайте)/i.test(operatorReply) && !/printcore\.by/i.test(operatorReply)) {
      conflicts.push({
        targetId: 'policy-v2-site-url',
        targetDbId: null,
        targetTitle: 'Регламент PrintCore v2 (ссылка на сайт)',
        severity: 'medium',
        reason: 'В ответе упоминается оформление через сайт, но не указан адрес printcore.by.',
        suggestion: 'Добавьте адрес сайта printcore.by (или ссылку на нужный раздел).',
      })
    }

    if (
      /(присылай|скинь|отправ|сбрось)\w*[^\n.]{0,30}(макет|файл)/i.test(operatorReply) &&
      !/@printcorecenter|printcore\.by/i.test(operatorReply)
    ) {
      conflicts.push({
        targetId: 'policy-v2-tg-mockup',
        targetDbId: null,
        targetTitle: 'Регламент PrintCore v2 (приём макета в Telegram)',
        severity: 'medium',
        reason: 'В ответе просят прислать макет/файл, но не указан Telegram @printcorecenter (актуально для заказов из Instagram).',
        suggestion: 'Укажите @printcorecenter для отправки готового макета без потери качества.',
      })
    }

    // 2. Собираем похожие одобренные эталоны из БД + статического каталога
    await ensureTable()
    const db = await getDb()
    const dbRows = await db.all<any[]>(
      `SELECT * FROM ai_reply_examples
       WHERE status = 'approved' AND (? IS NULL OR id != ?)
       ORDER BY updated_at DESC, id DESC
       LIMIT 100`,
      [input.excludeId ?? null, input.excludeId ?? null],
    )

    const queryTokens = normalize(`${input.category || ''} ${clientQuestion} ${sanitized}`)
      .split(' ')
      .filter((t) => t.length >= 3)

    type CandidateTarget = {
      id: string
      dbId: number | null
      title: string
      question: string
      reply: string
      score: number
    }

    const targets: CandidateTarget[] = []
    for (const row of dbRows) {
      const rec = mapRow(row)
      const hay = normalize(`${rec.category} ${rec.tags.join(' ')} ${rec.clientQuestion} ${rec.sanitizedReply}`)
      let score = 0
      for (const tok of queryTokens) {
        if (hay.includes(tok)) score += 2
      }
      targets.push({
        id: `db-${rec.id}`,
        dbId: rec.id,
        title: `Эталон БД #${rec.id} (${rec.category})`,
        question: rec.clientQuestion,
        reply: rec.sanitizedReply,
        score,
      })
    }

    for (const st of CLIENT_REPLY_EXAMPLES) {
      const hay = normalize(`${st.category} ${st.tags.join(' ')} ${st.clientQuestion} ${st.idealReply}`)
      let score = 0
      for (const tok of queryTokens) {
        if (hay.includes(tok)) score += 1
      }
      targets.push({
        id: st.id,
        dbId: null,
        title: `Базовый эталон: ${st.category}`,
        question: st.clientQuestion,
        reply: st.idealReply,
        score,
      })
    }

    targets.sort((a, b) => b.score - a.score)
    const topTargets = targets.filter((t) => t.score > 0).slice(0, 6)

    // 3. Семантическая проверка противоречий через Gemini (быстрая модель первой + короткий таймаут 8с)
    let usedAiCheck = false
    const apiKey = String(process.env.GEMINI_API_KEY || '').trim()
    if (apiKey && topTargets.length > 0) {
      const baseUrl = String(process.env.GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '')
      const preferredModel = String(process.env.GEMINI_DRAFT_MODEL || '').trim()
      const candidateModels = [...new Set([
        ...(preferredModel ? [preferredModel] : []),
        'gemini-3.5-flash-lite',
        'gemini-3.8-flash',
      ])]

      const prompt = `Ты — аудитор базы знаний типографии PrintCore.
Проверь, противоречит ли НОВЫЙ эталон ответа клиенту уже СУЩЕСТВУЮЩИМ одобренным эталонам.
Считай противоречием ТОЛЬКО реальные конфликты правил, сроков, условий оплаты/доставки, скидок, технологий печати или ограничений (например: разный срок готовности для одного продукта, разные условия предоплаты/доставки, один говорит «делаем», другой «не делаем», или конфликт по формату/материалу).
НЕ считай противоречием различия в вежливости, порядке фраз или плейсхолдерах [цена из CRM].

НОВЫЙ ЭТАЛОН:
Вопрос клиента: ${clientQuestion}
Ответ: ${sanitized}

СУЩЕСТВУЮЩИЕ ОДОБРЕННЫЕ ЭТАЛОНЫ:
${topTargets
  .map((t) => `[${t.id}] ${t.title}\nВопрос: ${t.question}\nОтвет: ${t.reply}`)
  .join('\n\n---\n\n')}

Верни СТРОГО валидный JSON без markdown-обёртки:
{"conflicts":[{"targetId":"id из списка выше","severity":"high|medium","reason":"кратко суть противоречия (1-2 предложения)","suggestion":"что сделать модератору"}]}
Если противоречий нет, верни {"conflicts":[]}.`

      for (const model of candidateModels) {
        const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8_000)
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: {
                responseMimeType: 'application/json',
                maxOutputTokens: 2048,
              },
            }),
            signal: controller.signal,
          })
          if (!resp.ok) {
            logger.warn('Semantic conflict check HTTP error', { model, status: resp.status })
            continue
          }
          const data: any = await resp.json()
          const raw = (data?.candidates?.[0]?.content?.parts || [])
            .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
            .map((p: any) => p.text)
            .join('')
            .trim()
          const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
          const parsed = JSON.parse(cleaned)
          usedAiCheck = true
          if (Array.isArray(parsed?.conflicts)) {
            const targetMap = new Map(topTargets.map((t) => [t.id, t]))
            for (const c of parsed.conflicts) {
              const tid = String(c?.targetId || '')
              const target = targetMap.get(tid)
              const reason = String(c?.reason || '').trim()
              if (!reason) continue
              conflicts.push({
                targetId: tid || 'unknown',
                targetDbId: target?.dbId ?? null,
                targetTitle: target?.title || tid || 'Существующий эталон',
                severity: c?.severity === 'medium' ? 'medium' : 'high',
                reason,
                suggestion: String(c?.suggestion || 'Проверьте оба эталона и при необходимости замените старый.').trim(),
              })
            }
          }
          break
        } catch (err) {
          logger.warn('Semantic conflict check skipped/failed', { model, error: (err as Error).message })
        } finally {
          clearTimeout(timer)
        }
      }
    }

    return {
      hasConflict: conflicts.length > 0,
      checkedAgainstCount: topTargets.length,
      usedAiCheck,
      conflicts,
    }
  }
}
