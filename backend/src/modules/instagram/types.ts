export interface InstagramAttachment {
  type: string
  url: string
  title?: string | null
}

export interface InstagramConversation {
  id: number
  igUserId: string
  igAccountId: string | null
  username: string | null
  fullName: string | null
  avatarUrl: string | null
  lastMessagePreview: string
  lastMessageAt: string
  lastIncomingAt: string | null
  unreadCount: number
  status: 'open' | 'archived'
  createdAt: string
  updatedAt: string
  /** Можно ли ответить в рамках 24-часового окна Meta */
  canReplyWindow: boolean
  awaitingReply: boolean
  waitingSince: string | null
}

export interface InstagramMessage {
  id: number
  conversationId: number
  igMessageId: string | null
  direction: 'in' | 'out'
  senderId: string | null
  senderName: string | null
  messageType: string
  text: string
  attachments: InstagramAttachment[]
  isEcho: boolean
  sentByUserId: number | null
  createdAt: string
}

export interface InstagramConfigStatus {
  webhookPath: string
  hasVerifyToken: boolean
  hasAppSecret: boolean
  hasAccessToken: boolean
  hasAccountId: boolean
  apiVersion: string
  readyToReceive: boolean
  readyToReply: boolean
}

export interface MetaWebhookAttachment {
  type?: string
  payload?: {
    url?: string
    title?: string
    sticker_id?: number
  }
}

export interface MetaWebhookMessagingEvent {
  sender?: { id?: string }
  recipient?: { id?: string }
  timestamp?: number | string
  message?: {
    mid?: string
    text?: string
    is_echo?: boolean
    is_deleted?: boolean
    is_unsupported?: boolean
    attachments?: MetaWebhookAttachment[]
    reply_to?: {
      mid?: string
      story?: {
        url?: string
        id?: string
      }
    }
  }
}

export interface MetaWebhookChange {
  field?: string
  value?: MetaWebhookMessagingEvent
}

export interface MetaWebhookEntry {
  id?: string
  time?: number
  messaging?: MetaWebhookMessagingEvent[]
  changes?: MetaWebhookChange[]
}

export interface MetaWebhookPayload {
  object?: string
  entry?: MetaWebhookEntry[]
}
