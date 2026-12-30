import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../../middleware'
import { rateLimiter } from '../../middleware/rateLimiter'
import { getDb } from '../../config/database'
import { AiChatService } from '../ai-chat/aiChatService'
import { AiReplyExamplesService } from '../ai-chat/replyExamplesService'
import type { AiClientDraftAttachment, AiClientDraftMessage } from '../ai-chat/types'
import { logger } from '../../utils/logger'
import { canAccessInstagramChats, canUseAiDraft } from '../support/chatPermissions'
import { InstagramError, InstagramService } from './instagramService'

const router = Router()

const igAiDraftLimit = rateLimiter.middleware({
  windowMs: 60 * 1000,
  max: 20,
  message: 'Слишком много запросов на генерацию черновика AI, подождите минуту',
})

async function resolveActor(req: AuthenticatedRequest): Promise<{ id: number; name: string; role: string }> {
  if (!req.user) {
    throw new InstagramError(401, 'Нужна авторизация')
  }
  const db = await getDb()
  const row = await db.get<{ name: string }>('SELECT name FROM users WHERE id = ?', req.user.id)
  return {
    id: req.user.id,
    role: req.user.role || 'user',
    name: row?.name || 'Сотрудник',
  }
}

async function requireAdmin(req: AuthenticatedRequest): Promise<{ id: number; name: string; role: string }> {
  const actor = await resolveActor(req)
  if (actor.role !== 'admin') {
    throw new InstagramError(403, 'Настройка Instagram доступна только администраторам')
  }
  return actor
}

async function requireChatUser(req: AuthenticatedRequest): Promise<{ id: number; name: string; role: string }> {
  const actor = await resolveActor(req)
  if (!canAccessInstagramChats(actor.role)) {
    throw new InstagramError(403, 'Чаты Instagram недоступны для вашей роли')
  }
  return actor
}

async function requireAiDraftUser(req: AuthenticatedRequest): Promise<{ id: number; name: string; role: string }> {
  const actor = await resolveActor(req)
  if (!canAccessInstagramChats(actor.role) || !canUseAiDraft(actor.role)) {
    throw new InstagramError(403, 'AI-черновики недоступны для вашей роли')
  }
  return actor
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
    await requireChatUser(req)
    const unread = await InstagramService.getUnreadCount()
    res.json({ unread })
  }),
)

router.get(
  '/conversations',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireChatUser(req)
    const status = typeof req.query.status === 'string' ? req.query.status : 'open'
    const search = typeof req.query.search === 'string' ? req.query.search : ''
    res.json(await InstagramService.listConversations({ status, search }))
  }),
)

router.get(
  '/conversations/:id',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireChatUser(req)
    res.json(await InstagramService.getConversationDetail(parseId(String(req.params.id))))
  }),
)

router.post(
  '/conversations/:id/messages',
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = await requireChatUser(req)
    const conversationId = parseId(String(req.params.id))
    const body = (req.body || {}) as Record<string, unknown>
    const sent = await InstagramService.sendReply(conversationId, body.text, actor)

    // Если админ поправил AI-черновик перед отправкой — фиксируем правку в ai_reply_examples (pending)
    const aiDraftText = typeof body.aiDraftText === 'string' ? body.aiDraftText.trim() : ''
    const finalText = typeof body.text === 'string' ? body.text.trim() : ''
    if (actor.role === 'admin' && aiDraftText && finalText && aiDraftText !== finalText) {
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
            actorUserId: actor.id,
          })
        }
      } catch {
        // Не ломаем отправку сообщения при ошибке логирования фидбэка
      }
    }

    res.status(201).json(sent)
  }),
)

const AI_IMAGE_FETCH_TIMEOUT_MS = 6_000
const AI_MAX_IMAGE_BYTES = 4 * 1024 * 1024
const AI_MAX_IMAGES_PER_DRAFT = 4
const AI_VISUAL_ATTACHMENT_TYPES = new Set([
  'image',
  'ig_story',
  'story_reply',
  'story_mention',
  'share',
])

function isSafeMetaAttachmentUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

async function fetchAttachmentAsInlineData(
  url: string,
): Promise<AiClientDraftAttachment | null> {
  if (!url || !isSafeMetaAttachmentUrl(url)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AI_IMAGE_FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
    })
    if (!response.ok) return null
    const contentType = String(response.headers.get('content-type') || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    if (!contentType.startsWith('image/')) return null
    const contentLength = Number(response.headers.get('content-length') || '0')
    if (Number.isFinite(contentLength) && contentLength > AI_MAX_IMAGE_BYTES) return null

    const arrayBuffer = await response.arrayBuffer()
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > AI_MAX_IMAGE_BYTES) return null
    return {
      mimeType: contentType,
      data: Buffer.from(arrayBuffer).toString('base64'),
    }
  } catch (err: any) {
    logger.warn('Failed to fetch Instagram attachment for AI draft', {
      error: err?.message || String(err),
    })
    return null
  } finally {
    clearTimeout(timer)
  }
}

router.post(
  '/conversations/:id/ai-draft',
  igAiDraftLimit,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await requireAiDraftUser(req)
    const detail = await InstagramService.getConversationDetail(parseId(String(req.params.id)))

    // Скачиваем изображения из последних клиентских сообщений (лимит: до 4 картинок)
    const inlineByMsgIndex = new Map<number, AiClientDraftAttachment[]>()
    let remainingImages = AI_MAX_IMAGES_PER_DRAFT
    for (let i = detail.messages.length - 1; i >= 0 && remainingImages > 0; i--) {
      const m = detail.messages[i]
      if (m.direction !== 'in' || !Array.isArray(m.attachments) || m.attachments.length === 0) continue
      const fetched: AiClientDraftAttachment[] = []
      for (const att of m.attachments) {
        if (remainingImages <= 0) break
        if (!att?.url || !AI_VISUAL_ATTACHMENT_TYPES.has(String(att.type || '').toLowerCase())) continue
        const inline = await fetchAttachmentAsInlineData(att.url)
        if (inline) {
          fetched.push(inline)
          remainingImages -= 1
        }
      }
      if (fetched.length > 0) {
        inlineByMsgIndex.set(i, fetched)
      }
    }

    const history: AiClientDraftMessage[] = detail.messages
      .map((m, idx) => {
        const parts: string[] = []
        if (m.text?.trim()) parts.push(m.text.trim())
        const inlineAttachments = inlineByMsgIndex.get(idx)
        if (m.attachments && m.attachments.length > 0) {
          const labels = m.attachments.map((a) => a.title || a.type).join(', ')
          if (inlineAttachments && inlineAttachments.length > 0) {
            parts.push(`[Прикреплённое изображение/вложение: ${labels}]`)
          } else {
            parts.push(`[Вложение (${labels}) — содержимое недоступно для просмотра]`)
          }
        }
        return {
          role: m.direction === 'out' ? ('operator' as const) : ('client' as const),
          text: parts.join('\n'),
          ...(inlineAttachments && inlineAttachments.length > 0 ? { attachments: inlineAttachments } : {}),
        }
      })
      .filter((m) => m.text.length > 0 || (m.attachments && m.attachments.length > 0))

    if (history.length === 0) {
      throw new InstagramError(400, 'В диалоге нет текстовых сообщений или вложений для генерации черновика')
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
    await requireChatUser(req)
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
    await requireChatUser(req)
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
