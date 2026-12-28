import { Router } from 'express'
import fs from 'fs'
import { asyncHandler, AuthenticatedRequest } from '../middleware'
import { rateLimiter } from '../middleware/rateLimiter'
import { getDb } from '../config/database'
import { AiChatService } from '../modules/ai-chat/aiChatService'
import { AiReplyExamplesService } from '../modules/ai-chat/replyExamplesService'
import type { AiClientDraftAttachment, AiClientDraftMessage } from '../modules/ai-chat/types'
import { SupportError } from '../modules/support/supportErrors'
import { assertOperatorRole, StaffActor, SupportService } from '../modules/support/supportService'
import {
  attachmentFromMulterFile,
  cleanupOldChatAttachments,
  createChatAttachmentMulter,
  getChatAttachmentsDiskStats,
  resolveChatAttachmentPath,
  safeUnlinkChatAttachment,
  signChatAttachmentToken,
  verifyChatAttachmentToken,
} from '../modules/support/supportAttachments'
import {
  signSupportStreamToken,
  subscribeSupportChatEvents,
  verifySupportStreamToken,
} from '../modules/support/supportEvents'
import { canAccessTelegramChats, canUseAiDraft } from '../modules/support/chatPermissions'

const router = Router()

const attachmentUpload = createChatAttachmentMulter()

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

router.get('/telegram-accounts', asyncHandler(async (req: AuthenticatedRequest, res) => {
  res.json(await SupportService.listTelegramAccounts(await staff(req)))
}))

router.get('/stream/token', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  res.json({ token: signSupportStreamToken(actor.id, actor.role) })
}))

router.get('/stream', (req, res) => {
  const payload = verifySupportStreamToken(req.query.token)
  if (!payload || payload.role === 'viewer') {
    res.status(401).json({ message: 'Unauthorized' })
    return
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`)

  const unsubscribe = subscribeSupportChatEvents((event) => {
    if (event.channel === 'telegram' && !canAccessTelegramChats(payload.role)) return
    if (event.channel === 'staff' && !event.staffIds?.includes(payload.userId)) return
    res.write(`event: chat\ndata: ${JSON.stringify(event)}\n\n`)
  })

  const heartbeat = setInterval(() => {
    res.write(': ping\n\n')
  }, 25_000)

  req.on('close', () => {
    clearInterval(heartbeat)
    unsubscribe()
  })
})

router.get('/attachments-stats', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  if (actor.role !== 'admin') {
    throw new SupportError(403, 'Статистика хранилища доступна только администраторам')
  }
  res.json(await getChatAttachmentsDiskStats())
}))

router.post('/attachments-cleanup', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  if (actor.role !== 'admin') {
    throw new SupportError(403, 'Очистка хранилища доступна только администраторам')
  }
  const body = record(req.body)
  const retentionDays = body.retentionDays != null ? Number(body.retentionDays) : undefined
  res.json(await cleanupOldChatAttachments(retentionDays))
}))

router.get('/conversations', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  res.json(
    await SupportService.listForOperator(
      actor,
      req.query.filter || 'open',
      req.query.channel,
      req.query.accountKey,
      req.query.q,
      { limit: req.query.limit, offset: req.query.offset },
    ),
  )
}))

router.post('/conversations/:id/notes', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  const body = record(req.body)
  res.status(201).json(
    await SupportService.addInternalNote(actor, publicId(String(req.params.id)), body.text),
  )
}))

router.get('/conversations/:id', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  res.json(
    await SupportService.getForOperator(actor, publicId(String(req.params.id)), {
      beforeId: req.query.beforeId,
      limit: req.query.limit,
    }),
  )
}))

router.post('/conversations/:id/claim', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const body = record(req.body)
  res.json(
    await SupportService.claim(
      await staff(req),
      publicId(String(req.params.id)),
      { takeOver: body.takeOver === true },
    ),
  )
}))

router.post('/conversations/:id/presence', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const body = record(req.body)
  res.json(
    await SupportService.updatePresence(await staff(req), publicId(String(req.params.id)), {
      active: body.active !== false,
      typing: body.typing === true,
    }),
  )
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

async function loadAttachmentMeta(storedName: string) {
  const db = await getDb()
  return db.get<{
    attachment_name: string | null
    attachment_mime: string | null
    channel: string | null
  }>(
    `SELECT m.attachment_name, m.attachment_mime, c.channel
     FROM support_messages m
     LEFT JOIN support_conversations c ON c.id = m.conversation_id
     WHERE m.attachment_file = ?
     LIMIT 1`,
    storedName,
  ).catch(() => undefined)
}

function sendAttachmentFile(
  res: {
    setHeader: (name: string, value: string) => void
    removeHeader?: (name: string) => void
    sendFile: (filePath: string) => void
  },
  filePath: string,
  meta: { attachment_name: string | null; attachment_mime: string | null } | undefined,
  storedName: string,
  forceAttachment = false,
) {
  let mime = (meta?.attachment_mime || 'application/octet-stream').split(';')[0].trim().toLowerCase()
  if (mime === 'audio/x-opus+ogg' || mime === 'audio/opus') {
    mime = 'audio/ogg'
  } else if (mime === 'application/octet-stream' && /\.(ogg|oga|opus)$/i.test(meta?.attachment_name || storedName)) {
    mime = 'audio/ogg'
  } else if (mime === 'application/octet-stream' && /\.pdf$/i.test(meta?.attachment_name || storedName)) {
    mime = 'application/pdf'
  }
  res.setHeader('Content-Type', mime)
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const isInline =
    !forceAttachment &&
    (mime.startsWith('image/') ||
      mime.startsWith('audio/') ||
      mime.startsWith('video/') ||
      mime === 'application/pdf')
  if (isInline && mime === 'application/pdf' && typeof res.removeHeader === 'function') {
    res.removeHeader('X-Frame-Options')
  }
  const safeName = encodeURIComponent(meta?.attachment_name || storedName)
  res.setHeader(
    'Content-Disposition',
    `${isInline ? 'inline' : 'attachment'}; filename*=UTF-8''${safeName}`,
  )
  res.sendFile(filePath)
}

router.get('/attachments/:filename/link', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  const storedName = String(req.params.filename || '')
  const filePath = resolveChatAttachmentPath(storedName)
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ message: 'Файл не найден' })
    return
  }
  const meta = await loadAttachmentMeta(storedName)
  if (meta?.channel === 'telegram' && !canAccessTelegramChats(actor.role)) {
    res.status(403).json({ message: 'Файлы Telegram недоступны для вашей роли' })
    return
  }
  const token = signChatAttachmentToken(storedName)
  res.json({
    url: `/api/chats/attachments/${encodeURIComponent(storedName)}/download?token=${encodeURIComponent(token)}`,
    expiresInSec: 600,
  })
}))

router.get('/attachments/:filename/download', asyncHandler(async (req, res) => {
  const storedName = String(req.params.filename || '')
  if (!verifyChatAttachmentToken(storedName, req.query.token)) {
    res.status(403).json({ message: 'Ссылка на скачивание недействительна или истекла' })
    return
  }
  const filePath = resolveChatAttachmentPath(storedName)
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ message: 'Файл не найден' })
    return
  }
  const meta = await loadAttachmentMeta(storedName)
  const inline = req.query.inline === '1'
  sendAttachmentFile(res, filePath, meta, storedName, !inline)
}))

router.get('/avatars/:filename', asyncHandler(async (req, res) => {
  const storedName = String(req.params.filename || '')
  if (!verifyChatAttachmentToken(storedName, req.query.token)) {
    res.status(403).json({ message: 'Invalid or expired avatar token' })
    return
  }
  const filePath = resolveChatAttachmentPath(storedName)
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ message: 'Avatar not found' })
    return
  }
  res.setHeader('Cache-Control', 'private, max-age=86400')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const ext = storedName.split('.').pop()?.toLowerCase()
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
  res.setHeader('Content-Type', mime)
  res.sendFile(filePath)
}))

router.get('/attachments/:filename', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  const storedName = String(req.params.filename || '')
  const filePath = resolveChatAttachmentPath(storedName)
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ message: 'Файл не найден' })
    return
  }
  const meta = await loadAttachmentMeta(storedName)
  if (meta?.channel === 'telegram' && !canAccessTelegramChats(actor.role)) {
    res.status(403).json({ message: 'Файлы Telegram недоступны для вашей роли' })
    return
  }
  sendAttachmentFile(res, filePath, meta, storedName, false)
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
    const attachment = attachmentFromMulterFile(req.file)
    const body = (req.body || {}) as Record<string, unknown>
    try {
      const sent = await SupportService.addOperatorMessage(
        actor,
        conversationPublicId,
        body.text ?? '',
        attachment,
      )
      res.json(sent)
    } catch (error) {
      safeUnlinkChatAttachment(req.file.path)
      throw error
    }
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

router.delete('/conversations/:id/messages/:messageId', asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  res.json(
    await SupportService.deleteMessage(
      actor,
      publicId(String(req.params.id)),
      req.params.messageId,
    ),
  )
}))

const SUPPORT_AI_MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
const SUPPORT_AI_MAX_ATTACHMENTS_PER_DRAFT = 4

function normalizeAiAttachmentMime(rawMime: string | undefined, rawName: string | undefined): string | null {
  let mime = String(rawMime || 'application/octet-stream').split(';')[0].trim().toLowerCase()
  const name = String(rawName || '').toLowerCase()

  if (mime === 'audio/x-opus+ogg' || mime === 'audio/opus') {
    mime = 'audio/ogg'
  } else if (mime === 'application/octet-stream') {
    if (/\.(ogg|oga|opus)$/i.test(name)) mime = 'audio/ogg'
    else if (/\.mp3$/i.test(name)) mime = 'audio/mpeg'
    else if (/\.m4a$/i.test(name)) mime = 'audio/mp4'
    else if (/\.wav$/i.test(name)) mime = 'audio/wav'
    else if (/\.pdf$/i.test(name)) mime = 'application/pdf'
    else if (/\.jpe?g$/i.test(name)) mime = 'image/jpeg'
    else if (/\.png$/i.test(name)) mime = 'image/png'
    else if (/\.webp$/i.test(name)) mime = 'image/webp'
    else if (/\.gif$/i.test(name)) mime = 'image/gif'
  }

  if (mime.startsWith('image/') || mime.startsWith('audio/') || mime === 'application/pdf') {
    return mime
  }
  return null
}

async function readLocalAttachmentForAi(att: {
  fileName?: string
  mimeType?: string
  name?: string
}): Promise<AiClientDraftAttachment | null> {
  if (!att?.fileName) return null
  const mimeType = normalizeAiAttachmentMime(att.mimeType, att.name || att.fileName)
  if (!mimeType) return null
  const filePath = resolveChatAttachmentPath(att.fileName)
  if (!filePath) return null
  try {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > SUPPORT_AI_MAX_ATTACHMENT_BYTES) {
      return null
    }
    const buf = await fs.promises.readFile(filePath)
    if (buf.byteLength === 0 || buf.byteLength > SUPPORT_AI_MAX_ATTACHMENT_BYTES) {
      return null
    }
    return {
      mimeType,
      data: buf.toString('base64'),
    }
  } catch {
    return null
  }
}

router.post('/conversations/:id/ai-draft', supportAiDraftLimit, asyncHandler(async (req: AuthenticatedRequest, res) => {
  const actor = await staff(req)
  if (!canUseAiDraft(actor.role)) {
    throw new SupportError(403, 'AI-помощник недоступен для вашей роли')
  }
  const detail = await SupportService.getForOperator(actor, publicId(String(req.params.id)))
  if (detail.conversation.channel === 'staff') {
    throw new SupportError(400, 'AI-черновик доступен только для клиентских чатов')
  }

  const chatMessages = detail.messages.filter((m) => m.direction === 'in' || m.direction === 'out')

  // Подгружаем с диска до 4 последних поддерживаемых вложений клиента (фото, PDF, голосовые/аудио)
  const inlineByMsgIndex = new Map<number, AiClientDraftAttachment[]>()
  let remaining = SUPPORT_AI_MAX_ATTACHMENTS_PER_DRAFT
  for (let i = chatMessages.length - 1; i >= 0 && remaining > 0; i--) {
    const m = chatMessages[i]
    if (m.direction !== 'in' || !m.attachment) continue
    const inline = await readLocalAttachmentForAi(m.attachment)
    if (inline) {
      inlineByMsgIndex.set(i, [inline])
      remaining -= 1
    }
  }

  const history: AiClientDraftMessage[] = chatMessages
    .map((m, idx) => {
      const parts: string[] = []
      const text = (m.text || '').trim()
      if (text) parts.push(text)
      const inlineAttachments = inlineByMsgIndex.get(idx)
      if (m.attachment) {
        const label = m.attachment.name || m.attachment.mimeType || 'файл'
        if (inlineAttachments && inlineAttachments.length > 0) {
          parts.push(`[Прикреплённый файл: ${label}]`)
        } else {
          parts.push(`[Вложение (${label}) — формат/размер недоступен для просмотра]`)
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
    throw new SupportError(400, 'В диалоге нет текстовых сообщений или вложений для генерации черновика')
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
