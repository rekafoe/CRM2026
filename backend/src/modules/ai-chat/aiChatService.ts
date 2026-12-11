import { getDb } from '../../db'
import { logger } from '../../utils/logger'
import { CRM_TOOL_DECLARATIONS, executeCrmTool } from './crmTools'
import type {
  AiChatActor,
  AiChatGenerationProgress,
  AiChatMessage,
  AiChatSession,
  AiChatStatus,
  AiChatToolTrace,
} from './types'

const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen'
const DEFAULT_THINKING_LEVEL = 'medium'
const FREE_TIER_FALLBACK_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']
const MAX_TOOL_ROUNDS = 8
const MAX_HISTORY_MESSAGES = 30
const MESSAGE_MAX_LEN = 8000
const GEMINI_FETCH_TIMEOUT_MS = 60_000
const MAX_GENERATION_AGE_MS = 3 * 60 * 1000

const TOOL_STEP_LABELS: Record<string, string> = {
  search_products: 'Ищу продукт в каталоге CRM...',
  get_product_schema: 'Загружаю параметры и материалы продукта...',
  list_price_types: 'Проверяю активные тарифы и сроки...',
  calculate_price_matrix: 'Считаю цены в калькуляторе CRM...',
  get_popular_order_configs: 'Анализирую похожие прошлые заказы...',
  search_knowledge_base: 'Ищу правила в базе знаний...',
}

const SYSTEM_INSTRUCTION = `Ты — встроенный AI-ассистент PrintCore CRM для менеджеров типографии.
Твоя задача — помогать менеджерам быстро консультироваться по продуктам, уточнять недостающие параметры заказа и делать точные просчёты цен по актуальным данным CRM.

Правила работы:
1. НИКОГДА не выдумывай цены, материалы, размеры или сроки из головы. Всегда используй инструменты CRM:
   - Сначала найди продукт через search_products.
   - Затем получи его актуальную схему через get_product_schema (чтобы знать точные size_id, type_id, material_id, варианты печати, отделки и активные типы цен).
   - Для расчёта цены вызывай calculate_price_matrix (он считает через официальный UnifiedPricingService сразу по всем типам цен).
   - При необходимости подсмотри популярные реальные заказы через get_popular_order_configs или регламенты через search_knowledge_base.
2. Если клиент/менеджер указал не все обязательные параметры (например, не указал размер, плотность бумаги, односторонняя/двусторонняя печать, нужна ли ламинация):
   - Задай короткий, структурированный список уточняющих вопросов (2–4 пункта).
   - Если запрос типа «по лучшей цене» и часть параметров понятна — можешь сразу предложить самый популярный/экономичный вариант по умолчанию или просчитать 1–2 базовых варианта и уточнить детали.
3. КРИТИЧЕСКИ ВАЖНО про резку стопой (cutting):
   - Для всех листовых изделий, которые режутся из печатного листа (визитки, листовки, флаеры, открытки, пригласительные, сертификаты, бирки, календарики, меню и т.п.), ВСЕГДА передавай "cutting": true в configuration для calculate_price_matrix (если только клиент явно не попросил «без резки» и в схеме для выбранного подтипа plotter_enabled !== true). Без этого флага резка стопой не включается и итоговая цена будет занижена относительно сайта и калькулятора CRM.
4. Когда делаешь просчёт, показывай результат компактно и наглядно:
   - Выбранная конфигурация (продукт, тираж, размер, материал, печать, отделка, резка).
   - Сравнение по доступным типам цен (название тарифа, срок в днях, итоговая сумма и цена за штуку).
   - Короткая расшифровка состава цены (печать, бумага/материал, отделка, резка), чтобы менеджер сразу видел, что включено.
   - Если в tier_prices видно, что при чуть большем тираже цена за штуку заметно выгоднее — коротко подскажи это.
5. Отвечай на русском языке, лаконично и по делу, в стиле опытного технолога/менеджера типографии.`

export class AiChatError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AiChatError'
  }
}

interface ActiveGenerationState {
  startedAt: number
  step: string
  abortController: AbortController
}

const activeGenerations = new Map<number, ActiveGenerationState>()
const recentGenerationErrors = new Map<number, { message: string; at: number }>()
const RECENT_ERROR_TTL_MS = 10 * 60 * 1000

function getActiveGeneration(sessionId: number): ActiveGenerationState | null {
  const state = activeGenerations.get(sessionId)
  if (!state) return null
  // Защита от вечного зависания: если задача старше 3 минут — принудительно сбрасываем
  if (Date.now() - state.startedAt > MAX_GENERATION_AGE_MS) {
    state.abortController.abort()
    activeGenerations.delete(sessionId)
    return null
  }
  return state
}

function isSessionGenerating(sessionId: number): boolean {
  return getActiveGeneration(sessionId) !== null
}

function getGenerationProgress(sessionId: number): AiChatGenerationProgress | null {
  const state = getActiveGeneration(sessionId)
  if (!state) return null
  return {
    step: state.step,
    startedAt: new Date(state.startedAt).toISOString(),
  }
}

function updateGenerationStep(sessionId: number, step: string): void {
  const state = activeGenerations.get(sessionId)
  if (state) state.step = step
}

function getRecentGenerationError(sessionId: number): string | null {
  const entry = recentGenerationErrors.get(sessionId)
  if (!entry) return null
  if (Date.now() - entry.at > RECENT_ERROR_TTL_MS) {
    recentGenerationErrors.delete(sessionId)
    return null
  }
  return entry.message
}

function getGeminiConfig(): { apiKey: string; model: string; thinkingLevel: string; baseUrl: string } {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim()
  const model = String(process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL
  const thinkingLevel = String(process.env.GEMINI_THINKING_LEVEL || DEFAULT_THINKING_LEVEL).trim().toLowerCase() || DEFAULT_THINKING_LEVEL
  const baseUrl = String(process.env.GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '')
  return { apiKey, model, thinkingLevel, baseUrl }
}

function mapSession(row: any, viewerUserId?: number): AiChatSession {
  const userId = Number(row.user_id)
  return {
    id: Number(row.id),
    userId,
    userName: row.user_name ? String(row.user_name) : undefined,
    isOwn: viewerUserId != null ? userId === viewerUserId : undefined,
    title: String(row.title || 'Новый чат'),
    model: String(row.model || DEFAULT_GEMINI_MODEL),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    messageCount: row.message_count != null ? Number(row.message_count) : undefined,
  }
}

function mapMessage(row: any): AiChatMessage {
  let toolCalls: AiChatToolTrace[] = []
  if (row.tool_calls_json) {
    try {
      const parsed = JSON.parse(row.tool_calls_json)
      if (Array.isArray(parsed)) toolCalls = parsed
    } catch {}
  }
  return {
    id: Number(row.id),
    sessionId: Number(row.session_id),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content || ''),
    toolCalls,
    model: row.model ? String(row.model) : null,
    createdAt: String(row.created_at),
  }
}

interface GeminiPart {
  text?: string
  thought?: boolean
  functionCall?: {
    name: string
    args?: Record<string, unknown>
  }
  functionResponse?: {
    name: string
    response: Record<string, unknown>
  }
}

interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

async function callGeminiGenerateContent(
  contents: GeminiContent[],
  cfg: { apiKey: string; model: string; thinkingLevel: string; baseUrl: string },
  parentSignal?: AbortSignal,
): Promise<{ parts: GeminiPart[]; usedModel: string }> {
  const candidates = [
    cfg.model,
    ...FREE_TIER_FALLBACK_MODELS.filter((m) => m !== cfg.model),
  ]

  let lastError: AiChatError | null = null

  for (const modelName of candidates) {
    if (parentSignal?.aborted) {
      throw new AiChatError(499, 'Запрос отменён пользователем')
    }
    const url = `${cfg.baseUrl}/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: 16384,
    }
    if (modelName.startsWith('gemini-4-')) {
      generationConfig.thinkingConfig = {
        thinkingLevel: cfg.thinkingLevel,
      }
    }

    const body: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: SYSTEM_INSTRUCTION }],
      },
      contents,
      tools: [
        {
          functionDeclarations: CRM_TOOL_DECLARATIONS,
        },
      ],
      generationConfig,
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), GEMINI_FETCH_TIMEOUT_MS)
    const onParentAbort = () => timeoutController.abort()
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: timeoutController.signal,
      })
    } catch (fetchErr: any) {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
      if (parentSignal?.aborted) {
        throw new AiChatError(499, 'Запрос отменён пользователем')
      }
      if (fetchErr?.name === 'AbortError') {
        throw new AiChatError(504, `Таймаут ответа Gemini API (${modelName}, >${Math.round(GEMINI_FETCH_TIMEOUT_MS / 1000)} сек). Попробуйте повторить запрос.`)
      }
      throw new AiChatError(502, `Сетевая ошибка Gemini API (${modelName}): ${fetchErr?.message || 'fetch failed'}`)
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
    }

    const rawText = await response.text()
    let data: any = null
    try {
      data = JSON.parse(rawText)
    } catch {
      // non-json error
    }

    if (response.ok) {
      const parts: GeminiPart[] = data?.candidates?.[0]?.content?.parts ?? []
      return { parts, usedModel: modelName }
    }

    const errMessage = data?.error?.message || rawText.slice(0, 300) || `HTTP ${response.status}`
    logger.warn('Gemini API request failed', { status: response.status, model: modelName, errMessage })
    lastError = new AiChatError(502, `Ошибка Gemini API (${modelName}): ${errMessage}`)

    const isQuotaOrNotFound =
      response.status === 429 ||
      response.status === 404 ||
      /limit:\s*0|quota exceeded|not found/i.test(errMessage)

    if (!isQuotaOrNotFound) {
      throw lastError
    }
  }

  throw lastError ?? new AiChatError(502, 'Не удалось получить ответ от Gemini API')
}

export class AiChatService {
  static getStatus(actor?: AiChatActor): AiChatStatus {
    const cfg = getGeminiConfig()
    return {
      configured: cfg.apiKey.length > 0,
      model: cfg.model,
      thinkingLevel: cfg.thinkingLevel,
      isAdmin: actor ? actor.role === 'admin' : false,
    }
  }

  static async listSessions(actor: AiChatActor, scope: 'mine' | 'all' = 'mine'): Promise<AiChatSession[]> {
    const db = await getDb()
    const showAll = scope === 'all' && actor.role === 'admin'
    const rows = showAll
      ? await db.all<any[]>(
          `SELECT s.*,
                  u.name AS user_name,
                  (SELECT COUNT(*) FROM ai_chat_messages m WHERE m.session_id = s.id) AS message_count
           FROM ai_chat_sessions s
           LEFT JOIN users u ON u.id = s.user_id
           ORDER BY s.updated_at DESC, s.id DESC
           LIMIT 100`,
        )
      : await db.all<any[]>(
          `SELECT s.*,
                  u.name AS user_name,
                  (SELECT COUNT(*) FROM ai_chat_messages m WHERE m.session_id = s.id) AS message_count
           FROM ai_chat_sessions s
           LEFT JOIN users u ON u.id = s.user_id
           WHERE s.user_id = ?
           ORDER BY s.updated_at DESC, s.id DESC
           LIMIT 50`,
          [actor.id],
        )
    return rows.map((row) => ({
      ...mapSession(row, actor.id),
      isGenerating: isSessionGenerating(Number(row.id)),
    }))
  }

  static async createSession(actor: AiChatActor, title?: string): Promise<AiChatSession> {
    const db = await getDb()
    const cfg = getGeminiConfig()
    const cleanTitle = String(title || '').trim().slice(0, 80) || 'Новый чат'
    const res = await db.run(
      `INSERT INTO ai_chat_sessions (user_id, title, model, created_at, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
      [actor.id, cleanTitle, cfg.model],
    )
    const row = await db.get<any>(
      `SELECT s.*, u.name AS user_name
       FROM ai_chat_sessions s
       LEFT JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
      [(res as any).lastID],
    )
    return mapSession(row, actor.id)
  }

  static async getSession(
    actor: AiChatActor,
    sessionId: number,
  ): Promise<{
    session: AiChatSession
    messages: AiChatMessage[]
    generating: boolean
    generation: AiChatGenerationProgress | null
    lastError: string | null
  }> {
    const db = await getDb()
    const row = actor.role === 'admin'
      ? await db.get<any>(
          `SELECT s.*, u.name AS user_name
           FROM ai_chat_sessions s
           LEFT JOIN users u ON u.id = s.user_id
           WHERE s.id = ?`,
          [sessionId],
        )
      : await db.get<any>(
          `SELECT s.*, u.name AS user_name
           FROM ai_chat_sessions s
           LEFT JOIN users u ON u.id = s.user_id
           WHERE s.id = ? AND s.user_id = ?`,
          [sessionId, actor.id],
        )
    if (!row) throw new AiChatError(404, 'Сессия AI-чата не найдена')

    const msgRows = await db.all<any[]>(
      'SELECT * FROM ai_chat_messages WHERE session_id = ? ORDER BY id ASC',
      [sessionId],
    )
    const generation = getGenerationProgress(sessionId)
    const generating = generation !== null
    return {
      session: { ...mapSession(row, actor.id), isGenerating: generating },
      messages: msgRows.map(mapMessage),
      generating,
      generation,
      lastError: generating ? null : getRecentGenerationError(sessionId),
    }
  }

  static async cancelGeneration(actor: AiChatActor, sessionId: number): Promise<{ cancelled: boolean }> {
    const db = await getDb()
    const row = await db.get<any>(
      'SELECT id FROM ai_chat_sessions WHERE id = ? AND user_id = ?',
      [sessionId, actor.id],
    )
    if (!row) throw new AiChatError(404, 'Сессия AI-чата не найдена')

    const state = activeGenerations.get(sessionId)
    if (!state) return { cancelled: false }
    state.abortController.abort()
    activeGenerations.delete(sessionId)
    recentGenerationErrors.delete(sessionId)
    return { cancelled: true }
  }

  static async deleteSession(actor: AiChatActor, sessionId: number): Promise<void> {
    const db = await getDb()
    const res = actor.role === 'admin'
      ? await db.run('DELETE FROM ai_chat_sessions WHERE id = ?', [sessionId])
      : await db.run(
          'DELETE FROM ai_chat_sessions WHERE id = ? AND user_id = ?',
          [sessionId, actor.id],
        )
    if (!res.changes) throw new AiChatError(404, 'Сессия AI-чата не найдена')
    const state = activeGenerations.get(sessionId)
    if (state) state.abortController.abort()
    activeGenerations.delete(sessionId)
    recentGenerationErrors.delete(sessionId)
  }

  static async deleteMessage(actor: AiChatActor, sessionId: number, messageId: number): Promise<void> {
    const db = await getDb()
    const sessionRow = actor.role === 'admin'
      ? await db.get<any>('SELECT id FROM ai_chat_sessions WHERE id = ?', [sessionId])
      : await db.get<any>(
          'SELECT id FROM ai_chat_sessions WHERE id = ? AND user_id = ?',
          [sessionId, actor.id],
        )
    if (!sessionRow) throw new AiChatError(404, 'Сессия AI-чата не найдена')

    const res = await db.run(
      `DELETE FROM ai_chat_messages WHERE id = ? AND session_id = ? AND model = 'error'`,
      [messageId, sessionId],
    )
    if (!res.changes) throw new AiChatError(404, 'Сообщение об ошибке не найдено')
  }

  private static async runBackgroundGeneration(
    sessionId: number,
    cfg: { apiKey: string; model: string; thinkingLevel: string; baseUrl: string },
    abortController: AbortController,
  ): Promise<void> {
    const toolTraces: AiChatToolTrace[] = []
    try {
      const db = await getDb()
      const historyRows = await db.all<any[]>(
        `SELECT role, content FROM ai_chat_messages
         WHERE session_id = ?
           AND COALESCE(model, '') != 'error'
         ORDER BY id DESC
         LIMIT ?`,
        [sessionId, MAX_HISTORY_MESSAGES],
      )
      historyRows.reverse()

      const contents: GeminiContent[] = historyRows.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content || '') }],
      }))

      let finalAssistantText = ''
      let usedModel = cfg.model

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        if (abortController.signal.aborted) return
        updateGenerationStep(
          sessionId,
          round === 0
            ? 'Анализирую запрос в Gemini...'
            : `Анализирую данные CRM и формирую ответ (шаг ${round + 1})...`,
        )

        const { parts, usedModel: roundModel } = await callGeminiGenerateContent(
          contents,
          cfg,
          abortController.signal,
        )
        usedModel = roundModel

        const functionCalls = parts.filter((p) => p.functionCall && p.functionCall.name)
        const visibleTextParts = parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text as string)

        if (functionCalls.length === 0) {
          finalAssistantText = visibleTextParts.join('\n').trim()
          break
        }

        contents.push({
          role: 'model',
          parts,
        })

        const functionResponses: GeminiPart[] = []
        for (const callPart of functionCalls) {
          if (abortController.signal.aborted) return
          const fc = callPart.functionCall!
          updateGenerationStep(sessionId, TOOL_STEP_LABELS[fc.name] || `Выполняю ${fc.name}...`)
          const executed = await executeCrmTool(fc.name, fc.args)
          toolTraces.push({
            name: fc.name,
            args: fc.args && typeof fc.args === 'object' ? fc.args : {},
            ok: executed.ok,
            summary: executed.summary,
          })
          functionResponses.push({
            functionResponse: {
              name: fc.name,
              response: { result: executed.result },
            },
          })
        }

        contents.push({
          role: 'user',
          parts: functionResponses,
        })
      }

      if (abortController.signal.aborted) return

      if (!finalAssistantText) {
        finalAssistantText = 'Не удалось сформировать ответ. Попробуйте уточнить запрос.'
      }

      // Проверяем, что сессию не удалили пока модель думала
      const stillExists = await db.get<{ id: number }>('SELECT id FROM ai_chat_sessions WHERE id = ?', [sessionId])
      if (!stillExists) return

      await db.run(
        `INSERT INTO ai_chat_messages (session_id, role, content, tool_calls_json, model, created_at)
         VALUES (?, 'assistant', ?, ?, ?, datetime('now'))`,
        [
          sessionId,
          finalAssistantText,
          toolTraces.length > 0 ? JSON.stringify(toolTraces) : null,
          usedModel.startsWith('gemini-4-') ? `${usedModel} (${cfg.thinkingLevel})` : usedModel,
        ],
      )
      await db.run(
        `UPDATE ai_chat_sessions SET updated_at = datetime('now'), model = ? WHERE id = ?`,
        [usedModel, sessionId],
      )
      recentGenerationErrors.delete(sessionId)
    } catch (err) {
      if (abortController.signal.aborted) return
      const message = err instanceof Error ? err.message : 'Ошибка при обращении к Gemini API'
      logger.error('Background AI chat generation failed', { sessionId, error: message })
      recentGenerationErrors.set(sessionId, { message, at: Date.now() })
      try {
        const db = await getDb()
        const stillExists = await db.get<{ id: number }>('SELECT id FROM ai_chat_sessions WHERE id = ?', [sessionId])
        if (stillExists) {
          await db.run(
            `INSERT INTO ai_chat_messages (session_id, role, content, tool_calls_json, model, created_at)
             VALUES (?, 'assistant', ?, ?, 'error', datetime('now'))`,
            [
              sessionId,
              message,
              toolTraces.length > 0 ? JSON.stringify(toolTraces) : null,
            ],
          )
          await db.run(
            `UPDATE ai_chat_sessions SET updated_at = datetime('now') WHERE id = ?`,
            [sessionId],
          )
        }
      } catch (persistErr) {
        logger.error('Failed to persist AI chat error message', { sessionId, error: persistErr })
      }
    } finally {
      if (activeGenerations.get(sessionId)?.abortController === abortController) {
        activeGenerations.delete(sessionId)
      }
    }
  }

  static async sendMessage(
    actor: AiChatActor,
    sessionId: number,
    rawText: unknown,
  ): Promise<{ session: AiChatSession; userMessage: AiChatMessage; generating: boolean }> {
    const text = String(rawText ?? '').trim()
    if (!text) throw new AiChatError(400, 'Введите сообщение')
    if (text.length > MESSAGE_MAX_LEN) {
      throw new AiChatError(400, `Сообщение слишком длинное (макс. ${MESSAGE_MAX_LEN} символов)`)
    }

    const cfg = getGeminiConfig()
    if (!cfg.apiKey) {
      throw new AiChatError(
        503,
        'GEMINI_API_KEY не настроен на сервере. Добавьте переменную GEMINI_API_KEY в backend/.env и перезапустите backend.',
      )
    }

    if (isSessionGenerating(sessionId)) {
      throw new AiChatError(409, 'Ассистент ещё готовит ответ в этом чате. Дождитесь завершения.')
    }

    const db = await getDb()
    const sessionRow = await db.get<any>(
      'SELECT * FROM ai_chat_sessions WHERE id = ? AND user_id = ?',
      [sessionId, actor.id],
    )
    if (!sessionRow) throw new AiChatError(404, 'Сессия AI-чата не найдена')

    const userInsert = await db.run(
      `INSERT INTO ai_chat_messages (session_id, role, content, created_at)
       VALUES (?, 'user', ?, datetime('now'))`,
      [sessionId, text],
    )
    const userMsgRow = await db.get<any>('SELECT * FROM ai_chat_messages WHERE id = ?', [(userInsert as any).lastID])

    // Автоматически задаём понятный заголовок по первому сообщению
    if (sessionRow.title === 'Новый чат') {
      const autoTitle = text.replace(/\s+/g, ' ').slice(0, 52)
      await db.run(
        `UPDATE ai_chat_sessions SET title = ?, updated_at = datetime('now') WHERE id = ?`,
        [autoTitle, sessionId],
      )
    } else {
      await db.run(`UPDATE ai_chat_sessions SET updated_at = datetime('now') WHERE id = ?`, [sessionId])
    }

    recentGenerationErrors.delete(sessionId)
    const abortController = new AbortController()
    const startedAt = Date.now()
    activeGenerations.set(sessionId, {
      startedAt,
      step: 'Анализирую запрос в Gemini...',
      abortController,
    })
    void this.runBackgroundGeneration(sessionId, cfg, abortController)

    const updatedSession = await db.get<any>(
      `SELECT s.*, u.name AS user_name
       FROM ai_chat_sessions s
       LEFT JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
      [sessionId],
    )

    return {
      session: { ...mapSession(updatedSession, actor.id), isGenerating: true },
      userMessage: mapMessage(userMsgRow),
      generating: true,
    }
  }
}
