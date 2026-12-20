import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../../middleware'
import { rateLimiter } from '../../middleware/rateLimiter'
import { getDb } from '../../config/database'
import { AiChatService } from '../ai-chat/aiChatService'
import { AiReplyExamplesService } from '../ai-chat/replyExamplesService'
import type { AiClientDraftMessage } from '../ai-chat/types'
import { InstagramError, InstagramService } from './instagramService'

const router = Router()

const igAiDraftLimit = rateLimiter.middleware({
  windowMs: 60 * 1000,
  max: 20,
  message: 'Слишком много запросов на генерацию черновика AI, подождите минуту',
})

async function requireAdmin(req: AuthenticatedRequest): Promise<{ id: number; name: string }> {
  if (!req.user) {
    throw new InstagramError(401, 'Нужна авторизация')
  }
  if (req.user.role !== 'admin') {
    throw new InstagramError(403, 'Раздел Instagram доступен только администраторам')
  }
  const db = await getDb()
  const row = await db.get<{ name: string }>('SELECT name FROM users WHERE id = ?', req.user.id)
  return {
    id: req.user.id,
    name: row?.name || 'Администратор',
  }
}

function parseId(raw: string): number {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) {
    throw new InstagramError(400, 'Некорректный ID диалога')
  }
  return id
}

router.get(
  '/status',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    res.json(InstagramService.getConfigStatus())
  }),
)

router.get(
  '/unread-count',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    const unread = await InstagramService.getUnreadCount()
    res.json({ unread })
  }),
)

router.get(
  '/conversations',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    const status = typeof req.query.status === 'string' ? req.query.status : 'open'
    const search = typeof req.query.search === 'string' ? req.query.search : ''
    res.json(await InstagramService.listConversations({ status, search }))
  }),
)

router.get(
  '/conversations/:id',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    res.json(await InstagramService.getConversationDetail(parseId(String(req.params.id))))
  }),
)

router.post(
  '/conversations/:id/messages',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const admin = await requireAdmin(req)
    const conversationId = parseId(String(req.params.id))
    const body = (req.body || {}) as Record<string, unknown>
    const sent = await InstagramService.sendReply(conversationId, body.text, admin)

    // Если оператор поправил AI-черновик перед отправкой — фиксируем правку в ai_reply_examples (pending)
    const aiDraftText = typeof body.aiDraftText === 'string' ? body.aiDraftText.trim() : ''
    const finalText = typeof body.text === 'string' ? body.text.trim() : ''
    if (aiDraftText && finalText && aiDraftText !== finalText) {
      try {
        const detail = await InstagramService.getConversationDetail(conversationId)
        const lastClientMsg = [...detail.messages].reverse().find((m) => m.direction === 'in' && m.text?.trim())
        if (lastClientMsg?.text?.trim()) {
          await AiReplyExamplesService.createExample({
            channel: 'instagram',
            conversationId,
            category: 'Правка оператора',
            clientQuestion: lastClientMsg.text.trim(),
            aiDraft: aiDraftText,
            operatorReply: finalText,
            status: 'pending',
            notes: 'Автоматически зафиксировано при правке AI-черновика перед отправкой',
            actorUserId: admin.id,
          })
        }
      } catch {
        // Не ломаем отправку сообщения при ошибке логирования фидбэка
      }
    }

    res.status(201).json(sent)
  }),
)

router.post(
  '/conversations/:id/ai-draft',
  igAiDraftLimit,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    const detail = await InstagramService.getConversationDetail(parseId(String(req.params.id)))
    const history: AiClientDraftMessage[] = detail.messages
      .map((m) => {
        const parts: string[] = []
        if (m.text?.trim()) parts.push(m.text.trim())
        if (m.attachments && m.attachments.length > 0 && parts.length === 0) {
          parts.push(`[Вложение: ${m.attachments.map((a) => a.title || a.type).join(', ')}]`)
        }
        return {
          role: m.direction === 'out' ? ('operator' as const) : ('client' as const),
          text: parts.join('\n'),
        }
      })
      .filter((m) => m.text.length > 0)

    if (history.length === 0) {
      throw new InstagramError(400, 'В диалоге нет текстовых сообщений для генерации черновика')
    }

    const clientName = detail.conversation.fullName || detail.conversation.username || undefined
    const result = await AiChatService.generateClientDraft(history, {
      channel: 'instagram',
      clientName,
    })
    res.json(result)
  }),
)

router.post(
  '/conversations/:id/archive',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    const conversation = await InstagramService.setConversationStatus(
      parseId(String(req.params.id)),
      'archived',
    )
    res.json({ conversation })
  }),
)

router.post(
  '/conversations/:id/reopen',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    const conversation = await InstagramService.setConversationStatus(
      parseId(String(req.params.id)),
      'open',
    )
    res.json({ conversation })
  }),
)

// Тестовая имитация входящего сообщения (только для админов)
router.post(
  '/test-incoming',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAdmin(req)
    const body = (req.body || {}) as Record<string, unknown>
    const result = await InstagramService.simulateIncomingMessage({
      igUserId: typeof body.igUserId === 'string' ? body.igUserId : undefined,
      username: typeof body.username === 'string' ? body.username : undefined,
      fullName: typeof body.fullName === 'string' ? body.fullName : undefined,
      text: typeof body.text === 'string' ? body.text : '',
    })
    res.status(201).json(result)
  }),
)

export default router
