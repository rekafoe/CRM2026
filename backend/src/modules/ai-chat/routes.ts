import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../../middleware'
import { rateLimiter } from '../../middleware/rateLimiter'
import { getDb } from '../../db'
import { AiChatError, AiChatService } from './aiChatService'
import { AiReplyExamplesService } from './replyExamplesService'
import type { AiChatActor } from './types'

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
  const rawMessages = Array.isArray(req.body?.messages)
    ? req.body.messages
    : typeof req.body?.text === 'string' && req.body.text.trim()
      ? [{ role: 'client', text: req.body.text }]
      : []
  const channel =
    req.body?.channel === 'instagram' || req.body?.channel === 'telegram' || req.body?.channel === 'web'
      ? req.body.channel
      : undefined
  const clientName = typeof req.body?.clientName === 'string' ? req.body.clientName.trim() : undefined
  const result = await AiChatService.generateClientDraft(rawMessages, { channel, clientName })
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
