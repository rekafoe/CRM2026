import { Router } from 'express'
import { asyncHandler } from '../middleware'
import { SupportService } from '../modules/support/supportService'
import {
  getMtprotoInternalSecret,
  isMtprotoSecretValid,
} from '../modules/support/telegramMtprotoClient'
import { SupportError } from '../modules/support/supportErrors'

const router = Router()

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

/**
 * POST /api/webhooks/telegram-mtproto/events
 * Внутренний webhook от сервиса tg-mtproto-worker на Railway.
 * Защищён заголовком X-Internal-Secret (TG_MTPROTO_INTERNAL_SECRET).
 */
router.post(
  '/events',
  asyncHandler(async (req, res) => {
    if (!getMtprotoInternalSecret()) {
      res.status(503).json({ message: 'TG_MTPROTO_INTERNAL_SECRET is not configured' })
      return
    }

    const provided = req.header('X-Internal-Secret') || req.header('x-internal-secret')
    if (!isMtprotoSecretValid(provided)) {
      res.status(401).json({ message: 'Unauthorized' })
      return
    }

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

export default router
