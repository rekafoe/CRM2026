import { Router } from 'express'
import fs from 'fs'
import multer from 'multer'
import { asyncHandler, AuthenticatedRequest } from '../middleware'
import { rateLimiter } from '../middleware/rateLimiter'
import { getDb } from '../config/database'
import { AiChatService } from '../modules/ai-chat/aiChatService'
import { AiReplyExamplesService } from '../modules/ai-chat/replyExamplesService'
import type { AiClientDraftMessage } from '../modules/ai-chat/types'
import { SupportError } from '../modules/support/supportErrors'
import { assertOperatorRole, StaffActor, SupportService } from '../modules/support/supportService'
import {
  resolveChatAttachmentPath,
  saveChatAttachmentBuffer,
  SUPPORT_CHAT_MAX_ATTACHMENT_BYTES,
} from '../modules/support/supportAttachments'

const router = Router()

const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SUPPORT_CHAT_MAX_ATTACHMENT_BYTES },
})

const supportAiDraftLimit = rateLimiter.middleware({
  windowMs: 60 * 1000,
  max: 20,
  message: 'Слишком много запросов на генерацию черновика AI, подождите минуту',
})

function publicId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value || '')) {
    throw new SupportError(404, 'Чат не найден')
  }
  return value
}

function record(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new SupportError(400, 'Некорректный запрос')
  }
  return body as Record<string, unknown>
}

async function staff(req: AuthenticatedRequest): Promise<StaffActor> {
  if (!req.user) throw new SupportError(401, 'Нужна авторизация')
  assertOperatorRole(req.user.role || 'user')
  const db = await getDb()
  const row = await db.get<{ name: string }>('SELECT name FROM users WHERE id = ?', req.user.id)
  return {
    id: req.user.id,
    role: req.user.role || 'user',
    name: row?.name || 'Сотрудник',
  }
}

router.get('/attention', asyncHandler(async (req: AuthenticatedRequest, res) => {
  res.json(await SupportService.countAttention(await staff(req)))
}))

router.get('/staff', asyncHandler(async (req: AuthenticatedRequest, res) => {
  res.json(await SupportService.listStaff(await staff(req)))
}))

router.post('/staff', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const body = record(req.body)
  res.status(201).json(await SupportService.openStaffThread(await staff(req), body.userId))
}))

router.get('/conversations', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  res.json(await SupportService.listForOperator(actor, req.query.filter || 'open', req.query.channel))
}))

router.get('/conversations/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  res.json(await SupportService.getForOperator(actor, publicId(String(req.params.id))))
}))

router.post('/conversations/:id/claim', asyncHandler(async (req: AuthenticatedRequest, res) => {
  res.json(await SupportService.claim(await staff(req), publicId(String(req.params.id))))
}))

router.post('/conversations/:id/transfer', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const body = record(req.body)
  res.json(await SupportService.transfer(await staff(req), publicId(String(req.params.id)), body.userId))
}))

router.post('/conversations/:id/release', asyncHandler(async (req: AuthenticatedRequest, res) => {
  res.json(await SupportService.release(await staff(req), publicId(String(req.params.id))))
}))

router.post('/conversations/:id/close', asyncHandler(async (req: AuthenticatedRequest, res) => {
  res.json(await SupportService.close(await staff(req), publicId(String(req.params.id))))
}))

router.get('/attachments/:filename', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await staff(req)
  const filePath = resolveChatAttachmentPath(String(req.params.filename || ''))
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ message: 'Файл не найден' })
    return
  }
  const db = await getDb()
  const row = await db.get<{ attachment_name: string | null; attachment_mime: string | null }>(
    `SELECT attachment_name, attachment_mime FROM support_messages WHERE attachment_file = ? LIMIT 1`,
    String(req.params.filename),
  ).catch(() => undefined)
  const mime = row?.attachment_mime || 'application/octet-stream'
  res.setHeader('Content-Type', mime)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const isInline = mime.startsWith('image/')
  const safeName = encodeURIComponent(row?.attachment_name || String(req.params.filename))
  res.setHeader(
    'Content-Disposition',
    `${isInline ? 'inline' : 'attachment'}; filename*=UTF-8''${safeName}`,
  )
  res.sendFile(filePath)
}))

router.post(
  '/conversations/:id/attachments',
  attachmentUpload.single('file'),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = await staff(req)
    const conversationPublicId = publicId(String(req.params.id))
    if (!req.file) {
      throw new SupportError(400, 'Выберите файл для отправки')
    }
    const attachment = saveChatAttachmentBuffer(
      req.file.buffer,
      req.file.originalname,
      req.file.mimetype,
    )
    const body = (req.body || {}) as Record<string, unknown>
    const sent = await SupportService.addOperatorMessage(
      actor,
      conversationPublicId,
      body.text ?? '',
      attachment,
    )
    res.json(sent)
  }),
)

router.post('/conversations/:id/messages', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  const conversationPublicId = publicId(String(req.params.id))
  const body = record(req.body)
  const sent = await SupportService.addOperatorMessage(
    actor,
    conversationPublicId,
    body.text,
  )

  // Если админ поправил AI-черновик перед отправкой — фиксируем правку в ai_reply_examples (pending)
  const aiDraftText = typeof body.aiDraftText === 'string' ? body.aiDraftText.trim() : ''
  const finalText = typeof body.text === 'string' ? body.text.trim() : ''
  if (
    actor.role === 'admin' &&
    sent.conversation.channel !== 'staff' &&
    aiDraftText &&
    finalText &&
    aiDraftText !== finalText
  ) {
    try {
      const detail = await SupportService.getForOperator(actor, conversationPublicId)
      const lastClientMsg = [...detail.messages].reverse().find((m) => m.direction === 'in' && m.text?.trim())
      if (lastClientMsg?.text?.trim()) {
        await AiReplyExamplesService.createExample({
          channel: sent.conversation.channel === 'telegram' ? 'telegram' : 'web',
          conversationId: null,
          category: 'Правка оператора',
          clientQuestion: lastClientMsg.text.trim(),
          aiDraft: aiDraftText,
          operatorReply: finalText,
          status: 'pending',
          notes: 'Автоматически зафиксировано при правке AI-черновика перед отправкой (чат сайта)',
          actorUserId: actor.id,
        })
      }
    } catch {
      // Не ломаем отправку сообщения при ошибке логирования фидбэка
    }
  }

  res.status(201).json(sent)
}))

router.post('/conversations/:id/ai-draft', supportAiDraftLimit, asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  if (actor.role !== 'admin') {
    throw new SupportError(403, 'AI-помощник доступен только администраторам')
  }
  const detail = await SupportService.getForOperator(actor, publicId(String(req.params.id)))
  if (detail.conversation.channel === 'staff') {
    throw new SupportError(400, 'AI-черновик доступен только для клиентских чатов')
  }
  const history: AiClientDraftMessage[] = detail.messages
    .map((m) => ({
      role: m.direction === 'out' ? ('operator' as const) : ('client' as const),
      text: (m.text || '').trim(),
    }))
    .filter((m) => m.text.length > 0)

  if (history.length === 0) {
    throw new SupportError(400, 'В диалоге нет текстовых сообщений для генерации черновика')
  }

  const channel = detail.conversation.channel === 'telegram' ? 'telegram' : 'web'
  const clientName = detail.conversation.customerName || undefined
  const result = await AiChatService.generateClientDraft(history, {
    channel,
    clientName,
  })
  res.json(result)
}))

router.get('/operators', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await staff(req)
  res.json(await SupportService.listOperators())
}))

router.get('/scripts', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await staff(req)
  res.json(await SupportService.listScripts())
}))

router.post('/scripts', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await staff(req)
  const body = record(req.body)
  res.status(201).json(await SupportService.createScript({ title: body.title, body: body.body }))
}))

router.patch('/scripts/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await staff(req)
  const body = record(req.body)
  res.json(await SupportService.updateScript(req.params.id, { title: body.title, body: body.body }))
}))

router.delete('/scripts/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  await staff(req)
  res.json(await SupportService.hideScript(req.params.id))
}))

export default router
