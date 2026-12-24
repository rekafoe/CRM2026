import { Router } from 'express'
import { asyncHandler } from '../middleware'
import { SupportService } from '../modules/support/supportService'
import {
  getMtprotoInternalSecret,
  isMtprotoSecretValid,
} from '../modules/support/telegramMtprotoClient'
import {
  attachmentFromMulterFile,
  createChatAttachmentMulter,
  safeUnlinkChatAttachment,
} from '../modules/support/supportAttachments'
import { SupportError } from '../modules/support/supportErrors'

const router = Router()

const mediaUpload = createChatAttachmentMulter()

interface MtprotoEventBody {
  accountKey?: unknown
  accountLabel?: unknown
  chatId?: unknown
  text?: unknown
  direction?: unknown
  customerName?: unknown
  customerPhone?: unknown
  operatorName?: unknown
  createdAt?: unknown
  silent?: unknown
}

function checkMtprotoSecret(
  req: { header: (name: string) => string | undefined },
  res: { status: (code: number) => { json: (body: unknown) => void } },
): boolean {
  if (!getMtprotoInternalSecret()) {
    res.status(503).json({ message: 'TG_MTPROTO_INTERNAL_SECRET is not configured' })
    return false
  }
  const provided = req.header('X-Internal-Secret') || req.header('x-internal-secret')
  if (!isMtprotoSecretValid(provided)) {
    res.status(401).json({ message: 'Unauthorized' })
    return false
  }
  return true
}

/**
 * POST /api/webhooks/telegram-mtproto/events
 * Внутренний webhook от сервиса tg-mtproto-worker на Railway (текстовые сообщения).
 */
router.post(
  '/events',
  asyncHandler(async (req, res) => {
    if (!checkMtprotoSecret(req, res)) return

    const body = (req.body || {}) as MtprotoEventBody
    const accountKey = typeof body.accountKey === 'string' ? body.accountKey.trim() : ''
    const chatId = body.chatId != null ? String(body.chatId).trim() : ''

    if (!accountKey) {
      res.status(400).json({ message: 'accountKey is required' })
      return
    }
    if (!chatId) {
      res.status(400).json({ message: 'chatId is required' })
      return
    }

    try {
      const result = await SupportService.ingestTelegramChat(chatId, body.text, {
        accountKey,
        accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel : null,
        customerName: typeof body.customerName === 'string' ? body.customerName : null,
        customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : null,
        direction: body.direction === 'out' ? 'out' : 'in',
        operatorName: typeof body.operatorName === 'string' ? body.operatorName : null,
        createdAt: typeof body.createdAt === 'string' ? body.createdAt : null,
        silent: body.silent === true,
      })

      res.json({ ok: true, ...result })
    } catch (error) {
      if (error instanceof SupportError) {
        res.status(error.status).json({ message: error.message })
        return
      }
      throw error
    }
  }),
)

/**
 * POST /api/webhooks/telegram-mtproto/events/media
 * Внутренний multipart webhook от tg-mtproto-worker (пишет напрямую на диск через diskStorage).
 */
router.post(
  '/events/media',
  asyncHandler(async (req, res, next) => {
    if (!checkMtprotoSecret(req, res)) return
    next()
  }),
  mediaUpload.single('file'),
  asyncHandler(async (req, res) => {
    const body = (req.body || {}) as MtprotoEventBody
    const accountKey = typeof body.accountKey === 'string' ? body.accountKey.trim() : ''
    const chatId = body.chatId != null ? String(body.chatId).trim() : ''

    if (!req.file) {
      res.status(400).json({ message: 'file is required' })
      return
    }
    if (!accountKey || !chatId) {
      safeUnlinkChatAttachment(req.file.path)
      res.status(400).json({ message: 'accountKey and chatId are required' })
      return
    }

    const attachment = attachmentFromMulterFile(req.file)

    try {
      const result = await SupportService.ingestTelegramChat(chatId, body.text ?? '', {
        accountKey,
        accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel : null,
        customerName: typeof body.customerName === 'string' ? body.customerName : null,
        customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : null,
        direction: body.direction === 'out' ? 'out' : 'in',
        operatorName: typeof body.operatorName === 'string' ? body.operatorName : null,
        attachment,
      })

      res.json({ ok: true, ...result })
    } catch (error) {
      safeUnlinkChatAttachment(req.file.path)
      if (error instanceof SupportError) {
        res.status(error.status).json({ message: error.message })
        return
      }
      throw error
    }
  }),
)

/**
 * POST /api/webhooks/telegram-mtproto/events/avatar
 * Сохраняет миниатюру аватара клиента Telegram и привязывает к support_conversations.
 */
router.post(
  '/events/avatar',
  asyncHandler(async (req, res, next) => {
    if (!checkMtprotoSecret(req, res)) return
    next()
  }),
  mediaUpload.single('file'),
  asyncHandler(async (req, res) => {
    const body = (req.body || {}) as MtprotoEventBody
    const accountKey = typeof body.accountKey === 'string' ? body.accountKey.trim() : ''
    const chatId = body.chatId != null ? String(body.chatId).trim() : ''

    if (!req.file) {
      res.status(400).json({ message: 'file is required' })
      return
    }
    if (!accountKey || !chatId) {
      safeUnlinkChatAttachment(req.file.path)
      res.status(400).json({ message: 'accountKey and chatId are required' })
      return
    }

    const attachment = attachmentFromMulterFile(req.file)
    try {
      const updated = await SupportService.saveTelegramAvatar(accountKey, chatId, attachment.storedName)
      if (!updated) {
        safeUnlinkChatAttachment(req.file.path)
      }
      res.json({ ok: true, updated })
    } catch (error) {
      safeUnlinkChatAttachment(req.file.path)
      if (error instanceof SupportError) {
        res.status(error.status).json({ message: error.message })
        return
      }
      throw error
    }
  }),
)

export default router
