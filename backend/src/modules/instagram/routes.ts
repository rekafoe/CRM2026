import { Router } from 'express'
import { asyncHandler, AuthenticatedRequest } from '../../middleware'
import { getDb } from '../../config/database'
import { InstagramError, InstagramService } from './instagramService'

const router = Router()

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
    const body = (req.body || {}) as Record<string, unknown>
    res.status(201).json(
      await InstagramService.sendReply(parseId(String(req.params.id)), body.text, admin),
    )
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
