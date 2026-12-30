import crypto from 'crypto'
import { getDb } from '../../config/database'
import { logger } from '../../utils/logger'
import {
  InstagramAttachment,
  InstagramConfigStatus,
  InstagramConversation,
  InstagramMessage,
  MetaWebhookMessagingEvent,
  MetaWebhookPayload,
} from './types'

type ConversationRow = {
  id: number
  ig_user_id: string
  ig_account_id: string | null
  username: string | null
  full_name: string | null
  avatar_url: string | null
  last_message_preview: string
  last_message_at: string
  last_incoming_at: string | null
  unread_count: number
  status: 'open' | 'archived'
  created_at: string
  updated_at: string
  last_direction?: 'in' | 'out' | null
  waiting_since?: string | null
}

const INSTAGRAM_CONVERSATION_SELECT = `
  SELECT
    c.*,
    m.direction AS last_direction,
    CASE
      WHEN c.status != 'archived' AND m.direction = 'in' THEN COALESCE(
        (
          SELECT im_in.created_at
          FROM instagram_messages im_in
          WHERE im_in.conversation_id = c.id
            AND im_in.direction = 'in'
            AND im_in.id > COALESCE(
              (
                SELECT MAX(im_out.id)
                FROM instagram_messages im_out
                WHERE im_out.conversation_id = c.id
                  AND im_out.direction = 'out'
              ),
              0
            )
          ORDER BY im_in.id ASC
          LIMIT 1
        ),
        c.last_incoming_at,
        c.last_message_at
      )
      ELSE NULL
    END AS waiting_since
  FROM instagram_conversations c
  LEFT JOIN instagram_messages m ON m.id = (
    SELECT id FROM instagram_messages
    WHERE conversation_id = c.id
    ORDER BY id DESC
    LIMIT 1
  )
`

type MessageRow = {
  id: number
  conversation_id: number
  ig_message_id: string | null
  direction: 'in' | 'out'
  sender_id: string | null
  sender_name: string | null
  message_type: string
  text: string
  attachments_json: string | null
  is_echo: number
  sent_by_user_id: number | null
  created_at: string
}

export class InstagramError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'InstagramError'
    this.status = status
  }
}

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000

function getApiVersion(): string {
  return (process.env.INSTAGRAM_API_VERSION || 'v22.0').trim() || 'v22.0'
}

function getGraphBaseUrl(): string {
  return (process.env.INSTAGRAM_GRAPH_BASE_URL || 'https://graph.instagram.com').trim().replace(/\/+$/, '')
}

function getAccessToken(): string {
  return (process.env.INSTAGRAM_ACCESS_TOKEN || '').trim()
}

function getAccountId(): string {
  return (process.env.INSTAGRAM_ACCOUNT_ID || '').trim()
}

function getVerifyToken(): string {
  return (process.env.INSTAGRAM_VERIFY_TOKEN || '').trim()
}

function getAppSecret(): string {
  return (process.env.INSTAGRAM_APP_SECRET || '').trim()
}

function parseSqliteDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  const d = new Date(normalized)
  return Number.isNaN(d.getTime()) ? null : d
}

function isWithinReplyWindow(lastIncomingAt: string | null): boolean {
  const date = parseSqliteDate(lastIncomingAt)
  if (!date) return false
  return Date.now() - date.getTime() <= REPLY_WINDOW_MS
}

function toConversation(row: ConversationRow): InstagramConversation {
  const isOpen = row.status !== 'archived'
  const awaitingReply = isOpen && row.last_direction === 'in'
  const waitingSince = awaitingReply
    ? (row.waiting_since || row.last_incoming_at || row.last_message_at || null)
    : null
  return {
    id: row.id,
    igUserId: row.ig_user_id,
    igAccountId: row.ig_account_id,
    username: row.username,
    fullName: row.full_name,
    avatarUrl: row.avatar_url,
    lastMessagePreview: row.last_message_preview || '',
    lastMessageAt: row.last_message_at,
    lastIncomingAt: row.last_incoming_at,
    unreadCount: Number(row.unread_count || 0),
    status: row.status === 'archived' ? 'archived' : 'open',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    canReplyWindow: isWithinReplyWindow(row.last_incoming_at),
    awaitingReply,
    waitingSince,
  }
}

function parseAttachments(raw: string | null): InstagramAttachment[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function toMessage(row: MessageRow): InstagramMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    igMessageId: row.ig_message_id,
    direction: row.direction === 'out' ? 'out' : 'in',
    senderId: row.sender_id,
    senderName: row.sender_name,
    messageType: row.message_type || 'text',
    text: row.text || '',
    attachments: parseAttachments(row.attachments_json),
    isEcho: Boolean(row.is_echo),
    sentByUserId: row.sent_by_user_id,
    createdAt: row.created_at,
  }
}

function buildPreview(text: string, messageType: string, attachments: InstagramAttachment[]): string {
  const trimmed = text.trim()
  if (trimmed) return trimmed.slice(0, 180)
  if (messageType === 'story_reply') return 'Ответ на сторис'
  if (messageType === 'story_mention') return 'Упоминание в сторис'
  if (attachments.length > 0) {
    const first = attachments[0].type
    if (first === 'image') return '[Изображение]'
    if (first === 'video') return '[Видео]'
    if (first === 'audio') return '[Аудио]'
    if (first === 'share') return '[Репост]'
    if (first === 'story_mention') return '[Упоминание в сторис]'
    return '[Вложение]'
  }
  return '[Сообщение]'
}

function toIsoTimestamp(raw?: number | string): string {
  const num = typeof raw === 'string' ? Number(raw) : raw
  if (typeof num === 'number' && Number.isFinite(num) && num > 0) {
    // Meta может присылать Unix timestamp в секундах (10 цифр) или миллисекундах (13 цифр)
    const ms = num < 1e12 ? num * 1000 : num
    return new Date(ms).toISOString()
  }
  return new Date().toISOString()
}

export class InstagramService {
  static getConfigStatus(): InstagramConfigStatus {
    const hasVerifyToken = Boolean(getVerifyToken())
    const hasAppSecret = Boolean(getAppSecret())
    const hasAccessToken = Boolean(getAccessToken())
    const hasAccountId = Boolean(getAccountId())
    return {
      webhookPath: '/api/webhooks/instagram',
      hasVerifyToken,
      hasAppSecret,
      hasAccessToken,
      hasAccountId,
      apiVersion: getApiVersion(),
      readyToReceive: hasVerifyToken,
      readyToReply: hasAccessToken,
    }
  }

  static verifyWebhookChallenge(mode: unknown, token: unknown, challenge: unknown): string | null {
    const expected = getVerifyToken()
    if (!expected) {
      logger.warn('Instagram webhook verification attempted, but INSTAGRAM_VERIFY_TOKEN is not set')
      return null
    }
    if (String(mode || '') === 'subscribe' && String(token || '') === expected) {
      return String(challenge || '')
    }
    return null
  }

  static verifySignature(rawBody: Buffer | undefined, signatureHeader: string | undefined): boolean {
    const appSecret = getAppSecret()
    if (!appSecret) {
      // Если INSTAGRAM_APP_SECRET не задан, проверку подписи пропускаем (удобно для начальной отладки)
      return true
    }
    if (!rawBody || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
      return false
    }
    const receivedHex = signatureHeader.slice('sha256='.length).trim()
    const expectedHex = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')
    const receivedBuf = Buffer.from(receivedHex, 'hex')
    const expectedBuf = Buffer.from(expectedHex, 'hex')
    if (receivedBuf.length !== expectedBuf.length) return false
    return crypto.timingSafeEqual(receivedBuf, expectedBuf)
  }

  static async handleWebhookPayload(payload: MetaWebhookPayload): Promise<{ processed: number }> {
    if (!payload || payload.object !== 'instagram' || !Array.isArray(payload.entry)) {
      return { processed: 0 }
    }

    let processed = 0
    for (const entry of payload.entry) {
      const accountId = entry.id && String(entry.id) !== '0' ? String(entry.id) : getAccountId() || null
      const events: MetaWebhookMessagingEvent[] = []
      if (Array.isArray(entry.messaging)) {
        events.push(...entry.messaging)
      }
      if (Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
          if (change?.field === 'messages' && change.value) {
            events.push(change.value)
          }
        }
      }
      for (const event of events) {
        const ok = await this.processMessagingEvent(event, accountId)
        if (ok) processed += 1
      }
    }
    return { processed }
  }

  private static async processMessagingEvent(
    event: MetaWebhookMessagingEvent,
    entryAccountId: string | null,
  ): Promise<boolean> {
    const msg = event.message
    if (!msg || msg.is_deleted) return false

    const senderId = event.sender?.id ? String(event.sender.id).trim() : ''
    const recipientId = event.recipient?.id ? String(event.recipient.id).trim() : ''
    if (!senderId || !recipientId) return false

    const configuredAccountId = getAccountId()
    const isEcho = Boolean(msg.is_echo) || (Boolean(configuredAccountId) && senderId === configuredAccountId)
    const customerIgId = isEcho ? recipientId : senderId
    const accountId = entryAccountId || (isEcho ? senderId : recipientId) || configuredAccountId || null

    const igMessageId = msg.mid ? String(msg.mid).trim() : null
    const text = typeof msg.text === 'string' ? msg.text : ''
    const attachments: InstagramAttachment[] = []

    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        const url = att.payload?.url ? String(att.payload.url) : ''
        if (url || att.type) {
          attachments.push({
            type: String(att.type || 'file'),
            url,
            title: att.payload?.title ? String(att.payload.title) : null,
          })
        }
      }
    }

    let messageType = 'text'
    if (msg.reply_to?.story?.url) {
      messageType = 'story_reply'
      attachments.push({
        type: 'story_reply',
        url: String(msg.reply_to.story.url),
        title: 'Сторис',
      })
    } else if (attachments.length > 0 && !text.trim()) {
      messageType = attachments[0].type || 'file'
    } else if (msg.is_unsupported) {
      messageType = 'unsupported'
    }

    const createdAt = toIsoTimestamp(event.timestamp)
    const preview = buildPreview(text, messageType, attachments)
    const db = await getDb()

    if (igMessageId) {
      const existing = await db.get<{ id: number }>(
        'SELECT id FROM instagram_messages WHERE ig_message_id = ?',
        igMessageId,
      )
      if (existing) return false
    }

    let conversation = await db.get<ConversationRow>(
      'SELECT * FROM instagram_conversations WHERE ig_user_id = ?',
      customerIgId,
    )

    // Дедупликация echo-вебхука для сообщения, только что отправленного из CRM
    if (isEcho && conversation && text.trim()) {
      const recentCrmOut = await db.get<{ id: number; ig_message_id: string | null }>(
        `SELECT id, ig_message_id
         FROM instagram_messages
         WHERE conversation_id = ?
           AND direction = 'out'
           AND is_echo = 0
           AND text = ?
           AND julianday('now') - julianday(created_at) < (30.0 / 86400.0)
         ORDER BY id DESC
         LIMIT 1`,
        conversation.id,
        text,
      )
      if (recentCrmOut) {
        if (igMessageId && !recentCrmOut.ig_message_id) {
          await db.run(
            'UPDATE instagram_messages SET ig_message_id = ? WHERE id = ?',
            igMessageId,
            recentCrmOut.id,
          )
        }
        return false
      }
    }

    if (!conversation) {
      const insert = await db.run(
        `INSERT INTO instagram_conversations (
          ig_user_id, ig_account_id, last_message_preview, last_message_at,
          last_incoming_at, unread_count, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        customerIgId,
        accountId,
        preview,
        createdAt,
        isEcho ? null : createdAt,
        isEcho ? 0 : 1,
        createdAt,
        createdAt,
      )
      conversation = await db.get<ConversationRow>(
        'SELECT * FROM instagram_conversations WHERE id = ?',
        insert.lastID,
      )
    } else {
      await db.run(
        `UPDATE instagram_conversations
         SET ig_account_id = COALESCE(?, ig_account_id),
             last_message_preview = ?,
             last_message_at = ?,
             last_incoming_at = CASE WHEN ? = 0 THEN ? ELSE last_incoming_at END,
             unread_count = CASE WHEN ? = 0 THEN unread_count + 1 ELSE 0 END,
             status = CASE WHEN ? = 0 THEN 'open' ELSE status END,
             updated_at = datetime('now')
         WHERE id = ?`,
        accountId,
        preview,
        createdAt,
        isEcho ? 1 : 0,
        createdAt,
        isEcho ? 1 : 0,
        isEcho ? 1 : 0,
        conversation.id,
      )
    }

    if (!conversation) return false

    await db.run(
      `INSERT INTO instagram_messages (
        conversation_id, ig_message_id, direction, sender_id, sender_name,
        message_type, text, attachments_json, raw_payload_json, is_echo, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversation.id,
      igMessageId,
      isEcho ? 'out' : 'in',
      senderId,
      isEcho ? 'Instagram' : (conversation.username ? `@${conversation.username}` : conversation.full_name || null),
      messageType,
      text,
      attachments.length > 0 ? JSON.stringify(attachments) : null,
      JSON.stringify(event),
      isEcho ? 1 : 0,
      createdAt,
    )

    if (!conversation.username && !conversation.full_name && getAccessToken()) {
      void this.hydrateUserProfile(conversation.id, customerIgId)
    }

    return true
  }

  private static async hydrateUserProfile(conversationId: number, igUserId: string): Promise<void> {
    const token = getAccessToken()
    if (!token) return
    try {
      const url = new URL(`${getGraphBaseUrl()}/${getApiVersion()}/${encodeURIComponent(igUserId)}`)
      url.searchParams.set('fields', 'name,username,profile_pic')
      url.searchParams.set('access_token', token)

      const response = await fetch(url.toString(), { method: 'GET' })
      if (!response.ok) return
      const data = (await response.json()) as {
        name?: string
        username?: string
        profile_pic?: string
      }
      if (!data.name && !data.username && !data.profile_pic) return

      const db = await getDb()
      await db.run(
        `UPDATE instagram_conversations
         SET username = COALESCE(?, username),
             full_name = COALESCE(?, full_name),
             avatar_url = COALESCE(?, avatar_url),
             updated_at = datetime('now')
         WHERE id = ?`,
        data.username || null,
        data.name || null,
        data.profile_pic || null,
        conversationId,
      )
    } catch (err: any) {
      logger.warn('Failed to hydrate Instagram user profile', {
        igUserId,
        error: err?.message || String(err),
      })
    }
  }

  static async getUnreadCount(): Promise<number> {
    const db = await getDb()
    const row = await db.get<{ total: number }>(
      `SELECT COALESCE(SUM(unread_count), 0) AS total
       FROM instagram_conversations
       WHERE status = 'open'`,
    )
    return Number(row?.total || 0)
  }

  static async listConversations(params?: {
    status?: string
    search?: string
  }): Promise<{ conversations: InstagramConversation[]; unreadTotal: number }> {
    const db = await getDb()
    const status = params?.status === 'archived' || params?.status === 'all' ? params.status : 'open'
    const search = String(params?.search || '').trim().toLowerCase()

    const conditions: string[] = []
    const values: unknown[] = []

    if (status !== 'all') {
      conditions.push('c.status = ?')
      values.push(status)
    }
    if (search) {
      conditions.push(
        '(LOWER(COALESCE(c.username, \'\')) LIKE ? OR LOWER(COALESCE(c.full_name, \'\')) LIKE ? OR LOWER(c.ig_user_id) LIKE ? OR LOWER(c.last_message_preview) LIKE ?)',
      )
      const like = `%${search}%`
      values.push(like, like, like, like)
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = await db.all<ConversationRow[]>(
      `${INSTAGRAM_CONVERSATION_SELECT} ${where} ORDER BY c.last_message_at DESC, c.id DESC LIMIT 200`,
      ...values,
    )

    const unreadTotal = await this.getUnreadCount()
    return {
      conversations: rows.map(toConversation),
      unreadTotal,
    }
  }

  private static async sendMarkSeen(igUserId: string, igAccountId: string | null): Promise<void> {
    const token = getAccessToken()
    if (!token || !igUserId || igUserId.startsWith('test_')) return
    const accountPath = igAccountId || getAccountId() || 'me'
    try {
      const url = new URL(
        `${getGraphBaseUrl()}/${getApiVersion()}/${encodeURIComponent(accountPath)}/messages`,
      )
      url.searchParams.set('access_token', token)
      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: igUserId },
          sender_action: 'mark_seen',
        }),
      })
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: { message?: string } }
        logger.warn('Instagram mark_seen failed', {
          igUserId,
          status: response.status,
          error: data?.error?.message,
        })
      }
    } catch (err: any) {
      logger.warn('Instagram mark_seen network error', {
        igUserId,
        error: err?.message || String(err),
      })
    }
  }

  static async getConversationDetail(
    conversationId: number,
  ): Promise<{ conversation: InstagramConversation; messages: InstagramMessage[] }> {
    const db = await getDb()
    const row = await db.get<ConversationRow>(
      `${INSTAGRAM_CONVERSATION_SELECT} WHERE c.id = ?`,
      conversationId,
    )
    if (!row) {
      throw new InstagramError(404, 'Диалог Instagram не найден')
    }

    if (row.unread_count > 0) {
      await db.run(
        `UPDATE instagram_conversations
         SET unread_count = 0, updated_at = datetime('now')
         WHERE id = ?`,
        conversationId,
      )
      row.unread_count = 0
      void this.sendMarkSeen(row.ig_user_id, row.ig_account_id)
    }

    const messages = await db.all<MessageRow[]>(
      'SELECT * FROM instagram_messages WHERE conversation_id = ? ORDER BY id ASC LIMIT 500',
      conversationId,
    )

    return {
      conversation: toConversation(row),
      messages: messages.map(toMessage),
    }
  }

  static async sendReply(
    conversationId: number,
    rawText: unknown,
    adminUser: { id: number; name: string },
  ): Promise<{ conversation: InstagramConversation; message: InstagramMessage }> {
    const text = String(rawText || '').trim()
    if (!text) {
      throw new InstagramError(400, 'Введите текст сообщения')
    }
    if (text.length > 1000) {
      throw new InstagramError(400, 'Сообщение слишком длинное (максимум 1000 символов для Instagram)')
    }

    const db = await getDb()
    const row = await db.get<ConversationRow>(
      `${INSTAGRAM_CONVERSATION_SELECT} WHERE c.id = ?`,
      conversationId,
    )
    if (!row) {
      throw new InstagramError(404, 'Диалог Instagram не найден')
    }

    const token = getAccessToken()
    if (!token) {
      throw new InstagramError(
        400,
        'INSTAGRAM_ACCESS_TOKEN не настроен на сервере. Добавьте токен в .env для отправки ответов в Instagram.',
      )
    }

    const accountPath = row.ig_account_id || getAccountId() || 'me'
    const url = new URL(`${getGraphBaseUrl()}/${getApiVersion()}/${encodeURIComponent(accountPath)}/messages`)
    url.searchParams.set('access_token', token)

    let igMessageId: string | null = null
    try {
      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: row.ig_user_id },
          message: { text },
        }),
      })
      const data = (await response.json().catch(() => ({}))) as {
        message_id?: string
        error?: { message?: string; code?: number }
      }
      if (!response.ok) {
        const metaMsg = data?.error?.message || `HTTP ${response.status}`
        logger.error('Instagram Graph API send message failed', {
          conversationId,
          status: response.status,
          metaError: data?.error,
        })
        throw new InstagramError(502, `Ошибка Instagram API: ${metaMsg}`)
      }
      igMessageId = data.message_id ? String(data.message_id) : null
      void this.sendMarkSeen(row.ig_user_id, row.ig_account_id)
    } catch (err) {
      if (err instanceof InstagramError) throw err
      throw new InstagramError(502, `Не удалось связаться с Instagram API: ${(err as Error)?.message || 'ошибка сети'}`)
    }

    const nowIso = new Date().toISOString()
    const preview = text.slice(0, 180)

    // Если echo-вебхук от Meta успел прийти раньше ответа POST /messages — обновляем его вместо дубля
    let existingEcho = igMessageId
      ? await db.get<MessageRow>(
          'SELECT * FROM instagram_messages WHERE ig_message_id = ?',
          igMessageId,
        )
      : undefined
    if (!existingEcho) {
      existingEcho = await db.get<MessageRow>(
        `SELECT * FROM instagram_messages
         WHERE conversation_id = ?
           AND direction = 'out'
           AND is_echo = 1
           AND text = ?
           AND julianday('now') - julianday(created_at) < (30.0 / 86400.0)
         ORDER BY id DESC
         LIMIT 1`,
        conversationId,
        text,
      )
    }

    let messageId: number
    if (existingEcho) {
      await db.run(
        `UPDATE instagram_messages
         SET ig_message_id = COALESCE(ig_message_id, ?),
             sender_id = ?,
             sender_name = ?,
             is_echo = 0,
             sent_by_user_id = ?
         WHERE id = ?`,
        igMessageId,
        String(adminUser.id),
        adminUser.name,
        adminUser.id,
        existingEcho.id,
      )
      messageId = existingEcho.id
    } else {
      const insert = await db.run(
        `INSERT INTO instagram_messages (
          conversation_id, ig_message_id, direction, sender_id, sender_name,
          message_type, text, is_echo, sent_by_user_id, created_at
        ) VALUES (?, ?, 'out', ?, ?, 'text', ?, 0, ?, ?)`,
        conversationId,
        igMessageId,
        String(adminUser.id),
        adminUser.name,
        text,
        adminUser.id,
        nowIso,
      )
      messageId = Number(insert.lastID)
    }

    await db.run(
      `UPDATE instagram_conversations
       SET last_message_preview = ?,
           last_message_at = ?,
           unread_count = 0,
           updated_at = datetime('now')
       WHERE id = ?`,
      preview,
      nowIso,
      conversationId,
    )

    const updatedConv = await db.get<ConversationRow>(
      `${INSTAGRAM_CONVERSATION_SELECT} WHERE c.id = ?`,
      conversationId,
    )
    const createdMsg = await db.get<MessageRow>(
      'SELECT * FROM instagram_messages WHERE id = ?',
      messageId,
    )

    return {
      conversation: toConversation(updatedConv!),
      message: toMessage(createdMsg!),
    }
  }

  static async setConversationStatus(
    conversationId: number,
    status: 'open' | 'archived',
  ): Promise<InstagramConversation> {
    const db = await getDb()
    const row = await db.get<ConversationRow>(
      `${INSTAGRAM_CONVERSATION_SELECT} WHERE c.id = ?`,
      conversationId,
    )
    if (!row) {
      throw new InstagramError(404, 'Диалог Instagram не найден')
    }
    await db.run(
      `UPDATE instagram_conversations
       SET status = ?,
           unread_count = CASE WHEN ? = 'archived' THEN 0 ELSE unread_count END,
           updated_at = datetime('now')
       WHERE id = ?`,
      status,
      status,
      conversationId,
    )
    const updated = await db.get<ConversationRow>(
      `${INSTAGRAM_CONVERSATION_SELECT} WHERE c.id = ?`,
      conversationId,
    )
    return toConversation(updated!)
  }

  static async simulateIncomingMessage(params: {
    igUserId?: string
    username?: string
    fullName?: string
    text: string
  }): Promise<{ conversation: InstagramConversation; message: InstagramMessage }> {
    const text = String(params.text || '').trim()
    if (!text) {
      throw new InstagramError(400, 'Введите текст тестового сообщения')
    }
    const cleanUsername = String(params.username || 'test_instagram_client')
      .trim()
      .replace(/^@+/, '')
      .slice(0, 60) || 'test_instagram_client'
    const igUserId = String(params.igUserId || `test_${cleanUsername}`).trim().slice(0, 80)
    const fullName = String(params.fullName || 'Тестовый клиент Instagram').trim().slice(0, 100)
    const nowIso = new Date().toISOString()
    const preview = text.slice(0, 180)
    const db = await getDb()

    let conv = await db.get<ConversationRow>(
      'SELECT * FROM instagram_conversations WHERE ig_user_id = ?',
      igUserId,
    )
    if (!conv) {
      const res = await db.run(
        `INSERT INTO instagram_conversations (
          ig_user_id, username, full_name, last_message_preview,
          last_message_at, last_incoming_at, unread_count, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 'open', ?, ?)`,
        igUserId,
        cleanUsername,
        fullName,
        preview,
        nowIso,
        nowIso,
        nowIso,
        nowIso,
      )
      conv = await db.get<ConversationRow>(
        'SELECT * FROM instagram_conversations WHERE id = ?',
        res.lastID,
      )
    } else {
      await db.run(
        `UPDATE instagram_conversations
         SET username = COALESCE(?, username),
             full_name = COALESCE(?, full_name),
             last_message_preview = ?,
             last_message_at = ?,
             last_incoming_at = ?,
             unread_count = unread_count + 1,
             status = 'open',
             updated_at = datetime('now')
         WHERE id = ?`,
        cleanUsername,
        fullName,
        preview,
        nowIso,
        nowIso,
        conv.id,
      )
    }

    const msgRes = await db.run(
      `INSERT INTO instagram_messages (
        conversation_id, ig_message_id, direction, sender_id, sender_name,
        message_type, text, is_echo, created_at
      ) VALUES (?, ?, 'in', ?, ?, 'text', ?, 0, ?)`,
      conv!.id,
      `sim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      igUserId,
      `@${cleanUsername}`,
      text,
      nowIso,
    )

    const updatedConv = await db.get<ConversationRow>(
      `${INSTAGRAM_CONVERSATION_SELECT} WHERE c.id = ?`,
      conv!.id,
    )
    const createdMsg = await db.get<MessageRow>(
      'SELECT * FROM instagram_messages WHERE id = ?',
      msgRes.lastID,
    )

    return {
      conversation: toConversation(updatedConv!),
      message: toMessage(createdMsg!),
    }
  }
}
