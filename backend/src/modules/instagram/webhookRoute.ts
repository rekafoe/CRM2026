import { Request, Response, Router } from 'express'
import { asyncHandler } from '../../middleware'
import { logger } from '../../utils/logger'
import { InstagramService } from './instagramService'
import { MetaWebhookPayload } from './types'

const router = Router()

// GET /api/webhooks/instagram — верификация Webhook со стороны Meta
router.get('/', (req: Request, res: Response) => {
  const challenge = InstagramService.verifyWebhookChallenge(
    req.query['hub.mode'],
    req.query['hub.verify_token'],
    req.query['hub.challenge'],
  )
  if (challenge !== null) {
    logger.info('Instagram webhook verified successfully')
    res.status(200).type('text/plain').send(challenge)
    return
  }
  logger.warn('Instagram webhook verification failed', {
    mode: req.query['hub.mode'],
  })
  res.status(403).send('Forbidden')
})

// POST /api/webhooks/instagram — входящие события Direct от Meta
router.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody
    const signature = req.get('x-hub-signature-256')

    if (!InstagramService.verifySignature(rawBody, signature)) {
      logger.warn('Instagram webhook rejected: invalid X-Hub-Signature-256')
      res.status(403).json({ error: 'Invalid signature' })
      return
    }

    const payload = (req.body || {}) as MetaWebhookPayload
    const result = await InstagramService.handleWebhookPayload(payload)
    logger.info('Instagram webhook processed', {
      object: payload?.object,
      processed: result.processed,
    })
    res.status(200).json({ status: 'EVENT_RECEIVED', processed: result.processed })
  }),
)

export default router
