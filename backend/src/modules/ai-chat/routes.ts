import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../../middleware'
import { rateLimiter } from '../../middleware/rateLimiter'
import { getDb } from '../../db'
import { AiChatError, AiChatService } from './aiChatService'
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

export default router
