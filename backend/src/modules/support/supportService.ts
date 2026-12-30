import crypto from 'crypto'
import fs from 'fs'
import { Database } from 'sqlite'
import { getDb } from '../../config/database'
import { UserInboxNotificationService } from '../../services/userInboxNotificationService'
import { TelegramService } from '../../services/telegramService'
import { WebsiteCustomer } from './supportCustomerAuth'
import { SupportError } from './supportErrors'
import {
  sendMediaViaMtprotoWorker,
  sendViaMtprotoWorker,
  shouldPrefixMtprotoOperator,
} from './telegramMtprotoClient'
import {
  attachmentFallbackLabel,
  resolveChatAttachmentPath,
  safeUnlinkChatAttachment,
  SavedChatAttachment,
  signChatAttachmentToken,
} from './supportAttachments'
import { getChatPresence, publishSupportChatEvent, updateChatPresence } from './supportEvents'
import { canAccessTelegramChats } from './chatPermissions'

let conversationReadsTablePromise: Promise<boolean> | null = null
async function hasConversationReadsTable(db: Database): Promise<boolean> {
  if (!conversationReadsTablePromise) {
    conversationReadsTablePromise = db
      .get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'support_conversation_reads' LIMIT 1`,
      )
      .then((row) => Boolean(row))
      .catch(() => false)
  }
  const exists = await conversationReadsTablePromise
  if (!exists) conversationReadsTablePromise = null
  return exists
}

let messagesFtsTablePromise: Promise<boolean> | null = null
async function hasMessagesFtsTable(db: Database): Promise<boolean> {
  if (!messagesFtsTablePromise) {
    messagesFtsTablePromise = db
      .get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'support_messages_fts' LIMIT 1`,
      )
      .then((row) => Boolean(row))
      .catch(() => false)
  }
  const exists = await messagesFtsTablePromise
  if (!exists) messagesFtsTablePromise = null
  return exists
}

function buildFtsPrefixQuery(raw: string): string {
  const tokens = raw
    .replace(/["'*():^]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 6)
  return tokens.map((t) => `"${t}"*`).join(' AND ')
}

export const SUPPORT_TOPICS = [
  { id: 'print_quality', label: 'Качество печати' },
  { id: 'wrong_size', label: 'Неверный размер' },
  { id: 'wrong_design', label: 'Ошибка в макете' },
  { id: 'shipping_damage', label: 'Повреждение при доставке' },
  { id: 'missing_items', label: 'Не хватает позиций' },
  { id: 'shipping', label: 'Доставка' },
  { id: 'design_help', label: 'Помощь с макетом' },
  { id: 'other', label: 'Другое' },
] as const

export type SupportTopic = (typeof SUPPORT_TOPICS)[number]['id']
export type ChatFilter = 'unassigned' | 'unanswered' | 'mine' | 'open' | 'closed'

const TOPIC_IDS = new Set<string>(SUPPORT_TOPICS.map((item) => item.id))
const FILTERS = new Set<ChatFilter>(['unassigned', 'unanswered', 'mine', 'open', 'closed'])
const MESSAGE_MAX = 4000
const SCRIPT_MAX = 2000
const TITLE_MAX = 40
const CONVERSATION_DEDUP_WINDOW_MS = 15 * 60 * 1000
const CUSTOMER_MESSAGE_DEDUP_WINDOW_MS = 2 * 60 * 1000
const OPERATOR_MESSAGE_DEDUP_WINDOW_MS = 30 * 1000

export interface StaffActor {
  id: number
  role: string
  name: string
}

export function assertOperatorRole(role: string) {
  if (role === 'viewer') throw new SupportError(403, 'Наблюдателю чаты недоступны')
}

/** Claimed website chat: only the assignee (or admin) may transfer/close/release. Unassigned stays open to the pool. */
function assertAssigneeOrAdmin(row: ConversationRow, staff: StaffActor, message: string) {
  if (row.assigned_user_id != null && row.assigned_user_id !== staff.id && staff.role !== 'admin') {
    throw new SupportError(403, message)
  }
}

interface ConversationRow {
  id: number
  public_id: string
  channel: string
  website_user_id: string
  customer_name: string
  customer_email: string | null
  customer_phone: string | null
  topic: string
  subject: string | null
  order_ref: string | null
  status: string
  assigned_user_id: number | null
  assigned_name: string | null
  last_message_at: string
  last_message_preview: string | null
  operator_unread: number
  crm_order_id: number | null
  crm_order_number?: string | null
  created_at: string
  updated_at: string
  closed_at: string | null
  last_id: number | null
  last_body: string | null
  last_direction: string | null
  last_created: string | null
  last_operator_name: string | null
  staff_low_id: number | null
  staff_high_id: number | null
  staff_low_unread: number | null
  staff_high_unread: number | null
  staff_low_name: string | null
  staff_high_name: string | null
  telegram_account_key?: string | null
  telegram_account_label?: string | null
  customer_avatar?: string | null
  waiting_since?: string | null
}

interface MessageRow {
  id: number
  direction: string
  body: string
  operator_name: string | null
  operator_user_id?: number | null
  created_at: string
  attachment_name?: string | null
  attachment_mime?: string | null
  attachment_size?: number | null
  attachment_file?: string | null
}

function presentAttachment(row: Pick<MessageRow, 'attachment_name' | 'attachment_mime' | 'attachment_size' | 'attachment_file'>) {
  if (!row.attachment_file || !row.attachment_name) return undefined
  return {
    name: row.attachment_name,
    mimeType: row.attachment_mime || 'application/octet-stream',
    size: Number(row.attachment_size || 0),
    fileName: row.attachment_file,
    url: `/chats/attachments/${encodeURIComponent(row.attachment_file)}`,
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function topicLabel(topic: string): string {
  return SUPPORT_TOPICS.find((item) => item.id === topic)?.label || 'Обращение'
}

function preview(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140)
}

function normalizeForDedup(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function isWithinWindow(previousIso: string, currentIso: string, windowMs: number): boolean {
  const previous = Date.parse(previousIso)
  const current = Date.parse(currentIso)
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return false
  return Math.abs(current - previous) <= windowMs
}

function publicId(): string {
  return crypto.randomBytes(12).toString('base64url')
}

function cleanMessage(value: unknown): string {
  if (typeof value !== 'string') throw new SupportError(400, 'Напишите сообщение')
  const text = value.replace(/\u0000/g, '').trim()
  if (!text) throw new SupportError(400, 'Напишите сообщение')
  if (text.length > MESSAGE_MAX) throw new SupportError(400, 'Сообщение слишком длинное')
  return text
}

function cleanTopic(value: unknown): SupportTopic {
  if (typeof value !== 'string' || !TOPIC_IDS.has(value)) {
    throw new SupportError(400, 'Выберите тему обращения')
  }
  return value as SupportTopic
}

const ORDER_PREFIXES = ['WEB', 'ORD', 'CRM', 'MAP', 'TG', 'SW', 'MN']

function cleanOrder(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new SupportError(400, 'Некорректный номер заказа')
  }
  const text = String(value)
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/\s+/g, '')
    .replace(/^#+/, '')
    .trim()
  if (!text) return null
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(text)) {
    throw new SupportError(400, 'Некорректный номер заказа')
  }
  return text
}

function orderLookupKeys(orderRef: string): { numbers: string[]; ids: number[] } {
  const numbers: string[] = []
  const ids: number[] = []
  const pushNumber = (value: string) => {
    if (value && !numbers.some((item) => item.toLowerCase() === value.toLowerCase())) numbers.push(value)
  }
  const pushId = (value: number) => {
    if (Number.isInteger(value) && value > 0 && value <= 2147483647 && !ids.includes(value)) ids.push(value)
  }

  pushNumber(orderRef)
  if (/^\d{1,10}$/.test(orderRef)) {
    const id = Number(orderRef)
    pushId(id)
    const padded = String(id).padStart(4, '0')
    for (const prefix of ORDER_PREFIXES) {
      pushNumber(`${prefix}-${orderRef}`)
      pushNumber(`${prefix}-${padded}`)
    }
  }
  const prefixed = orderRef.match(/^([A-Za-z]{2,4})-0*(\d{1,10})$/)
  if (prefixed) {
    const prefix = prefixed[1].toUpperCase()
    const id = Number(prefixed[2])
    pushId(id)
    pushNumber(`${prefix}-${id}`)
    pushNumber(`${prefix}-${String(id).padStart(4, '0')}`)
  }
  return { numbers, ids }
}

function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') throw new SupportError(400, 'Укажите название скрипта')
  const text = value.replace(/[\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) throw new SupportError(400, 'Укажите название скрипта')
  if (text.length > TITLE_MAX) throw new SupportError(400, 'Название скрипта слишком длинное')
  return text
}

function cleanScriptBody(value: unknown): string {
  if (value == null) return ''
  if (typeof value !== 'string') throw new SupportError(400, 'Некорректный текст скрипта')
  const text = value.replace(/\u0000/g, '').trim()
  if (text.length > SCRIPT_MAX) throw new SupportError(400, 'Текст скрипта слишком длинный')
  return text
}

function emptyToNull(value: string): string | null {
  return value ? value : null
}

const CUSTOMER_CHANNEL_SQL = `c.channel IN ('website', 'telegram')`

export function operatorRoleLabel(role: string): string {
  const value = role.trim().toLowerCase()
  if (value === 'admin') return 'администратор'
  if (value === 'manager') return 'менеджер'
  return 'оператор'
}

/** Приписка только в Telegram. В body CRM имя не пишется. */
export function formatTelegramOperatorReply(name: string, role: string, body: string): string {
  const who = name.trim() || 'Сотрудник'
  return `${who}, ${operatorRoleLabel(role)}:\n${body}`
}

function cleanTelegramAccountKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(trimmed)) {
    throw new SupportError(400, 'Некорректный идентификатор Telegram-аккаунта')
  }
  return trimmed
}

function parseTelegramKey(websiteUserId: string | null | undefined): { accountKey: string | null; chatId: string } | null {
  if (!websiteUserId || !websiteUserId.startsWith('tg:')) return null
  const rest = websiteUserId.slice(3).trim()
  if (/^-?\d+$/.test(rest)) {
    return { accountKey: null, chatId: rest }
  }
  const match = rest.match(/^([a-zA-Z0-9_-]{1,40}):(-?\d+)$/)
  if (!match) return null
  return { accountKey: match[1], chatId: match[2] }
}

function telegramChatIdOf(websiteUserId: string | null | undefined): string | null {
  return parseTelegramKey(websiteUserId)?.chatId ?? null
}

function customerStatus(row: ConversationRow): 'open' | 'waiting' | 'closed' {
  if (row.status === 'closed') return 'closed'
  if (row.last_direction === 'out') return 'waiting'
  return 'open'
}

function customerMessage(row: ConversationRow) {
  if (!row.last_id || !row.last_body || !row.last_created || !row.last_direction) return undefined
  return {
    id: String(row.last_id),
    conversationId: row.public_id,
    sender: row.last_direction === 'out' ? 'operator' as const : 'customer' as const,
    text: row.last_body,
    createdAt: row.last_created,
    ...(row.last_operator_name ? { operatorName: row.last_operator_name } : {}),
  }
}

function presentCustomer(row: ConversationRow) {
  const lastMessage = customerMessage(row)
  return {
    id: row.public_id,
    topic: row.topic,
    subject: row.subject || topicLabel(row.topic),
    orderId: row.order_ref,
    status: customerStatus(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(lastMessage ? { lastMessage } : {}),
  }
}

function presentOperator(row: ConversationRow, staffId: number) {
  const awaitingReply = row.status !== 'closed' && row.last_direction === 'in'
  return {
    id: row.public_id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    topic: row.topic,
    topicLabel: topicLabel(row.topic),
    channel: row.channel === 'telegram' ? 'telegram' as const : 'website' as const,
    telegramAccountKey: row.channel === 'telegram' ? (row.telegram_account_key || null) : null,
    telegramAccountLabel: row.channel === 'telegram' ? (row.telegram_account_label || null) : null,
    customerAvatarUrl: row.customer_avatar
      ? `/api/chats/avatars/${encodeURIComponent(row.customer_avatar)}?token=${encodeURIComponent(signChatAttachmentToken(row.customer_avatar, 24 * 60 * 60))}`
      : null,
    orderRef: row.order_ref,
    crmOrderId: row.crm_order_id ?? null,
    crmOrderNumber: row.crm_order_number || null,
    status: row.status === 'closed' ? 'closed' as const : 'open' as const,
    assignedUserId: row.assigned_user_id,
    assignedUserName: row.assigned_name,
    mine: row.assigned_user_id === staffId,
    lastMessagePreview: row.last_message_preview || '',
    lastMessageAt: row.last_message_at,
    operatorUnread: Number(row.operator_unread || 0),
    awaitingReply,
    waitingSince: awaitingReply ? (row.waiting_since || row.last_message_at || null) : null,
  }
}

function presentStaff(row: ConversationRow, staffId: number) {
  const viewerIsLow = row.staff_low_id === staffId
  const peerName = (viewerIsLow ? row.staff_high_name : row.staff_low_name) || 'Сотрудник'
  const peerId = viewerIsLow ? row.staff_high_id : row.staff_low_id
  const unread = Number((viewerIsLow ? row.staff_low_unread : row.staff_high_unread) || 0)
  return {
    id: row.public_id,
    channel: 'staff' as const,
    customerName: peerName,
    customerEmail: null,
    customerPhone: null,
    topic: 'staff',
    topicLabel: 'Команда',
    orderRef: null,
    crmOrderId: null,
    crmOrderNumber: null,
    status: 'open' as const,
    assignedUserId: peerId,
    assignedUserName: peerName,
    mine: true,
    peerUserId: peerId,
    lastMessagePreview: row.last_message_preview || '',
    lastMessageAt: row.last_message_at,
    operatorUnread: unread,
    awaitingReply: unread > 0,
    waitingSince: null,
  }
}

function presentMessage(row: MessageRow, conversationId: string) {
  return {
    id: String(row.id),
    conversationId,
    sender: row.direction === 'out' ? 'operator' as const : 'customer' as const,
    text: row.body,
    createdAt: row.created_at,
    ...(row.operator_name ? { operatorName: row.operator_name } : {}),
  }
}

const CONVERSATION_SELECT = `
  SELECT
    c.id, c.public_id, c.channel, c.website_user_id, c.customer_name, c.customer_email,
    c.customer_phone, c.topic, c.subject, c.order_ref, c.status, c.assigned_user_id,
    c.last_message_at, c.last_message_preview, c.operator_unread, c.crm_order_id,
    c.staff_low_id, c.staff_high_id, c.staff_low_unread, c.staff_high_unread,
    c.telegram_account_key, c.telegram_account_label, c.customer_avatar,
    c.created_at, c.updated_at, c.closed_at,
    u.name AS assigned_name,
    lowu.name AS staff_low_name, highu.name AS staff_high_name,
    m.id AS last_id, m.body AS last_body, m.direction AS last_direction,
    m.created_at AS last_created, m.operator_name AS last_operator_name,
    CASE
      WHEN c.status != 'closed' AND m.direction = 'in' THEN COALESCE(
        (
          SELECT sm_in.created_at
          FROM support_messages sm_in
          WHERE sm_in.conversation_id = c.id
            AND sm_in.direction = 'in'
            AND sm_in.id > COALESCE(
              (
                SELECT MAX(sm_out.id)
                FROM support_messages sm_out
                WHERE sm_out.conversation_id = c.id
                  AND sm_out.direction = 'out'
              ),
              0
            )
          ORDER BY sm_in.id ASC
          LIMIT 1
        ),
        c.last_message_at
      )
      ELSE NULL
    END AS waiting_since
  FROM support_conversations c
  LEFT JOIN users u ON u.id = c.assigned_user_id
  LEFT JOIN users lowu ON lowu.id = c.staff_low_id
  LEFT JOIN users highu ON highu.id = c.staff_high_id
  LEFT JOIN support_messages m ON m.id = (
    SELECT id FROM support_messages WHERE conversation_id = c.id AND direction IN ('in', 'out') ORDER BY id DESC LIMIT 1
  )
`

async function withTx<T>(work: (db: Database) => Promise<T>): Promise<T> {
  const db = await getDb()
  await db.run('BEGIN IMMEDIATE')
  try {
    const value = await work(db)
    await db.run('COMMIT')
    return value
  } catch (error) {
    try { await db.run('ROLLBACK') } catch { /* already rolled back */ }
    throw error
  }
}

async function findRow(db: Database, publicIdValue: string, websiteUserId?: string): Promise<ConversationRow | undefined> {
  const params: Array<string> = [publicIdValue]
  let sql = `${CONVERSATION_SELECT} WHERE c.public_id = ? AND ${CUSTOMER_CHANNEL_SQL}`
  if (websiteUserId) {
    sql += ` AND c.channel = 'website' AND c.website_user_id = ?`
    params.push(websiteUserId)
  }
  return db.get<ConversationRow>(sql, ...params)
}

async function requireRow(db: Database, publicIdValue: string, websiteUserId?: string): Promise<ConversationRow> {
  const row = await findRow(db, publicIdValue, websiteUserId)
  if (!row) throw new SupportError(404, 'Чат не найден')
  return row
}

function assertWebsiteChat(row: ConversationRow) {
  if (row.channel === 'staff') throw new SupportError(409, 'Это личная переписка')
  if (row.channel !== 'website' && row.channel !== 'telegram') throw new SupportError(404, 'Чат не найден')
}

async function loadConversation(db: Database, publicIdValue: string): Promise<ConversationRow | undefined> {
  return db.get<ConversationRow>(`${CONVERSATION_SELECT} WHERE c.public_id = ?`, publicIdValue)
}

async function requireOperatorRow(db: Database, publicIdValue: string, staff: StaffActor): Promise<ConversationRow> {
  const row = await loadConversation(db, publicIdValue)
  if (!row) throw new SupportError(404, 'Чат не найден')
  if (row.channel === 'staff') {
    if (row.staff_low_id !== staff.id && row.staff_high_id !== staff.id) {
      throw new SupportError(404, 'Чат не найден')
    }
    return row
  }
  assertWebsiteChat(row)
  if (row.channel === 'telegram' && !canAccessTelegramChats(staff.role)) {
    throw new SupportError(403, 'Чаты Telegram недоступны для вашей роли')
  }
  return row
}

function cleanStaffUserId(value: unknown): number {
  const userId = Number(value)
  if (!Number.isInteger(userId) || userId <= 0) throw new SupportError(400, 'Выберите сотрудника')
  return userId
}

function isUniquePair(error: unknown): boolean {
  return String((error as Error)?.message || error).includes('UNIQUE')
}

async function insertEvent(db: Database, conversationId: number, type: string, actorId: number | null, payload?: Record<string, unknown>) {
  await db.run(
    'INSERT INTO support_events (conversation_id, type, actor_user_id, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    conversationId,
    type,
    actorId,
    payload ? JSON.stringify(payload) : null,
    nowIso(),
  )
}

function missingSchema(error: unknown): boolean {
  const message = String((error as Error)?.message || error)
  return message.includes('no such table') || message.includes('no such column')
}

function phoneTail(phone: string | null | undefined): string | null {
  const digits = String(phone || '').replace(/\D/g, '')
  if (digits.length < 6 || digits.length > 15) return null
  return digits.length > 9 ? digits.slice(-9) : digits
}

async function findCrmOrder(
  db: Database,
  orderRef: string | null,
  phone: string | null,
): Promise<{ id: number; number: string } | null> {
  if (orderRef) {
    try {
      const keys = orderLookupKeys(orderRef)
      for (const number of keys.numbers) {
        const byNumber = await db.get<{ id: number; number: string }>(
          'SELECT id, number FROM orders WHERE lower(trim(number)) = lower(?) LIMIT 1',
          number,
        )
        if (byNumber?.id) return { id: Number(byNumber.id), number: String(byNumber.number) }
      }
      for (const id of keys.ids) {
        const byId = await db.get<{ id: number; number: string }>(
          'SELECT id, number FROM orders WHERE id = ? LIMIT 1',
          id,
        )
        if (byId?.id) return { id: Number(byId.id), number: String(byId.number) }
      }
      return null
    } catch (error) {
      if (missingSchema(error)) return null
      throw error
    }
  }

  const tail = phoneTail(phone)
  if (!tail) return null
  const phoneSql = `replace(replace(replace(replace(replace(COALESCE(%s, ''), ' ', ''), '-', ''), '(', ''), ')', ''), '+', '') LIKE '%' || ? || '%'`
  try {
    const byOrderPhone = await db.get<{ id: number; number: string }>(
      `SELECT id, number FROM orders
       WHERE ${phoneSql.replace('%s', 'customerPhone')}
       ORDER BY id DESC LIMIT 1`,
      tail,
    )
    if (byOrderPhone?.id) return { id: Number(byOrderPhone.id), number: String(byOrderPhone.number) }
  } catch (error) {
    if (missingSchema(error)) return null
    throw error
  }

  try {
    const byCustomer = await db.get<{ id: number; number: string }>(
      `SELECT o.id, o.number FROM orders o
       INNER JOIN customers cu ON cu.id = o.customer_id
       WHERE ${phoneSql.replace('%s', 'cu.phone')}
       ORDER BY o.id DESC LIMIT 1`,
      tail,
    )
    if (byCustomer?.id) return { id: Number(byCustomer.id), number: String(byCustomer.number) }
  } catch (error) {
    if (missingSchema(error)) return null
    throw error
  }
  return null
}

async function rememberOrder(db: Database, row: ConversationRow): Promise<ConversationRow> {
  try {
    if (row.crm_order_id) {
      const saved = await db.get<{ number: string }>(
        'SELECT number FROM orders WHERE id = ?',
        row.crm_order_id,
      )
      return { ...row, crm_order_number: saved?.number ?? null }
    }
    const found = await findCrmOrder(db, row.order_ref, row.customer_phone)
    if (!found) return row
    await db.run(
      'UPDATE support_conversations SET crm_order_id = ? WHERE id = ? AND crm_order_id IS NULL',
      found.id,
      row.id,
    )
    return { ...row, crm_order_id: found.id, crm_order_number: found.number }
  } catch (error) {
    if (missingSchema(error)) return row
    throw error
  }
}

async function notifyCustomerWrote(row: ConversationRow, text: string, opened: boolean) {
  try {
    const db = await getDb()
    const table = await db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_inbox_notifications'`,
    )
    if (!table) return
    const staff = await db.all<Array<{ id: number }>>(
      `SELECT id FROM users
       WHERE COALESCE(is_active, 1) = 1 AND COALESCE(role, 'user') != 'viewer'`,
    )
    const userIds = staff.map((item) => Number(item.id))
    const ownerNote = !opened && row.assigned_name ? ` (ведёт ${row.assigned_name})` : ''
    await UserInboxNotificationService.createMany({
      userIds,
      type: opened ? 'support_opened' : 'support_customer_reply',
      title: opened ? 'Новое обращение' : 'Клиент ответил в диалоге',
      message: `${row.customer_name}${ownerNote}: ${preview(text)}`,
      payload: { path: `/adminpanel/chats?chat=${encodeURIComponent(row.public_id)}` },
    })
  } catch (error) {
    if (!missingSchema(error)) throw error
  }
}

async function notifyStaffMessage(peerId: number | null, staff: StaffActor, text: string, publicIdValue: string) {
  if (!peerId) return
  try {
    const db = await getDb()
    const table = await db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_inbox_notifications'`,
    )
    if (!table) return
    await UserInboxNotificationService.create({
      userId: peerId,
      type: 'support_staff',
      title: `Сообщение от ${staff.name}`,
      message: preview(text),
      payload: { path: `/adminpanel/chats?chat=${encodeURIComponent(publicIdValue)}&mode=team` },
      actorUserId: staff.id,
    })
  } catch (error) {
    if (!missingSchema(error)) throw error
  }
}

async function loadTelegramProfile(chatId: string): Promise<{
  name: string
  email: string | null
  phone: string | null
  orderId: number | null
  orderNumber: string | null
}> {
  let name = 'Клиент Telegram'
  let email: string | null = null
  let phone: string | null = null
  let orderId: number | null = null
  let orderNumber: string | null = null
  try {
    const db = await getDb()
    const columns = await db.all<Array<{ name: string }>>(`PRAGMA table_info(telegram_users)`)
    if (!columns.length) return { name, email, phone, orderId, orderNumber }
    const names = new Set(columns.map((column) => column.name))
    const user = await db.get<{
      first_name: string | null
      last_name: string | null
      username: string | null
      crm_customer_id: number | null
    }>(
      `SELECT first_name, last_name, username${names.has('crm_customer_id') ? ', crm_customer_id' : ''}
       FROM telegram_users WHERE chat_id = ?`,
      chatId,
    )
    const fromTelegram = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.username
    if (fromTelegram) name = fromTelegram
    const crmId = user?.crm_customer_id != null && Number(user.crm_customer_id) > 0
      ? Number(user.crm_customer_id)
      : null
    if (!crmId) return { name, email, phone, orderId, orderNumber }
    const customer = await db.get<{
      first_name: string | null
      last_name: string | null
      company_name: string | null
      phone: string | null
      email: string | null
    }>(
      `SELECT first_name, last_name, company_name, phone, email FROM customers WHERE id = ?`,
      crmId,
    )
    if (customer) {
      const person = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim()
      const picked = (customer.company_name || person || '').trim()
      if (picked) name = picked
      email = customer.email || null
      phone = customer.phone || null
    }
    const order = await db.get<{ id: number; number: string | null }>(
      `SELECT id, number FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 1`,
      crmId,
    )
    if (order?.id) {
      orderId = Number(order.id)
      orderNumber = order.number != null ? String(order.number) : null
    }
  } catch (error) {
    if (!missingSchema(error)) throw error
  }
  return { name, email, phone, orderId, orderNumber }
}

export class SupportService {
  static async listForCustomer(customer: WebsiteCustomer) {
    const db = await getDb()
    const rows = await db.all<ConversationRow[]>(
      `${CONVERSATION_SELECT}
       WHERE c.website_user_id = ? AND c.channel = 'website'
       ORDER BY c.last_message_at DESC
       LIMIT 100`,
      customer.id,
    )
    return { conversations: rows.map(presentCustomer) }
  }

  static async createForCustomer(customer: WebsiteCustomer, input: { topic: unknown; text: unknown; orderId?: unknown }) {
    const topic = cleanTopic(input.topic)
    const text = cleanMessage(input.text)
    const orderRef = cleanOrder(input.orderId)
    const normalizedText = normalizeForDedup(text)
    const createdAt = nowIso()
    const idValue = publicId()

    const saved = await withTx(async (db) => {
      const existingSameContext = await db.get<{ id: number; public_id: string }>(
        `SELECT id, public_id FROM support_conversations
         WHERE channel = 'website'
           AND website_user_id = ?
           AND status != 'closed'
           AND topic = ?
           AND LOWER(COALESCE(order_ref, '')) = LOWER(COALESCE(?, ''))
         ORDER BY datetime(last_message_at) DESC, id DESC
         LIMIT 1`,
        customer.id,
        topic,
        orderRef,
      )

      if (existingSameContext) {
        const recentInbound = await db.all<Array<{ body: string; created_at: string }>>(
          `SELECT body, created_at FROM support_messages
           WHERE conversation_id = ? AND direction = 'in'
           ORDER BY id DESC
           LIMIT 5`,
          existingSameContext.id,
        )
        const isDuplicate = recentInbound.some(
          (msg) =>
            normalizeForDedup(msg.body) === normalizedText &&
            isWithinWindow(msg.created_at, createdAt, CONVERSATION_DEDUP_WINDOW_MS),
        )
        if (isDuplicate) {
          const row = await requireRow(db, existingSameContext.public_id, customer.id)
          return { row, opened: false, notify: false }
        }

        await db.run(
          `UPDATE support_conversations
           SET customer_name = ?, customer_email = ?, customer_phone = ?,
               last_message_at = ?, last_message_preview = ?,
               operator_unread = operator_unread + 1, updated_at = ?
           WHERE id = ?`,
          customer.name,
          emptyToNull(customer.email),
          emptyToNull(customer.phone),
          createdAt,
          preview(text),
          createdAt,
          existingSameContext.id,
        )
        await db.run(
          `INSERT INTO support_messages (conversation_id, direction, body, created_at) VALUES (?, 'in', ?, ?)`,
          existingSameContext.id,
          text,
          createdAt,
        )
        const row = await requireRow(db, existingSameContext.public_id, customer.id)
        return { row, opened: false, notify: true }
      }

      const recentOpenInbound = await db.all<Array<{ public_id: string; body: string; created_at: string }>>(
        `SELECT c.public_id, m.body, m.created_at
         FROM support_messages m
         INNER JOIN support_conversations c ON c.id = m.conversation_id
         WHERE c.channel = 'website'
           AND c.website_user_id = ?
           AND c.status != 'closed'
           AND m.direction = 'in'
         ORDER BY m.id DESC
         LIMIT 10`,
        customer.id,
      )
      const recentExactMatch = recentOpenInbound.find(
        (msg) =>
          normalizeForDedup(msg.body) === normalizedText &&
          isWithinWindow(msg.created_at, createdAt, CONVERSATION_DEDUP_WINDOW_MS),
      )
      if (recentExactMatch) {
        const row = await requireRow(db, recentExactMatch.public_id, customer.id)
        return { row, opened: false, notify: false }
      }

      const inserted = await db.run(
        `INSERT INTO support_conversations (
          public_id, channel, website_user_id, customer_name, customer_email, customer_phone,
          topic, subject, order_ref, status, last_message_at, last_message_preview,
          customer_unread, operator_unread, created_at, updated_at
        ) VALUES (?, 'website', ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, 0, 1, ?, ?)`,
        idValue,
        customer.id,
        customer.name,
        emptyToNull(customer.email),
        emptyToNull(customer.phone),
        topic,
        topicLabel(topic),
        orderRef,
        createdAt,
        preview(text),
        createdAt,
        createdAt,
      )
      const conversationId = Number(inserted.lastID)
      await db.run(
        `INSERT INTO support_messages (conversation_id, direction, body, created_at) VALUES (?, 'in', ?, ?)`,
        conversationId,
        text,
        createdAt,
      )
      await insertEvent(db, conversationId, 'opened', null, { topic })
      const row = await requireRow(db, idValue, customer.id)
      return { row, opened: true, notify: true }
    })
    const linked = await rememberOrder(await getDb(), saved.row)
    if (saved.notify) {
      await notifyCustomerWrote(linked, text, saved.opened)
      publishSupportChatEvent({
        type: 'message_created',
        conversationId: linked.public_id,
        channel: 'website',
      })
    }
    return { conversation: presentCustomer(linked) }
  }

  static async listMessagesForCustomer(customer: WebsiteCustomer, publicIdValue: string) {
    const db = await getDb()
    const row = await requireRow(db, publicIdValue, customer.id)
    await db.run('UPDATE support_conversations SET customer_unread = 0 WHERE id = ?', row.id)
    const messages = await db.all<MessageRow[]>(
      `SELECT id, direction, body, operator_name, created_at
       FROM support_messages WHERE conversation_id = ? AND direction IN ('in', 'out') ORDER BY id ASC LIMIT 500`,
      row.id,
    )
    return { messages: messages.map((message) => presentMessage(message, row.public_id)) }
  }

  static async addCustomerMessage(customer: WebsiteCustomer, publicIdValue: string, textValue: unknown) {
    const text = cleanMessage(textValue)
    const normalizedText = normalizeForDedup(text)
    const createdAt = nowIso()
    const saved = await withTx(async (db) => {
      const row = await requireRow(db, publicIdValue, customer.id)
      const latest = await db.get<MessageRow>(
        `SELECT id, direction, body, operator_name, created_at
         FROM support_messages
         WHERE conversation_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        row.id,
      )
      if (
        latest &&
        latest.direction === 'in' &&
        normalizeForDedup(latest.body) === normalizedText &&
        isWithinWindow(latest.created_at, createdAt, CUSTOMER_MESSAGE_DEDUP_WINDOW_MS)
      ) {
        return {
          publicId: row.public_id,
          duplicate: true,
          message: presentMessage(latest, row.public_id),
        }
      }

      const reopened = row.status === 'closed'
      await db.run(
        `UPDATE support_conversations
         SET customer_name = ?, customer_email = ?, customer_phone = ?,
             status = 'open', closed_at = NULL, last_message_at = ?, last_message_preview = ?,
             operator_unread = operator_unread + 1, updated_at = ?
         WHERE id = ?`,
        customer.name,
        emptyToNull(customer.email),
        emptyToNull(customer.phone),
        createdAt,
        preview(text),
        createdAt,
        row.id,
      )
      const inserted = await db.run(
        `INSERT INTO support_messages (conversation_id, direction, body, created_at) VALUES (?, 'in', ?, ?)`,
        row.id,
        text,
        createdAt,
      )
      if (reopened) await insertEvent(db, row.id, 'reopened', null)
      return {
        publicId: row.public_id,
        duplicate: false,
        message: presentMessage({
          id: Number(inserted.lastID),
          direction: 'in',
          body: text,
          operator_name: null,
          created_at: createdAt,
        }, row.public_id),
      }
    })
    if (!saved.duplicate) {
      const fresh = await requireRow(await getDb(), saved.publicId, customer.id)
      const linked = await rememberOrder(await getDb(), fresh)
      await notifyCustomerWrote(linked, text, false)
      publishSupportChatEvent({
        type: 'message_created',
        conversationId: linked.public_id,
        channel: 'website',
      })
    }
    return { message: saved.message }
  }

  static async listStaff(staff: StaffActor) {
    const db = await getDb()
    const rows = await db.all<ConversationRow[]>(
      `${CONVERSATION_SELECT}
       WHERE c.channel = 'staff' AND (c.staff_low_id = ? OR c.staff_high_id = ?)
       ORDER BY c.last_message_at DESC
       LIMIT 100`,
      staff.id,
      staff.id,
    )
    return { conversations: rows.map((row) => presentStaff(row, staff.id)) }
  }

  static async openStaffThread(staff: StaffActor, userIdValue: unknown) {
    const userId = cleanStaffUserId(userIdValue)
    if (userId === staff.id) throw new SupportError(400, 'Нельзя написать самому себе')
    const db = await getDb()
    const target = await db.get<{ id: number; name: string }>(
      `SELECT id, name FROM users
       WHERE id = ? AND COALESCE(is_active, 1) = 1 AND COALESCE(role, 'user') != 'viewer'`,
      userId,
    )
    if (!target) throw new SupportError(400, 'Сотрудник не найден')
    const low = Math.min(staff.id, target.id)
    const high = Math.max(staff.id, target.id)
    const existing = await db.get<{ public_id: string }>(
      `SELECT public_id FROM support_conversations
       WHERE channel = 'staff' AND staff_low_id = ? AND staff_high_id = ?`,
      low,
      high,
    )
    if (existing) {
      const row = await loadConversation(db, existing.public_id)
      if (!row) throw new SupportError(404, 'Чат не найден')
      return { conversation: presentStaff(row, staff.id) }
    }
    const createdAt = nowIso()
    const idValue = publicId()
    const lowName = low === staff.id ? staff.name : target.name
    const highName = high === staff.id ? staff.name : target.name
    try {
      await withTx(async (tx) => {
        await tx.run(
          `INSERT INTO support_conversations (
            public_id, channel, website_user_id, customer_name, topic, subject, status,
            staff_low_id, staff_high_id, staff_low_unread, staff_high_unread,
            last_message_at, last_message_preview, customer_unread, operator_unread,
            created_at, updated_at
          ) VALUES (?, 'staff', ?, ?, 'staff', 'Личная переписка', 'open', ?, ?, 0, 0, ?, '', 0, 0, ?, ?)`,
          idValue,
          `staff:${low}:${high}`,
          `${lowName} · ${highName}`,
          low,
          high,
          createdAt,
          createdAt,
          createdAt,
        )
      })
    } catch (error) {
      if (!isUniquePair(error)) throw error
    }
    const row = await db.get<{ public_id: string }>(
      `SELECT public_id FROM support_conversations
       WHERE channel = 'staff' AND staff_low_id = ? AND staff_high_id = ?`,
      low,
      high,
    )
    if (!row) throw new SupportError(404, 'Чат не найден')
    const loaded = await loadConversation(db, row.public_id)
    if (!loaded) throw new SupportError(404, 'Чат не найден')
    return { conversation: presentStaff(loaded, staff.id) }
  }

  static async listTelegramAccounts(staff: StaffActor) {
    if (!canAccessTelegramChats(staff.role)) {
      throw new SupportError(403, 'Чаты Telegram недоступны для вашей роли')
    }
    const db = await getDb()
    const map = new Map<string, { key: string; label: string; count: number }>()

    const fromTable = await db.all<Array<{ account_key: string; label: string }>>(
      `SELECT account_key, label FROM telegram_accounts WHERE is_active = 1 ORDER BY id ASC`,
    ).catch(() => [])

    for (const row of fromTable) {
      map.set(row.account_key, {
        key: row.account_key,
        label: row.label,
        count: 0,
      })
    }

    const fromConvs = await db.all<Array<{ account_key: string | null; label: string | null; open_count: number }>>(
      `SELECT
         COALESCE(telegram_account_key, 'bot') AS account_key,
         MAX(telegram_account_label) AS label,
         SUM(CASE WHEN status != 'closed' THEN 1 ELSE 0 END) AS open_count
       FROM support_conversations
       WHERE channel = 'telegram'
       GROUP BY COALESCE(telegram_account_key, 'bot')`,
    )

    for (const row of fromConvs) {
      const key = row.account_key || 'bot'
      const existing = map.get(key)
      const label = row.label?.trim() || existing?.label || (key === 'bot' ? 'Telegram Бот' : key)
      map.set(key, {
        key,
        label,
        count: Number(row.open_count || 0),
      })
    }

    return { accounts: Array.from(map.values()) }
  }

  static async listForOperator(
    staff: StaffActor,
    filterValue: unknown,
    channelValue?: unknown,
    accountKeyValue?: unknown,
    searchValue?: unknown,
    pagination?: { limit?: unknown; offset?: unknown },
  ) {
    const filter = typeof filterValue === 'string' && FILTERS.has(filterValue as ChatFilter)
      ? filterValue as ChatFilter
      : null
    if (!filter) throw new SupportError(400, 'Неизвестный фильтр')
    const requestedChannel = channelValue === 'website' || channelValue === 'telegram' ? channelValue : null
    const canTelegram = canAccessTelegramChats(staff.role)
    if (requestedChannel === 'telegram' && !canTelegram) {
      throw new SupportError(403, 'Чаты Telegram недоступны для вашей роли')
    }
    const channel = canTelegram ? requestedChannel : 'website'
    const accountKey = channel === 'telegram' ? cleanTelegramAccountKey(accountKeyValue) : null
    const rawSearch = typeof searchValue === 'string' ? searchValue.trim().slice(0, 100) : ''
    const channelSql = channel ? `c.channel = '${channel}'` : CUSTOMER_CHANNEL_SQL
    const countChannelSql = channel ? `channel = '${channel}'` : `channel IN ('website', 'telegram')`
    const accountSql = accountKey
      ? accountKey === 'bot'
        ? ` AND (c.telegram_account_key = 'bot' OR c.telegram_account_key IS NULL)`
        : ` AND c.telegram_account_key = ?`
      : ''
    const countAccountSql = accountKey
      ? accountKey === 'bot'
        ? ` AND (telegram_account_key = 'bot' OR telegram_account_key IS NULL)`
        : ` AND telegram_account_key = ?`
      : ''
    const db = await getDb()
    const ftsQuery = rawSearch ? buildFtsPrefixQuery(rawSearch) : ''
    const useFts = Boolean(rawSearch && ftsQuery && (await hasMessagesFtsTable(db)))
    const searchSql = rawSearch
      ? useFts
        ? ` AND (
             c.customer_name LIKE ?
             OR c.customer_phone LIKE ?
             OR c.customer_email LIKE ?
             OR c.order_ref LIKE ?
             OR c.last_message_preview LIKE ?
             OR EXISTS (
               SELECT 1 FROM support_messages_fts fts
               JOIN support_messages sm ON sm.id = fts.rowid
               WHERE sm.conversation_id = c.id AND support_messages_fts MATCH ?
             )
           )`
        : ` AND (
             c.customer_name LIKE ?
             OR c.customer_phone LIKE ?
             OR c.customer_email LIKE ?
             OR c.order_ref LIKE ?
             OR c.last_message_preview LIKE ?
             OR EXISTS (
               SELECT 1 FROM support_messages sm
               WHERE sm.conversation_id = c.id AND sm.body LIKE ?
             )
           )`
      : ''
    const where = filter === 'unassigned'
      ? `${channelSql}${accountSql}${searchSql} AND c.status != 'closed' AND c.assigned_user_id IS NULL`
      : filter === 'unanswered'
        ? `${channelSql}${accountSql}${searchSql} AND c.status != 'closed' AND m.direction = 'in'`
        : filter === 'mine'
          ? `${channelSql}${accountSql}${searchSql} AND c.status != 'closed' AND c.assigned_user_id = ?`
          : filter === 'closed'
            ? `${channelSql}${accountSql}${searchSql} AND c.status = 'closed'`
            : `${channelSql}${accountSql}${searchSql} AND c.status != 'closed'`
    const params: unknown[] = []
    if (accountKey && accountKey !== 'bot') params.push(accountKey)
    if (rawSearch) {
      const pattern = `%${rawSearch}%`
      params.push(pattern, pattern, pattern, pattern, pattern, useFts ? ftsQuery : pattern)
    }
    const rawLimit = Number(pagination?.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(10, Math.floor(rawLimit))) : 50
    const rawOffset = Number(pagination?.offset)
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0
    if (filter === 'mine') params.push(staff.id)
    const fetchedRows = await db.all<ConversationRow[]>(
      `${CONVERSATION_SELECT} WHERE ${where} ORDER BY c.last_message_at DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    )
    const hasMore = fetchedRows.length > limit
    const rows = hasMore ? fetchedRows.slice(0, limit) : fetchedRows
    const countParams: unknown[] = []
    if (accountKey && accountKey !== 'bot') countParams.push(accountKey)
    const count = await db.get<{ c: number }>(
      `SELECT COUNT(1) as c FROM support_conversations
       WHERE ${countChannelSql}${countAccountSql} AND status != 'closed' AND assigned_user_id IS NULL`,
      ...countParams,
    )
    const unansweredRow = await db.get<{ c: number }>(
      `SELECT COUNT(1) as c
       FROM support_conversations c
       WHERE ${channelSql}${accountSql}
         AND c.status != 'closed'
         AND (
           SELECT direction FROM support_messages sm
           WHERE sm.conversation_id = c.id AND sm.direction IN ('in', 'out')
           ORDER BY sm.id DESC LIMIT 1
         ) = 'in'`,
      ...countParams,
    )
    const hasReads = await hasConversationReadsTable(db)
    const unreadByConv = new Map<number, number>()
    if (hasReads && rows.length > 0) {
      const ids = rows.filter((r) => r.channel !== 'staff').map((r) => r.id)
      if (ids.length > 0) {
        const idPlaceholders = ids.map(() => '?').join(', ')
        const unreadRows = await db.all<Array<{ conversation_id: number; unread_count: number }>>(
          `SELECT sm.conversation_id, COUNT(1) AS unread_count
           FROM support_messages sm
           LEFT JOIN support_conversation_reads r
             ON r.conversation_id = sm.conversation_id AND r.user_id = ?
           WHERE sm.conversation_id IN (${idPlaceholders})
             AND sm.direction = 'in'
             AND sm.id > COALESCE(r.last_read_message_id, 0)
           GROUP BY sm.conversation_id`,
          staff.id,
          ...ids,
        )
        for (const u of unreadRows) {
          unreadByConv.set(u.conversation_id, Number(u.unread_count || 0))
        }
      }
    }
    return {
      conversations: rows.map((row) =>
        presentOperator(
          hasReads && row.channel !== 'staff'
            ? { ...row, operator_unread: unreadByConv.get(row.id) ?? 0 }
            : row,
          staff.id,
        ),
      ),
      unassignedCount: Number(count?.c || 0),
      unansweredCount: Number(unansweredRow?.c || 0),
      hasMore,
      nextOffset: hasMore ? offset + rows.length : null,
    }
  }

  static async getForOperator(
    staff: StaffActor,
    publicIdValue: string,
    pagination?: { beforeId?: unknown; limit?: unknown },
  ) {
    const db = await getDb()
    const loaded = await requireOperatorRow(db, publicIdValue, staff)
    const rawLimit = Number(pagination?.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(20, Math.floor(rawLimit))) : 100
    const rawBeforeId = Number(pagination?.beforeId)
    const beforeId = Number.isInteger(rawBeforeId) && rawBeforeId > 0 ? rawBeforeId : null

    const loadMessagesPage = async (conversationId: number) => {
      const fetched = beforeId
        ? await db.all<MessageRow[]>(
            `SELECT id, direction, body, operator_name, operator_user_id, created_at,
                    attachment_name, attachment_mime, attachment_size, attachment_file
             FROM support_messages
             WHERE conversation_id = ? AND id < ?
             ORDER BY id DESC LIMIT ?`,
            conversationId,
            beforeId,
            limit + 1,
          )
        : await db.all<MessageRow[]>(
            `SELECT id, direction, body, operator_name, operator_user_id, created_at,
                    attachment_name, attachment_mime, attachment_size, attachment_file
             FROM support_messages
             WHERE conversation_id = ?
             ORDER BY id DESC LIMIT ?`,
            conversationId,
            limit + 1,
          )
      const hasMoreMessages = fetched.length > limit
      const pageRows = (hasMoreMessages ? fetched.slice(0, limit) : fetched).reverse()
      const oldestMessageId = pageRows.length > 0 ? String(pageRows[0].id) : null
      return { pageRows, hasMoreMessages, oldestMessageId }
    }

    if (loaded.channel === 'staff') {
      if (!beforeId) {
        await db.run(
          `UPDATE support_conversations
           SET staff_low_unread = CASE WHEN staff_low_id = ? THEN 0 ELSE staff_low_unread END,
               staff_high_unread = CASE WHEN staff_high_id = ? THEN 0 ELSE staff_high_unread END
           WHERE id = ?`,
          staff.id,
          staff.id,
          loaded.id,
        )
      }
      const cleared = !beforeId
        ? {
            ...loaded,
            staff_low_unread: loaded.staff_low_id === staff.id ? 0 : loaded.staff_low_unread,
            staff_high_unread: loaded.staff_high_id === staff.id ? 0 : loaded.staff_high_unread,
          }
        : loaded
      const { pageRows: messages, hasMoreMessages, oldestMessageId } = await loadMessagesPage(loaded.id)
      return {
        conversation: presentStaff(cleared, staff.id),
        presence: getChatPresence(loaded.public_id, staff.id),
        hasMoreMessages,
        oldestMessageId,
        messages: messages.map((message) => {
          const attachment = presentAttachment(message)
          return {
            id: String(message.id),
            direction: message.operator_user_id === staff.id ? 'out' as const : 'in' as const,
            text: message.body,
            operatorName: message.operator_name,
            createdAt: message.created_at,
            ...(attachment ? { attachment } : {}),
          }
        }),
      }
    }
    const row = await rememberOrder(db, loaded)
    const { pageRows: messages, hasMoreMessages, oldestMessageId } = await loadMessagesPage(row.id)
    if (!beforeId) {
      const hasReads = await hasConversationReadsTable(db)
      if (hasReads) {
        let maxInId = 0
        for (const m of messages) {
          if (m.direction === 'in' && m.id > maxInId) maxInId = m.id
        }
        if (maxInId > 0) {
          await db.run(
            `INSERT INTO support_conversation_reads (conversation_id, user_id, last_read_message_id, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(conversation_id, user_id) DO UPDATE SET
               last_read_message_id = CASE
                 WHEN excluded.last_read_message_id > support_conversation_reads.last_read_message_id
                 THEN excluded.last_read_message_id
                 ELSE support_conversation_reads.last_read_message_id
               END,
               updated_at = excluded.updated_at`,
            row.id,
            staff.id,
            maxInId,
            nowIso(),
          )
        }
      }
      await db.run('UPDATE support_conversations SET operator_unread = 0 WHERE id = ?', row.id)
    }
    return {
      conversation: presentOperator(!beforeId ? { ...row, operator_unread: 0 } : row, staff.id),
      presence: getChatPresence(row.public_id, staff.id),
      hasMoreMessages,
      oldestMessageId,
      messages: messages.map((message) => {
        const attachment = presentAttachment(message)
        return {
          id: String(message.id),
          direction: message.direction === 'note'
            ? 'note' as const
            : message.direction === 'out'
              ? 'out' as const
              : 'in' as const,
          text: message.body,
          operatorName: message.operator_name,
          createdAt: message.created_at,
          ...(attachment ? { attachment } : {}),
        }
      }),
    }
  }

  static async addInternalNote(staff: StaffActor, publicIdValue: string, textValue: unknown) {
    const text = cleanMessage(textValue)
    const createdAt = nowIso()
    const result = await withTx(async (db) => {
      const current = await requireOperatorRow(db, publicIdValue, staff)
      assertWebsiteChat(current)
      const inserted = await db.run(
        `INSERT INTO support_messages (conversation_id, direction, body, operator_user_id, operator_name, created_at)
         VALUES (?, 'note', ?, ?, ?, ?)`,
        current.id,
        text,
        staff.id,
        staff.name,
        createdAt,
      )
      await db.run(
        `UPDATE support_conversations SET updated_at = ? WHERE id = ?`,
        createdAt,
        current.id,
      )
      const row = await requireRow(db, publicIdValue)
      return {
        row,
        message: {
          id: String(inserted.lastID),
          direction: 'note' as const,
          text,
          operatorName: staff.name,
          createdAt,
        },
      }
    })
    publishSupportChatEvent({
      type: 'message_created',
      conversationId: result.row.public_id,
      channel: result.row.channel === 'telegram' ? 'telegram' : 'website',
      telegramAccountKey: result.row.telegram_account_key || null,
    })
    return {
      conversation: presentOperator(result.row, staff.id),
      message: result.message,
    }
  }

  static async claim(staff: StaffActor, publicIdValue: string, options?: { takeOver?: boolean }) {
    const takeOver = Boolean(options?.takeOver)
    const row = await withTx(async (db) => {
      const current = await requireOperatorRow(db, publicIdValue, staff)
      assertWebsiteChat(current)
      if (current.status === 'closed') throw new SupportError(409, 'Чат закрыт')
      if (current.assigned_user_id === staff.id) return current
      if (current.assigned_user_id != null && !takeOver) {
        const who = current.assigned_name || 'другой оператор'
        throw new SupportError(409, `Чат уже ведёт ${who}`)
      }
      const updated = takeOver
        ? await db.run(
            `UPDATE support_conversations
             SET assigned_user_id = ?, updated_at = ?
             WHERE id = ? AND status != 'closed'`,
            staff.id,
            nowIso(),
            current.id,
          )
        : await db.run(
            `UPDATE support_conversations
             SET assigned_user_id = ?, updated_at = ?
             WHERE id = ? AND status != 'closed' AND assigned_user_id IS NULL`,
            staff.id,
            nowIso(),
            current.id,
          )
      if (!updated.changes) {
        const latest = await requireRow(db, publicIdValue)
        if (latest.status === 'closed') throw new SupportError(409, 'Чат закрыт')
        const who = latest.assigned_name || 'другой оператор'
        throw new SupportError(409, `Чат уже ведёт ${who}`)
      }
      if (current.assigned_user_id != null) {
        await insertEvent(db, current.id, 'taken_over', staff.id, {
          fromUserId: current.assigned_user_id,
          fromName: current.assigned_name,
        })
      } else {
        await insertEvent(db, current.id, 'claimed', staff.id)
      }
      return requireRow(db, publicIdValue)
    })
    publishSupportChatEvent({
      type: 'conversation_updated',
      conversationId: row.public_id,
      channel: row.channel === 'telegram' ? 'telegram' : 'website',
      telegramAccountKey: row.telegram_account_key,
    })
    return { conversation: presentOperator(row, staff.id) }
  }

  static async transfer(staff: StaffActor, publicIdValue: string, userIdValue: unknown) {
    const userId = Number(userIdValue)
    if (!Number.isInteger(userId) || userId <= 0) throw new SupportError(400, 'Выберите сотрудника')
    const row = await withTx(async (db) => {
      const target = await db.get<{ id: number; name: string }>(
        `SELECT id, name FROM users
         WHERE id = ? AND COALESCE(is_active, 1) = 1 AND COALESCE(role, 'user') != 'viewer'`,
        userId,
      )
      if (!target) throw new SupportError(400, 'Сотрудник не найден')
      const current = await requireOperatorRow(db, publicIdValue, staff)
      assertWebsiteChat(current)
      if (current.status === 'closed') throw new SupportError(409, 'Чат закрыт')
      assertAssigneeOrAdmin(current, staff, 'Передать чат может тот, кто его ведёт')
      if (current.assigned_user_id === target.id) return current
      await db.run(
        'UPDATE support_conversations SET assigned_user_id = ?, updated_at = ? WHERE id = ?',
        target.id,
        nowIso(),
        current.id,
      )
      await insertEvent(db, current.id, 'transferred', staff.id, { toUserId: target.id, toName: target.name })
      return requireRow(db, publicIdValue)
    })
    publishSupportChatEvent({
      type: 'conversation_updated',
      conversationId: row.public_id,
      channel: row.channel === 'telegram' ? 'telegram' : 'website',
      telegramAccountKey: row.telegram_account_key,
    })
    return { conversation: presentOperator(row, staff.id) }
  }

  static async release(staff: StaffActor, publicIdValue: string) {
    const row = await withTx(async (db) => {
      const current = await requireOperatorRow(db, publicIdValue, staff)
      assertWebsiteChat(current)
      if (current.assigned_user_id == null) return current
      assertAssigneeOrAdmin(current, staff, 'Снять чат может тот, кто его ведёт')
      await db.run(
        'UPDATE support_conversations SET assigned_user_id = NULL, updated_at = ? WHERE id = ?',
        nowIso(),
        current.id,
      )
      await insertEvent(db, current.id, 'released', staff.id)
      return requireRow(db, publicIdValue)
    })
    publishSupportChatEvent({
      type: 'conversation_updated',
      conversationId: row.public_id,
      channel: row.channel === 'telegram' ? 'telegram' : 'website',
      telegramAccountKey: row.telegram_account_key,
    })
    return { conversation: presentOperator(row, staff.id) }
  }

  static async close(staff: StaffActor, publicIdValue: string) {
    const closedAt = nowIso()
    const row = await withTx(async (db) => {
      const current = await requireOperatorRow(db, publicIdValue, staff)
      assertWebsiteChat(current)
      assertAssigneeOrAdmin(current, staff, 'Закрыть чат может тот, кто его ведёт')
      if (current.status !== 'closed') {
        await db.run(
          `UPDATE support_conversations SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?`,
          closedAt,
          closedAt,
          current.id,
        )
        await insertEvent(db, current.id, 'closed', staff.id)
      }
      return requireRow(db, publicIdValue)
    })
    publishSupportChatEvent({
      type: 'conversation_updated',
      conversationId: row.public_id,
      channel: row.channel === 'telegram' ? 'telegram' : 'website',
      telegramAccountKey: row.telegram_account_key,
    })
    return { conversation: presentOperator(row, staff.id) }
  }

  static async updatePresence(
    staff: StaffActor,
    publicIdValue: string,
    payload: { active?: boolean; typing?: boolean },
  ) {
    const db = await getDb()
    const current = await requireOperatorRow(db, publicIdValue, staff)
    const active = payload.active !== false
    const staffIds =
      current.channel === 'staff'
        ? [current.staff_low_id, current.staff_high_id].filter((id): id is number => id != null)
        : undefined
    const presence = updateChatPresence({
      conversationId: current.public_id,
      channel: current.channel === 'telegram' ? 'telegram' : current.channel === 'staff' ? 'staff' : 'website',
      telegramAccountKey: current.telegram_account_key,
      staffIds,
      userId: staff.id,
      name: staff.name,
      active,
      typing: Boolean(payload.typing),
    })
    return {
      ok: true,
      presence: presence.filter((entry) => entry.userId !== staff.id),
    }
  }

  static async deleteMessage(staff: StaffActor, publicIdValue: string, messageIdValue: unknown) {
    const msgId = Number(messageIdValue)
    if (!Number.isInteger(msgId) || msgId <= 0) {
      throw new SupportError(400, 'Некорректный ID сообщения')
    }
    const result = await withTx(async (db) => {
      const current = await requireOperatorRow(db, publicIdValue, staff)
      const msg = await db.get<{
        id: number
        direction: string
        operator_user_id: number | null
        attachment_file: string | null
      }>(
        `SELECT id, direction, operator_user_id, attachment_file
         FROM support_messages
         WHERE id = ? AND conversation_id = ?`,
        msgId,
        current.id,
      )
      if (!msg) throw new SupportError(404, 'Сообщение не найдено')
      if (msg.direction !== 'out' && msg.direction !== 'note' && staff.role !== 'admin') {
        throw new SupportError(403, 'Удалять можно только исходящие сообщения и заметки')
      }
      if (staff.role !== 'admin' && msg.operator_user_id !== staff.id) {
        throw new SupportError(403, 'Удалить можно только своё сообщение')
      }

      await db.run('DELETE FROM support_messages WHERE id = ? AND conversation_id = ?', msg.id, current.id)

      const latest = await db.get<{ body: string; created_at: string }>(
        `SELECT body, created_at
         FROM support_messages
         WHERE conversation_id = ? AND direction IN ('in', 'out')
         ORDER BY id DESC
         LIMIT 1`,
        current.id,
      )
      await db.run(
        `UPDATE support_conversations
         SET last_message_preview = ?,
             last_message_at = COALESCE(?, last_message_at),
             updated_at = ?
         WHERE id = ?`,
        latest ? preview(latest.body) : '',
        latest ? latest.created_at : null,
        nowIso(),
        current.id,
      )

      const updatedRow = await requireRow(db, publicIdValue)
      return {
        row: updatedRow,
        attachmentFile: msg.attachment_file,
        deletedId: String(msg.id),
      }
    })

    if (result.attachmentFile) {
      safeUnlinkChatAttachment(resolveChatAttachmentPath(result.attachmentFile))
    }

    const channel =
      result.row.channel === 'telegram'
        ? 'telegram'
        : result.row.channel === 'staff'
          ? 'staff'
          : 'website'
    const staffIds =
      channel === 'staff'
        ? [result.row.staff_low_id, result.row.staff_high_id].filter((id): id is number => id != null)
        : undefined
    publishSupportChatEvent({
      type: 'conversation_updated',
      conversationId: result.row.public_id,
      channel,
      telegramAccountKey: result.row.telegram_account_key,
      staffIds,
    })

    return {
      ok: true,
      deletedId: result.deletedId,
      conversation:
        channel === 'staff'
          ? presentStaff(result.row, staff.id)
          : presentOperator(result.row, staff.id),
    }
  }

  static async addOperatorMessage(
    staff: StaffActor,
    publicIdValue: string,
    textValue: unknown,
    attachment?: SavedChatAttachment,
  ) {
    const rawCaption = typeof textValue === 'string' ? textValue.replace(/\u0000/g, '').trim() : ''
    const text = attachment
      ? (rawCaption ? cleanMessage(rawCaption) : attachmentFallbackLabel(attachment.originalName, attachment.mimeType))
      : cleanMessage(textValue)
    const normalizedText = normalizeForDedup(text)
    const createdAt = nowIso()
    const result = await withTx(async (db) => {
      const current = await requireOperatorRow(db, publicIdValue, staff)
      const latest = await db.get<MessageRow>(
        `SELECT id, direction, body, operator_user_id, operator_name, created_at
         FROM support_messages
         WHERE conversation_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        current.id,
      )
      if (current.channel === 'staff') {
        if (
          latest &&
          latest.direction === 'out' &&
          latest.operator_user_id === staff.id &&
          normalizeForDedup(latest.body) === normalizedText &&
          isWithinWindow(latest.created_at, createdAt, OPERATOR_MESSAGE_DEDUP_WINDOW_MS)
        ) {
          return {
            duplicate: true,
            staffMessage: true,
            telegramChatId: null as string | null,
          telegramAccountKey: null as string | null,
            peerId: current.staff_low_id === staff.id ? current.staff_high_id : current.staff_low_id,
            publicId: current.public_id,
            conversation: presentStaff(current, staff.id),
            message: {
              id: String(latest.id),
              direction: 'out' as const,
              text: latest.body,
              operatorName: latest.operator_name || staff.name,
              createdAt: latest.created_at,
            },
          }
        }
        const inserted = await db.run(
          `INSERT INTO support_messages (conversation_id, direction, body, operator_user_id, operator_name, created_at)
           VALUES (?, 'out', ?, ?, ?, ?)`,
          current.id,
          text,
          staff.id,
          staff.name,
          createdAt,
        )
        await db.run(
          `UPDATE support_conversations
           SET last_message_at = ?, last_message_preview = ?, updated_at = ?,
               staff_low_unread = CASE WHEN staff_low_id = ? THEN 0 ELSE staff_low_unread + 1 END,
               staff_high_unread = CASE WHEN staff_high_id = ? THEN 0 ELSE staff_high_unread + 1 END
           WHERE id = ?`,
          createdAt,
          preview(text),
          createdAt,
          staff.id,
          staff.id,
          current.id,
        )
        const row = await requireOperatorRow(db, publicIdValue, staff)
        return {
          duplicate: false,
          staffMessage: true,
          telegramChatId: null as string | null,
          telegramAccountKey: null as string | null,
          peerId: row.staff_low_id === staff.id ? row.staff_high_id : row.staff_low_id,
          publicId: row.public_id,
          conversation: presentStaff(row, staff.id),
          message: {
            id: String(inserted.lastID),
            direction: 'out' as const,
            text,
            operatorName: staff.name,
            createdAt,
          },
        }
      }
      assertWebsiteChat(current)
      if (current.status === 'closed') throw new SupportError(409, 'Чат закрыт')
      if (
        latest &&
        latest.direction === 'out' &&
        latest.operator_user_id === staff.id &&
        normalizeForDedup(latest.body) === normalizedText &&
        isWithinWindow(latest.created_at, createdAt, OPERATOR_MESSAGE_DEDUP_WINDOW_MS)
      ) {
        return {
          duplicate: true,
          staffMessage: false,
          telegramChatId: null as string | null,
          telegramAccountKey: null as string | null,
          peerId: null as number | null,
          publicId: current.public_id,
          conversation: presentOperator(current, staff.id),
          message: {
            id: String(latest.id),
            direction: 'out' as const,
            text: latest.body,
            operatorName: latest.operator_name || staff.name,
            createdAt: latest.created_at,
          },
        }
      }
      if (current.assigned_user_id == null) {
        const claimed = await db.run(
          `UPDATE support_conversations
           SET assigned_user_id = ?, updated_at = ?
           WHERE id = ? AND assigned_user_id IS NULL AND status != 'closed'`,
          staff.id,
          createdAt,
          current.id,
        )
        if (!claimed.changes) throw new SupportError(409, 'Чат закрыт')
        await insertEvent(db, current.id, 'claimed', staff.id)
      } else if (current.assigned_user_id !== staff.id) {
        const takenOver = await db.run(
          `UPDATE support_conversations
           SET assigned_user_id = ?, updated_at = ?
           WHERE id = ? AND status != 'closed'`,
          staff.id,
          createdAt,
          current.id,
        )
        if (!takenOver.changes) throw new SupportError(409, 'Чат закрыт')
        await insertEvent(db, current.id, 'taken_over', staff.id, {
          fromUserId: current.assigned_user_id,
          fromName: current.assigned_name,
          via: 'reply',
        })
      }
      const inserted = await db.run(
        `INSERT INTO support_messages (
          conversation_id, direction, body, operator_user_id, operator_name, created_at,
          attachment_name, attachment_mime, attachment_size, attachment_file
        ) VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?)`,
        current.id,
        text,
        staff.id,
        staff.name,
        createdAt,
        attachment?.originalName ?? null,
        attachment?.mimeType ?? null,
        attachment?.size ?? null,
        attachment?.storedName ?? null,
      )
      await db.run(
        `UPDATE support_conversations
         SET last_message_at = ?, last_message_preview = ?, customer_unread = customer_unread + 1,
             operator_unread = 0, updated_at = ?
         WHERE id = ?`,
        createdAt,
        preview(text),
        createdAt,
        current.id,
      )
      const row = await requireRow(db, publicIdValue)
      const parsedTg = parseTelegramKey(row.website_user_id)
      const presentedAttachment = attachment
        ? presentAttachment({
            attachment_name: attachment.originalName,
            attachment_mime: attachment.mimeType,
            attachment_size: attachment.size,
            attachment_file: attachment.storedName,
          })
        : undefined
      return {
        duplicate: false,
        staffMessage: false,
        telegramChatId: parsedTg?.chatId ?? null,
        telegramAccountKey: parsedTg?.accountKey || row.telegram_account_key || null,
        peerId: null as number | null,
        publicId: row.public_id,
        conversation: presentOperator(row, staff.id),
        message: {
          id: String(inserted.lastID),
          direction: 'out' as const,
          text,
          operatorName: staff.name,
          createdAt,
          ...(presentedAttachment ? { attachment: presentedAttachment } : {}),
        },
      }
    })
    if (!result.duplicate && result.staffMessage) await notifyStaffMessage(result.peerId, staff, text, result.publicId)
    if (!result.duplicate && result.telegramChatId) {
      try {
        if (result.telegramAccountKey && result.telegramAccountKey !== 'bot') {
          const isFallbackCaption =
            attachment && text === attachmentFallbackLabel(attachment.originalName, attachment.mimeType)
          const rawOut = isFallbackCaption ? '' : text
          const outgoingText = rawOut && shouldPrefixMtprotoOperator()
            ? formatTelegramOperatorReply(staff.name, staff.role, rawOut)
            : rawOut
          if (attachment) {
            const fullPath = resolveChatAttachmentPath(attachment.storedName)
            if (fullPath && fs.existsSync(fullPath)) {
              await sendMediaViaMtprotoWorker({
                accountKey: result.telegramAccountKey,
                chatId: result.telegramChatId,
                caption: outgoingText || undefined,
                filePath: fullPath,
                fileName: attachment.originalName,
                mimeType: attachment.mimeType,
              })
            }
          } else {
            await sendViaMtprotoWorker({
              accountKey: result.telegramAccountKey,
              chatId: result.telegramChatId,
              text: outgoingText,
            })
          }
        } else {
          await TelegramService.sendMessageToUser(
            result.telegramChatId,
            formatTelegramOperatorReply(staff.name, staff.role, text),
          )
        }
      } catch (error) {
        console.error('Telegram reply saved, delivery failed', error)
      }
    }
    if (!result.duplicate) {
      publishSupportChatEvent({
        type: 'message_created',
        conversationId: result.publicId,
        channel: result.staffMessage
          ? 'staff'
          : result.telegramChatId
            ? 'telegram'
            : 'website',
        telegramAccountKey: result.telegramAccountKey,
        ...(result.staffMessage && result.peerId ? { staffIds: [staff.id, result.peerId] } : {}),
      })
    }
    return { conversation: result.conversation, message: result.message }
  }

  /**
   * Входящее или синхронизированное исходящее сообщение Telegram.
   * - Бот (без accountKey): ключ tg:<chat_id>
   * - Отдельный аккаунт (MTProto / Business / Provider): ключ tg:<accountKey>:<chat_id>
   */
  static async ingestTelegramChat(
    chatId: string,
    textValue: unknown,
    options?: {
      accountKey?: string | null
      accountLabel?: string | null
      customerName?: string | null
      customerPhone?: string | null
      direction?: 'in' | 'out'
      operatorName?: string | null
      attachment?: SavedChatAttachment | null
      createdAt?: string | null
      silent?: boolean
    },
  ) {
    const normalizedChatId = String(chatId).trim()
    if (!/^-?\d+$/.test(normalizedChatId)) throw new SupportError(400, 'Некорректный чат')
    const attachment = options?.attachment || null
    const rawCaption = typeof textValue === 'string' ? textValue.replace(/\u0000/g, '').trim() : ''
    const text = attachment
      ? (rawCaption ? cleanMessage(rawCaption) : attachmentFallbackLabel(attachment.originalName, attachment.mimeType))
      : cleanMessage(textValue)
    const accountKey = cleanTelegramAccountKey(options?.accountKey)
    const direction: 'in' | 'out' = options?.direction === 'out' ? 'out' : 'in'
    const silent = Boolean(options?.silent)
    const key = accountKey ? `tg:${accountKey}:${normalizedChatId}` : `tg:${normalizedChatId}`
    const accountLabel =
      typeof options?.accountLabel === 'string' && options.accountLabel.trim()
        ? options.accountLabel.trim().slice(0, 60)
        : null
    const baseProfile = await loadTelegramProfile(normalizedChatId)
    const profile = {
      ...baseProfile,
      name:
        typeof options?.customerName === 'string' && options.customerName.trim()
          ? options.customerName.trim().slice(0, 120)
          : baseProfile.name,
      phone:
        typeof options?.customerPhone === 'string' && options.customerPhone.trim()
          ? options.customerPhone.trim().slice(0, 40)
          : baseProfile.phone,
    }
    const operatorName =
      direction === 'out'
        ? (typeof options?.operatorName === 'string' && options.operatorName.trim()
            ? options.operatorName.trim().slice(0, 80)
            : accountLabel || 'Telegram')
        : null
    const parsedTs =
      typeof options?.createdAt === 'string' && Number.isFinite(Date.parse(options.createdAt))
        ? new Date(Date.parse(options.createdAt)).toISOString()
        : null
    const createdAt = parsedTs || nowIso()

    const saved = await withTx(async (db) => {
      let resolvedLabel = accountLabel
      if (accountKey && !resolvedLabel) {
        const accountRow = await db.get<{ label: string }>(
          `SELECT label FROM telegram_accounts WHERE account_key = ? LIMIT 1`,
          accountKey,
        ).catch(() => undefined)
        if (accountRow?.label) resolvedLabel = accountRow.label
      }

      const existing = await db.get<{ id: number; public_id: string; status: string }>(
        `SELECT id, public_id, status FROM support_conversations
         WHERE channel = 'telegram' AND website_user_id = ?
         ORDER BY datetime(last_message_at) DESC, id DESC
         LIMIT 1`,
        key,
      )
      if (existing) {
        if (silent) {
          const dup = await db.get<{ id: number }>(
            `SELECT id FROM support_messages
             WHERE conversation_id = ? AND direction = ? AND body = ?
               AND ABS(strftime('%s', created_at) - strftime('%s', ?)) <= 60
             LIMIT 1`,
            existing.id,
            direction,
            text,
            createdAt,
          )
          if (dup) {
            return { publicId: existing.public_id, created: false, duplicate: true }
          }
          await db.run(
            `INSERT INTO support_messages (
              conversation_id, direction, body, operator_name, created_at,
              attachment_name, attachment_mime, attachment_size, attachment_file
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            existing.id,
            direction,
            text,
            direction === 'out' ? operatorName || resolvedLabel || 'Telegram' : null,
            createdAt,
            attachment?.originalName ?? null,
            attachment?.mimeType ?? null,
            attachment?.size ?? null,
            attachment?.storedName ?? null,
          )
          await db.run(
            `UPDATE support_conversations
             SET customer_name = CASE WHEN customer_name LIKE 'Telegram %' OR customer_name = 'Клиент Telegram' THEN ? ELSE customer_name END,
                 customer_phone = COALESCE(customer_phone, ?),
                 telegram_account_key = COALESCE(?, telegram_account_key),
                 telegram_account_label = COALESCE(?, telegram_account_label),
                 last_message_at = CASE WHEN datetime(?) > datetime(last_message_at) THEN ? ELSE last_message_at END,
                 last_message_preview = CASE WHEN datetime(?) > datetime(last_message_at) THEN ? ELSE last_message_preview END,
                 updated_at = ?
             WHERE id = ?`,
            profile.name,
            profile.phone,
            accountKey,
            resolvedLabel,
            createdAt,
            createdAt,
            createdAt,
            preview(text),
            nowIso(),
            existing.id,
          )
          return { publicId: existing.public_id, created: false, duplicate: false }
        }

        if (direction === 'out') {
          const recentOut = await db.get<{ body: string; created_at: string; attachment_name: string | null }>(
            `SELECT body, created_at, attachment_name FROM support_messages
             WHERE conversation_id = ? AND direction = 'out'
             ORDER BY id DESC LIMIT 1`,
            existing.id,
          )
          if (
            recentOut &&
            !attachment &&
            !recentOut.attachment_name &&
            normalizeForDedup(recentOut.body) === normalizeForDedup(text) &&
            isWithinWindow(recentOut.created_at, createdAt, OPERATOR_MESSAGE_DEDUP_WINDOW_MS)
          ) {
            return { publicId: existing.public_id, created: false, duplicate: true }
          }
          await db.run(
            `UPDATE support_conversations
             SET customer_name = ?, customer_email = COALESCE(customer_email, ?), customer_phone = COALESCE(customer_phone, ?),
                 order_ref = COALESCE(order_ref, ?), crm_order_id = COALESCE(crm_order_id, ?),
                 telegram_account_key = COALESCE(?, telegram_account_key),
                 telegram_account_label = COALESCE(?, telegram_account_label),
                 last_message_at = ?, last_message_preview = ?,
                 operator_unread = 0, updated_at = ?
             WHERE id = ?`,
            profile.name,
            profile.email,
            profile.phone,
            profile.orderNumber,
            profile.orderId,
            accountKey,
            resolvedLabel,
            createdAt,
            preview(text),
            createdAt,
            existing.id,
          )
          await db.run(
            `INSERT INTO support_messages (
              conversation_id, direction, body, operator_name, created_at,
              attachment_name, attachment_mime, attachment_size, attachment_file
            ) VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?)`,
            existing.id,
            text,
            operatorName || resolvedLabel || 'Telegram',
            createdAt,
            attachment?.originalName ?? null,
            attachment?.mimeType ?? null,
            attachment?.size ?? null,
            attachment?.storedName ?? null,
          )
          return { publicId: existing.public_id, created: false, duplicate: false }
        }

        const reopened = existing.status === 'closed'
        await db.run(
          `UPDATE support_conversations
           SET customer_name = ?, customer_email = COALESCE(?, customer_email), customer_phone = COALESCE(?, customer_phone),
               order_ref = COALESCE(order_ref, ?), crm_order_id = COALESCE(crm_order_id, ?),
               telegram_account_key = COALESCE(?, telegram_account_key),
               telegram_account_label = COALESCE(?, telegram_account_label),
               status = 'open', closed_at = NULL, last_message_at = ?, last_message_preview = ?,
               operator_unread = operator_unread + 1, updated_at = ?
           WHERE id = ?`,
          profile.name,
          profile.email,
          profile.phone,
          profile.orderNumber,
          profile.orderId,
          accountKey,
          resolvedLabel,
          createdAt,
          preview(text),
          createdAt,
          existing.id,
        )
        await db.run(
          `INSERT INTO support_messages (
            conversation_id, direction, body, created_at,
            attachment_name, attachment_mime, attachment_size, attachment_file
          ) VALUES (?, 'in', ?, ?, ?, ?, ?, ?)`,
          existing.id,
          text,
          createdAt,
          attachment?.originalName ?? null,
          attachment?.mimeType ?? null,
          attachment?.size ?? null,
          attachment?.storedName ?? null,
        )
        if (reopened) await insertEvent(db, existing.id, 'reopened', null)
        return { publicId: existing.public_id, created: false, duplicate: false }
      }

      const idValue = publicId()
      const subject = resolvedLabel || 'Telegram'
      const inserted = await db.run(
        `INSERT INTO support_conversations (
          public_id, channel, website_user_id, customer_name, customer_email, customer_phone,
          topic, subject, order_ref, status, crm_order_id, last_message_at, last_message_preview,
          customer_unread, operator_unread, telegram_account_key, telegram_account_label,
          created_at, updated_at
        ) VALUES (?, 'telegram', ?, ?, ?, ?, 'other', ?, ?, 'open', ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        idValue,
        key,
        profile.name,
        profile.email,
        profile.phone,
        subject,
        profile.orderNumber,
        profile.orderId,
        createdAt,
        preview(text),
        direction === 'in' ? 1 : 0,
        accountKey,
        resolvedLabel,
        createdAt,
        createdAt,
      )
      await db.run(
        `INSERT INTO support_messages (
          conversation_id, direction, body, operator_name, created_at,
          attachment_name, attachment_mime, attachment_size, attachment_file
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        Number(inserted.lastID),
        direction,
        text,
        direction === 'out' ? operatorName || resolvedLabel || 'Telegram' : null,
        createdAt,
        attachment?.originalName ?? null,
        attachment?.mimeType ?? null,
        attachment?.size ?? null,
        attachment?.storedName ?? null,
      )
      await insertEvent(db, Number(inserted.lastID), 'opened', null, {
        channel: 'telegram',
        ...(accountKey ? { accountKey } : {}),
      })
      return { publicId: idValue, created: true, duplicate: false }
    })

    const row = await loadConversation(await getDb(), saved.publicId)
    if (!row) throw new SupportError(404, 'Чат не найден')
    const linked = await rememberOrder(await getDb(), row)
    if (!saved.duplicate && !silent && direction === 'in') {
      await notifyCustomerWrote(linked, text, saved.created)
    }
    if (!saved.duplicate && !silent) {
      publishSupportChatEvent({
        type: 'message_created',
        conversationId: linked.public_id,
        channel: 'telegram',
        telegramAccountKey: accountKey || linked.telegram_account_key || 'bot',
      })
    }
    return { id: linked.public_id, created: saved.created, duplicate: saved.duplicate }
  }

  static async saveTelegramAvatar(
    accountKey: string,
    chatId: string,
    storedName: string,
  ): Promise<boolean> {
    const db = await getDb()
    const key = cleanTelegramAccountKey(accountKey) || 'account_1'
    const normalizedChatId = String(chatId || '').trim()
    if (!normalizedChatId || !storedName) return false

    const scopedKey = `tg:${key}:${normalizedChatId}`
    const legacyKey = `tg:${normalizedChatId}`
    const row = await db.get<{ id: number; public_id: string; customer_avatar: string | null }>(
      `SELECT id, public_id, customer_avatar
       FROM support_conversations
       WHERE channel = 'telegram' AND (external_key = ? OR external_key = ?)
       ORDER BY CASE WHEN external_key = ? THEN 0 ELSE 1 END, id DESC
       LIMIT 1`,
      scopedKey,
      legacyKey,
      scopedKey,
    )
    if (!row) return false

    const previous = row.customer_avatar
    await db.run(
      `UPDATE support_conversations SET customer_avatar = ?, updated_at = ? WHERE id = ?`,
      storedName,
      nowIso(),
      row.id,
    )
    if (previous && previous !== storedName) {
      safeUnlinkChatAttachment(resolveChatAttachmentPath(previous))
    }
    publishSupportChatEvent({
      type: 'conversation_updated',
      conversationId: row.public_id,
      channel: 'telegram',
      telegramAccountKey: key,
    })
    return true
  }

  static async countAttention(staff: StaffActor) {
    const db = await getDb()
    const channelFilter = canAccessTelegramChats(staff.role)
      ? `c.channel IN ('website', 'telegram')`
      : `c.channel = 'website'`
    const row = await db.get<{ c: number }>(
      `SELECT (
         SELECT COUNT(1)
         FROM support_conversations c
         WHERE ${channelFilter}
           AND c.status != 'closed'
           AND (
             SELECT direction FROM support_messages
             WHERE conversation_id = c.id
             ORDER BY id DESC
             LIMIT 1
           ) = 'in'
       ) + (
         SELECT COUNT(1)
         FROM support_conversations
         WHERE channel = 'staff'
           AND (
             (staff_low_id = ? AND staff_low_unread > 0)
             OR (staff_high_id = ? AND staff_high_unread > 0)
           )
       ) AS c`,
      staff.id,
      staff.id,
    )
    return { count: Number(row?.c || 0) }
  }

  static async listOperators() {
    const db = await getDb()
    const rows = await db.all<Array<{ id: number; name: string }>>(
      `SELECT id, name FROM users
       WHERE COALESCE(is_active, 1) = 1 AND COALESCE(role, 'user') != 'viewer'
       ORDER BY name COLLATE NOCASE LIMIT 200`,
    )
    return { operators: rows }
  }

  static async listScripts() {
    const db = await getDb()
    const scripts = await db.all<Array<{ id: number; title: string; body: string; sort_order: number }>>(
      `SELECT id, title, body, sort_order FROM support_reply_scripts
       WHERE is_active = 1 ORDER BY sort_order ASC, id ASC`,
    )
    return { scripts }
  }

  static async createScript(input: { title: unknown; body: unknown }) {
    const title = cleanTitle(input.title)
    const body = cleanScriptBody(input.body)
    const db = await getDb()
    const inserted = await db.run(
      'INSERT INTO support_reply_scripts (title, body, sort_order) VALUES (?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM support_reply_scripts))',
      title,
      body,
    )
    return { script: { id: Number(inserted.lastID), title, body } }
  }

  static async updateScript(idValue: unknown, input: { title: unknown; body: unknown }) {
    const id = Number(idValue)
    if (!Number.isInteger(id) || id <= 0) throw new SupportError(404, 'Скрипт не найден')
    const title = cleanTitle(input.title)
    const body = cleanScriptBody(input.body)
    const db = await getDb()
    const updated = await db.run(
      `UPDATE support_reply_scripts SET title = ?, body = ?, updated_at = datetime('now') WHERE id = ? AND is_active = 1`,
      title,
      body,
      id,
    )
    if (!updated.changes) throw new SupportError(404, 'Скрипт не найден')
    return { script: { id, title, body } }
  }

  static async hideScript(idValue: unknown) {
    const id = Number(idValue)
    if (!Number.isInteger(id) || id <= 0) throw new SupportError(404, 'Скрипт не найден')
    const db = await getDb()
    const updated = await db.run(
      `UPDATE support_reply_scripts SET is_active = 0, updated_at = datetime('now') WHERE id = ? AND is_active = 1`,
      id,
    )
    if (!updated.changes) throw new SupportError(404, 'Скрипт не найден')
    return { ok: true }
  }
}
