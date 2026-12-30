import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../../middleware'
import { rateLimiter } from '../../middleware/rateLimiter'
import { getDb } from '../../db'
import { AiChatError, AiChatService } from './aiChatService'
import { AiReplyExamplesService } from './replyExamplesService'
import type { AiChatActor, AiClientDraftAttachment, AiClientDraftMessage } from './types'

const MAX_CLIENT_DRAFT_MESSAGES = 50
const MAX_CLIENT_DRAFT_MESSAGE_LEN = 4000
const MAX_CLIENT_DRAFT_ATTACHMENTS_PER_MSG = 4

export function parseClientDraftMessages(body: Record<string, unknown>): AiClientDraftMessage[] {
  if (body.messages !== undefined) {
    if (!Array.isArray(body.messages)) {
      throw new AiChatError(400, 'Поле messages должно быть массивом')
    }
    if (body.messages.length === 0) {
      throw new AiChatError(400, 'Массив messages не должен быть пустым')
    }
    if (body.messages.length > MAX_CLIENT_DRAFT_MESSAGES) {
      throw new AiChatError(400, `Слишком много сообщений в messages (максимум ${MAX_CLIENT_DRAFT_MESSAGES})`)
    }
    const parsed: AiClientDraftMessage[] = []
    for (let i = 0; i < body.messages.length; i++) {
      const item = body.messages[i]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new AiChatError(400, `Сообщение messages[${i}] должно быть объектом`)
      }
      const rec = item as Record<string, unknown>
      if (rec.role !== 'client' && rec.role !== 'operator') {
        throw new AiChatError(400, `Недопустимая роль в messages[${i}]: ожидается 'client' или 'operator'`)
      }
      let attachments: AiClientDraftAttachment[] | undefined
      if (rec.attachments !== undefined) {
        if (!Array.isArray(rec.attachments)) {
          throw new AiChatError(400, `Поле attachments в messages[${i}] должно быть массивом`)
        }
        if (rec.attachments.length > MAX_CLIENT_DRAFT_ATTACHMENTS_PER_MSG) {
          throw new AiChatError(400, `Слишком много вложений в messages[${i}] (максимум ${MAX_CLIENT_DRAFT_ATTACHMENTS_PER_MSG})`)
        }
        attachments = []
        for (let j = 0; j < rec.attachments.length; j++) {
          const att = rec.attachments[j]
          if (!att || typeof att !== 'object' || Array.isArray(att)) {
            throw new AiChatError(400, `Некорректное вложение messages[${i}].attachments[${j}]`)
          }
          const a = att as Record<string, unknown>
          if (typeof a.mimeType !== 'string' || !a.mimeType.trim() || typeof a.data !== 'string' || !a.data.trim()) {
            throw new AiChatError(400, `Вложение messages[${i}].attachments[${j}] должно содержать mimeType и data`)
          }
          attachments.push({ mimeType: a.mimeType.trim(), data: a.data.trim() })
        }
      }
      if (rec.text !== undefined && typeof rec.text !== 'string') {
        throw new AiChatError(400, `Поле text в messages[${i}] должно быть строкой`)
      }
      const text = typeof rec.text === 'string' ? rec.text.trim() : ''
      if (text.length > MAX_CLIENT_DRAFT_MESSAGE_LEN) {
        throw new AiChatError(400, `Текст в messages[${i}] слишком длинный (максимум ${MAX_CLIENT_DRAFT_MESSAGE_LEN} символов)`)
      }
      if (!text && (!attachments || attachments.length === 0)) {
        throw new AiChatError(400, `Сообщение messages[${i}] не должно быть пустым`)
      }
      parsed.push({
        role: rec.role,
        text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      })
    }
    return parsed
  }

  if (typeof body.text === 'string') {
    const text = body.text.trim()
    if (!text) {
      throw new AiChatError(400, 'Поле text не должно быть пустым')
    }
    if (text.length > MAX_CLIENT_DRAFT_MESSAGE_LEN) {
      throw new AiChatError(400, `Текст слишком длинный (максимум ${MAX_CLIENT_DRAFT_MESSAGE_LEN} символов)`)
    }
    return [{ role: 'client', text }]
  }

  throw new AiChatError(400, 'Нужно передать массив messages или text')
}

const router = Router()

const aiChatMessageLimit = rateLimiter.middleware({
  windowMs: 60 * 1000,
  max: 30,
  message: 'Слишком много сообщений в AI-чат, подождите минуту',
})

async function requireActor(req: AuthenticatedRequest): Promise<AiChatActor> {
  if (!req.user) throw new AiChatError(401, 'Нужна авторизация')
  if (req.user.role !== 'admin') {
    throw new AiChatError(403, 'AI Chat временно доступен только администраторам')
  }
  const db = await getDb()
  const row = await db.get<{ name?: string }>('SELECT name FROM users WHERE id = ?', [req.user.id])
  return {
    id: req.user.id,
    role: req.user.role || 'user',
    name: row?.name || 'Сотрудник',
  }
}

function parseSessionId(raw: string): number {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) {
    throw new AiChatError(400, 'Некорректный ID сессии')
  }
  return id
}

router.get('/status', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  res.json(AiChatService.getStatus(actor))
}))

router.get('/sessions', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const scope = req.query.scope === 'all' ? 'all' : 'mine'
  const items = await AiChatService.listSessions(actor, scope)
  res.json({ items })
}))

router.post('/sessions', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const title = typeof req.body?.title === 'string' ? req.body.title : undefined
  const session = await AiChatService.createSession(actor, title)
  res.status(201).json(session)
}))

router.get('/sessions/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const result = await AiChatService.getSession(actor, parseSessionId(req.params.id))
  res.json(result)
}))

router.delete('/sessions/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  await AiChatService.deleteSession(actor, parseSessionId(req.params.id))
  res.status(204).send()
}))

router.post('/sessions/:id/messages', aiChatMessageLimit, asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const result = await AiChatService.sendMessage(actor, parseSessionId(req.params.id), req.body?.text)
  res.status(202).json(result)
}))

router.post('/sessions/:id/cancel', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const result = await AiChatService.cancelGeneration(actor, parseSessionId(req.params.id))
  res.json(result)
}))

router.delete('/sessions/:id/messages/:messageId', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const sessionId = parseSessionId(req.params.id)
  const messageId = Number(req.params.messageId)
  if (!Number.isInteger(messageId) || messageId <= 0) {
    throw new AiChatError(400, 'Некорректный ID сообщения')
  }
  await AiChatService.deleteMessage(actor, sessionId, messageId)
  res.status(204).send()
}))

router.post('/client-draft', aiChatMessageLimit, asyncHandler(async (req: AuthenticatedRequest, res) => {
  await requireActor(req)
  const body = (req.body || {}) as Record<string, unknown>
  const messages = parseClientDraftMessages(body)
  const channel =
    body.channel === 'instagram' || body.channel === 'telegram' || body.channel === 'web'
      ? body.channel
      : undefined
  const clientName = typeof body.clientName === 'string' ? body.clientName.trim() : undefined
  const result = await AiChatService.generateClientDraft(messages, { channel, clientName })
  res.json(result)
}))

router.get('/reply-examples', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await requireActor(req)
  const status = typeof req.query.status === 'string' ? req.query.status : undefined
  res.json(await AiReplyExamplesService.listExamples(status))
}))

router.post('/reply-examples/check-conflicts', aiChatMessageLimit, asyncHandler(async (req: AuthenticatedRequest, res) => {
  await requireActor(req)
  const body = (req.body || {}) as Record<string, unknown>
  const clientQuestion = typeof body.clientQuestion === 'string' ? body.clientQuestion : ''
  const operatorReply = typeof body.operatorReply === 'string' ? body.operatorReply : ''
  if (!clientQuestion.trim() || !operatorReply.trim()) {
    throw new AiChatError(400, 'Нужны clientQuestion и operatorReply для проверки конфликтов')
  }
  const excludeId = body.excludeId != null ? Number(body.excludeId) || null : null
  const category = typeof body.category === 'string' ? body.category : undefined
  const result = await AiReplyExamplesService.checkConflicts({
    excludeId,
    clientQuestion,
    operatorReply,
    category,
  })
  res.json(result)
}))

router.post('/reply-examples', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const body = (req.body || {}) as Record<string, unknown>
  const clientQuestion = typeof body.clientQuestion === 'string' ? body.clientQuestion : ''
  const operatorReply = typeof body.operatorReply === 'string' ? body.operatorReply : ''
  if (!clientQuestion.trim() || !operatorReply.trim()) {
    throw new AiChatError(400, 'Нужны clientQuestion и operatorReply')
  }
  const status = body.status === 'approved' ? 'approved' : 'pending'
  const created = await AiReplyExamplesService.createExample({
    channel: typeof body.channel === 'string' ? body.channel : 'instagram',
    conversationId: body.conversationId != null ? Number(body.conversationId) || null : null,
    category: typeof body.category === 'string' ? body.category : 'Из чатов',
    tags: Array.isArray(body.tags) || typeof body.tags === 'string' ? (body.tags as string[] | string) : '',
    clientQuestion,
    aiDraft: typeof body.aiDraft === 'string' ? body.aiDraft : null,
    operatorReply,
    status,
    notes: typeof body.notes === 'string' ? body.notes : null,
    actorUserId: actor.id,
  })
  if (status === 'approved' && Array.isArray(body.replaceIds)) {
    for (const rawId of body.replaceIds) {
      const oldId = Number(rawId)
      if (Number.isInteger(oldId) && oldId > 0 && oldId !== created.id) {
        await AiReplyExamplesService.updateExample(oldId, { status: 'rejected' }, actor.id)
      }
    }
  }
  res.status(201).json(created)
}))

router.patch('/reply-examples/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await requireActor(req)
  const id = parseSessionId(req.params.id)
  const body = (req.body || {}) as Record<string, unknown>
  const nextStatus =
    body.status === 'pending' || body.status === 'approved' || body.status === 'rejected'
      ? body.status
      : undefined
  const updated = await AiReplyExamplesService.updateExample(
    id,
    {
      status: nextStatus,
      category: typeof body.category === 'string' ? body.category : undefined,
      tags: Array.isArray(body.tags) || typeof body.tags === 'string' ? (body.tags as string[] | string) : undefined,
      sanitizedReply: typeof body.sanitizedReply === 'string' ? body.sanitizedReply : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
    },
    actor.id,
  )
  if (!updated) throw new AiChatError(404, 'Эталон не найден')
  if (nextStatus === 'approved' && Array.isArray(body.replaceIds)) {
    for (const rawId of body.replaceIds) {
      const oldId = Number(rawId)
      if (Number.isInteger(oldId) && oldId > 0 && oldId !== id) {
        await AiReplyExamplesService.updateExample(oldId, { status: 'rejected' }, actor.id)
      }
    }
  }
  res.json(updated)
}))

router.delete('/reply-examples/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await requireActor(req)
  const id = parseSessionId(req.params.id)
  const ok = await AiReplyExamplesService.deleteExample(id)
  if (!ok) throw new AiChatError(404, 'Эталон не найден')
  res.status(204).send()
}))

export default router
