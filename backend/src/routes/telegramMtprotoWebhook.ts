import { Router } from 'express'
import multer from 'multer'
import { asyncHandler } from '../middleware'
import { SupportService } from '../modules/support/supportService'
import {
  getMtprotoInternalSecret,
  isMtprotoSecretValid,
} from '../modules/support/telegramMtprotoClient'
import {
  saveChatAttachmentBuffer,
  SUPPORT_CHAT_MAX_ATTACHMENT_BYTES,
} from '../modules/support/supportAttachments'
import { SupportError } from '../modules/support/supportErrors'

const router = Router()

const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SUPPORT_CHAT_MAX_ATTACHMENT_BYTES },
})

interface MtprotoEventBody {
  accountKey?: unknown
  accountLabel?: unknown
  chatId?: unknown
  text?: unknown
  direction?: unknown
  customerName?: unknown
  customerPhone?: unknown
  operatorName?: unknown
}

function checkMtprotoSecret(req: { header: (name: string) => string | undefined }, res: { status: (code: number) => { json: (body: unknown) => void } }): boolean {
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
 * Внутренний multipart webhook от tg-mtproto-worker для фото, документов и макетов.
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

    if (!accountKey || !chatId) {
      res.status(400).json({ message: 'accountKey and chatId are required' })
      return
    }
    if (!req.file) {
      res.status(400).json({ message: 'file is required' })
      return
    }

    const attachment = saveChatAttachmentBuffer(
      req.file.buffer,
      req.file.originalname,
      req.file.mimetype,
    )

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
      if (error instanceof SupportError) {
        res.status(error.status).json({ message: error.message })
        return
      }
      throw error
    }
  }),
)

export default router
