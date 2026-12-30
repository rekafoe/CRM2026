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

export const PUBLIC_PRINTCORE_EMAILS = new Set([
  'zakaz@printcore.by',
  'info@printcore.by',
  'order@printcore.by',
  'support@printcore.by',
])

export interface PrintCorePolicyViolation {
  id: string
  severity: 'high' | 'medium'
  title: string
  reason: string
  suggestion: string
}

const CLAUSE_NEGATION_RE = /(?:^|[\s,:(])(не\s+(?:делаем|выполняем|печатаем|принимаем|оказываем|предлагаем|предоставляем|изготавливаем|подходит|используем|рекомендуем|возможн[а-яё]*)|нельзя|невозможно|исключен[а-яё]*|только\s+не|без\s+срочн[а-яё]*|не\s+срочн[а-яё]*|несрочн[а-яё]*)/i

function isNegatedInSentence(text: string, matchStart: number, matchEnd: number): boolean {
  // Находим границы предложения / клаузы (., !, ?, \n, ;)
  let start = 0
  for (let i = matchStart - 1; i >= 0; i--) {
    const ch = text[i]
    if (ch === '.' || ch === '!' || ch === '?' || ch === '\n' || ch === ';') {
      start = i + 1
      break
    }
  }
  let end = text.length
  for (let i = matchEnd; i < text.length; i++) {
    const ch = text[i]
    if (ch === '.' || ch === '!' || ch === '?' || ch === '\n' || ch === ';') {
      end = i
      break
    }
  }
  const clause = text.slice(start, end)
  return CLAUSE_NEGATION_RE.test(clause)
}

export const PRINTCORE_V2_POLICY_RULES: Array<{
  id: string
  severity: 'high' | 'medium'
  title: string
  pat: RegExp
  allowNegationGuard?: boolean
  includeInGuardrails?: boolean
  reason: string
  suggestion: string
}> = [
  {
    id: 'min-order-15',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /минимальн[а-яё]*\s+заказ[^\n.]{0,20}(?:^|[^а-яё0-9])15\s*(р|руб|byn)/i,
    allowNegationGuard: false,
    includeInGuardrails: true,
    reason: 'Указан минимальный заказ 15 BYN, но по регламенту v2 минимальный заказ через оператора — 20 BYN.',
    suggestion: 'Исправьте минимальную сумму заказа на 20 BYN.',
  },
  {
    id: 'one-sided-lamination',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /односторонн[а-яё]*\s+ламинац/i,
    allowNegationGuard: true,
    includeInGuardrails: true,
    reason: 'Упоминается односторонняя ламинация — по регламенту v2 в PrintCore оставлена только двухсторонняя ламинация.',
    suggestion: 'Уберите упоминание односторонней ламинации и предлагайте двухстороннюю.',
  },
  {
    id: 'double-sided-transparent',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /(двухсторонн|двусторонн)[а-яё]*[^\n.]{0,30}(прозрачн|пвх\s*прозрач)/i,
    allowNegationGuard: true,
    includeInGuardrails: true,
    reason: 'Упоминается двухсторонняя печать на прозрачном материале — по регламенту v2 прозрачные карты печатаются только с одной стороны.',
    suggestion: 'Укажите, что на прозрачной основе печать возможна только с одной стороны.',
  },
  {
    id: 'sublimation-client-fabric',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /сублимац[а-яё]*[^\n.]{0,40}(ваш[а-яё]*\s+(футболк|ткан|одежд)|хлопк)/i,
    allowNegationGuard: true,
    includeInGuardrails: true,
    reason: 'Упоминается сублимация на ткани/футболке клиента — по регламенту v2 сублимация делается только на нашей белой синтетике (на ткани клиента — DTF или флекс).',
    suggestion: 'Разделите: сублимация — на нашей футболке, на одежде клиента — DTF или флекс.',
  },
  {
    id: 'a3-staple',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /(а3|a3)[^\n.]{0,25}на\s+скоб/i,
    allowNegationGuard: true,
    includeInGuardrails: true,
    reason: 'Упоминается переплёт формата А3 на скобу — по регламенту v2 А3 на скобу не делается (только металлическая пружина).',
    suggestion: 'Замените скобу для А3 на металлическую пружину по короткой стороне.',
  },
  {
    id: 'urgent-dtf',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /(?:(?:dtf|дтф)[^\n.]{0,35}(?:сегодня|завтра|1\s*(?:день|час)|2-3\s*часа|срочн[а-яё]*)|срочн[а-яё]*\s+(?:dtf|дтф))/i,
    allowNegationGuard: true,
    includeInGuardrails: true,
    reason: 'Обещается срочный DTF — по регламенту v2 DTF принимается только несрочно (5–7 дней) без подтверждения производства.',
    suggestion: 'Укажите стандартный срок DTF (5–7 дней) или предложите сублимацию на нашей футболке.',
  },
  {
    id: 'vin-stickers',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /(?:печатаем|изготавливаем|сделаем|можем\s+сделать|выполним)[^\n.]{0,40}(?:заводск[а-яё]*\s+)?(?:vin|вин)[^\n.]{0,20}(?:наклейк|табличк|шильдик|штрих[\s-]?код)/i,
    allowNegationGuard: true,
    includeInGuardrails: true,
    reason: 'Упоминается изготовление заводских/VIN-наклеек со штрих-кодами — это запрещено регламентом (ст. 380/381 УК РБ).',
    suggestion: 'Откажитесь от печати VIN/сертификационных наклеек со штрих-кодами (допустим только декоративный вариант без VIN).',
  },
  {
    id: 'karandash',
    severity: 'high',
    title: 'Регламент PrintCore v2',
    pat: /карандаш/i,
    allowNegationGuard: false,
    includeInGuardrails: false,
    reason: 'В клиентском ответе упоминается партнёрский калькулятор «Карандаш» — это внутренняя кухня, которую нельзя показывать клиенту.',
    suggestion: 'Уберите упоминание «Карандаша» из текста ответа.',
  },
]

export function findPrintCorePolicyViolations(
  text: string,
  options?: {
    mode?: 'example' | 'guardrail'
    channel?: string
  },
): PrintCorePolicyViolation[] {
  const mode = options?.mode ?? 'example'
  const violations: PrintCorePolicyViolation[] = []

  for (const rule of PRINTCORE_V2_POLICY_RULES) {
    if (mode === 'guardrail' && rule.includeInGuardrails === false) continue
    const match = rule.pat.exec(text)
    if (!match) continue
    if (mode === 'guardrail' && rule.allowNegationGuard) {
      if (isNegatedInSentence(text, match.index, match.index + match[0].length)) {
        continue
      }
    }
    violations.push({
      id: rule.id,
      severity: rule.severity,
      title: rule.title,
      reason: rule.reason,
      suggestion: rule.suggestion,
    })
  }

  if (/(через\s+сайт|на\s+сайте)/i.test(text) && !/printcore\.by/i.test(text)) {
    violations.push({
      id: 'policy-v2-site-url',
      severity: 'medium',
      title: 'Регламент PrintCore v2 (ссылка на сайт)',
      reason: 'В ответе упоминается оформление через сайт, но не указан адрес printcore.by.',
      suggestion: 'Добавьте адрес сайта printcore.by (или ссылку на нужный раздел).',
    })
  }

  const checkTgMockup = mode === 'example' || options?.channel === 'instagram'
  if (
    checkTgMockup &&
    /(присылай|скинь|отправ|сбрось)[а-яё]*[^\n.]{0,30}(макет|файл)/i.test(text) &&
    !/@printcorecenter|printcore\.by/i.test(text)
  ) {
    violations.push({
      id: 'policy-v2-tg-mockup',
      severity: 'medium',
      title: 'Регламент PrintCore v2 (приём макета в Telegram)',
      reason: 'В ответе просят прислать макет/файл, но не указан Telegram @printcorecenter (актуально для заказов из Instagram).',
      suggestion: 'Укажите @printcorecenter для отправки готового макета без потери качества.',
    })
  }

  return violations
}

/**
 * Автоматически маскирует персональные данные клиентов (email, телефоны, номера заказов),
 * не затрагивая размеры (90x50, 210х297), тиражи (1000 шт), даты (25.12), цены и публичные
 * адреса PrintCore.
 */
export function sanitizeReplyPii(text: string): string {
  if (!text) return text

  // 1. Email-адреса (кроме официальных публичных адресов PrintCore)
  let out = text.replace(
    /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g,
    (match) => (PUBLIC_PRINTCORE_EMAILS.has(match.toLowerCase()) ? match : '[email]'),
  )

  // 2. Клиентские номера заказов (WEB-12345, ORD-1234, site-ord-12345 и т.п.)
  out = out.replace(
    /(?<![a-zA-Zа-яА-ЯёЁ0-9_-])(?:(?:site-ord|web|ord|crm|map|tg|sw|mn)[-_#]\d{3,10}|(?:web|ord|crm)\d{4,10})(?![a-zA-Zа-яА-ЯёЁ0-9_-])/gi,
    '[номер заказа]',
  )
  out = out.replace(
    /(заказ(?:а|у|ом|е)?\s*)(?:№|#)\s*\d{4,10}\b/gi,
    '$1[номер заказа]',
  )

  // 3. Телефоны: международные / BY (+375..., 375..., +7..., +48..., +1...)
  out = out.replace(
    /(?<!\d)(?:\+\d{1,3}|375)(?:[\s().-]*\d){7,12}(?!\d)/g,
    (match) => {
      const digits = match.replace(/\D/g, '')
      if (digits.startsWith('375')) {
        return digits.length === 12 ? '[телефон]' : match
      }
      return digits.length >= 10 && digits.length <= 15 ? '[телефон]' : match
    },
  )

  // BY формат через 80 / 8 (029|033|044|025|017)
  out = out.replace(
    /(?<!\d)8[\s-]*\(?0[\s-]*\(?(?:29|33|44|25|17)\)?(?:[\s().-]*\d){7}(?!\d)/g,
    (match) => {
      const digits = match.replace(/\D/g, '')
      return digits.length === 11 ? '[телефон]' : match
    },
  )

  // RU / международный формат 8 (xxx) xxx-xx-xx (строго с разделителями)
  out = out.replace(
    /(?<!\d)8[\s()-]+\(?\d{3}\)?[\s()-]+\d{3}[\s-]+\d{2}[\s-]+\d{2}(?!\d)/g,
    (match) => {
      const digits = match.replace(/\D/g, '')
      return digits.length === 11 ? '[телефон]' : match
    },
  )

  // Короткий BY формат 029 123-45-67 / (044) 123 45 67 (строго с разделителями)
  out = out.replace(
    /(?<!\d)\(?0(?:29|33|44|25|17)\)?[\s-]+\d{3}[\s-]+\d{2}[\s-]+\d{2}(?!\d)/g,
    (match) => {
      const digits = match.replace(/\D/g, '')
      return digits.length === 10 ? '[телефон]' : match
    },
  )

  return out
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

/**
 * Комбинированная санитизация эталонного ответа: сначала скрывает ПДн, затем маскирует цены.
 */
export function sanitizeExampleReply(text: string): string {
  return sanitizeReplyPrices(sanitizeReplyPii(text))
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

    const rawClientQuestion = String(input.clientQuestion || '').trim().slice(0, 4000)
    const rawOperatorReply = String(input.operatorReply || '').trim().slice(0, 6000)
    if (!rawClientQuestion || !rawOperatorReply) {
      throw new Error('Нужны текст вопроса клиента и ответ оператора')
    }

    const clientQuestion = sanitizeReplyPii(rawClientQuestion)
    const operatorReply = sanitizeReplyPii(rawOperatorReply)
    const aiDraft = input.aiDraft ? sanitizeReplyPii(String(input.aiDraft).trim().slice(0, 6000)) : null
    const sanitizedReply = sanitizeExampleReply(rawOperatorReply)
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
        ? sanitizeExampleReply(patch.sanitizedReply.trim())
        : nextStatus === 'approved'
          ? sanitizeExampleReply(String(existing.sanitized_reply || ''))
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
    const clientQuestion = sanitizeReplyPii(String(input.clientQuestion || '').trim())
    const operatorReply = sanitizeReplyPii(String(input.operatorReply || '').trim())
    const sanitized = sanitizeExampleReply(operatorReply)

    const conflicts: AiReplyConflictItem[] = []

    // 1. Быстрые детерминированные проверки на нарушение регламента v2
    const violations = findPrintCorePolicyViolations(operatorReply, { mode: 'example' })
    for (const v of violations) {
      conflicts.push({
        targetId: v.id.startsWith('policy-v2-') ? v.id : 'policy-v2',
        targetDbId: null,
        targetTitle: v.title,
        severity: v.severity,
        reason: v.reason,
        suggestion: v.suggestion,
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
