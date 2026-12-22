import crypto from 'crypto'
import { EventEmitter } from 'events'

export interface ChatPresenceEntry {
  userId: number
  name: string
  typing: boolean
  updatedAt: number
}

export interface SupportChatRealtimeEvent {
  type: 'conversation_updated' | 'message_created' | 'presence_updated'
  conversationId: string
  channel: 'website' | 'telegram' | 'staff'
  telegramAccountKey?: string | null
  staffIds?: number[]
  presence?: ChatPresenceEntry[]
  ts: string
}

/**
 * Pluggable realtime bus adapter.
 * Defaults to in-process EventEmitter (ideal for single-replica SQLite Railway deploy).
 * Swap in a Redis Pub/Sub implementation via setSupportEventBus() when scaling horizontally.
 */
export interface SupportEventBus {
  publish(event: SupportChatRealtimeEvent): void
  subscribe(listener: (event: SupportChatRealtimeEvent) => void): () => void
}

class InMemorySupportEventBus implements SupportEventBus {
  private readonly emitter = new EventEmitter()

  constructor() {
    this.emitter.setMaxListeners(200)
  }

  publish(event: SupportChatRealtimeEvent): void {
    this.emitter.emit('chat', event)
  }

  subscribe(listener: (event: SupportChatRealtimeEvent) => void): () => void {
    this.emitter.on('chat', listener)
    return () => {
      this.emitter.off('chat', listener)
    }
  }
}

let activeBus: SupportEventBus = new InMemorySupportEventBus()

export function setSupportEventBus(bus: SupportEventBus): void {
  activeBus = bus
}

export function publishSupportChatEvent(event: Omit<SupportChatRealtimeEvent, 'ts'>): void {
  activeBus.publish({ ...event, ts: new Date().toISOString() })
}

export function subscribeSupportChatEvents(
  listener: (event: SupportChatRealtimeEvent) => void,
): () => void {
  return activeBus.subscribe(listener)
}

const PRESENCE_TTL_MS = 30_000
const TYPING_TTL_MS = 6_000
const presenceByConversation = new Map<string, Map<number, ChatPresenceEntry>>()

function pruneConversationPresence(conversationId: string, now = Date.now()): ChatPresenceEntry[] {
  const map = presenceByConversation.get(conversationId)
  if (!map) return []
  const alive: ChatPresenceEntry[] = []
  for (const [userId, entry] of map.entries()) {
    if (now - entry.updatedAt > PRESENCE_TTL_MS) {
      map.delete(userId)
      continue
    }
    const typing = entry.typing && now - entry.updatedAt <= TYPING_TTL_MS
    alive.push({ ...entry, typing })
  }
  if (map.size === 0) {
    presenceByConversation.delete(conversationId)
  }
  return alive
}

export function getChatPresence(conversationId: string, excludeUserId?: number): ChatPresenceEntry[] {
  const alive = pruneConversationPresence(conversationId)
  if (excludeUserId == null) return alive
  return alive.filter((entry) => entry.userId !== excludeUserId)
}

export function updateChatPresence(params: {
  conversationId: string
  channel: 'website' | 'telegram' | 'staff'
  telegramAccountKey?: string | null
  staffIds?: number[]
  userId: number
  name: string
  active: boolean
  typing?: boolean
}): ChatPresenceEntry[] {
  const { conversationId, channel, telegramAccountKey, staffIds, userId, name, active, typing } = params
  let map = presenceByConversation.get(conversationId)
  if (!active) {
    if (map) {
      map.delete(userId)
      if (map.size === 0) presenceByConversation.delete(conversationId)
    }
  } else {
    if (!map) {
      map = new Map<number, ChatPresenceEntry>()
      presenceByConversation.set(conversationId, map)
    }
    map.set(userId, {
      userId,
      name: name || 'Сотрудник',
      typing: Boolean(typing),
      updatedAt: Date.now(),
    })
  }
  const presence = pruneConversationPresence(conversationId)
  publishSupportChatEvent({
    type: 'presence_updated',
    conversationId,
    channel,
    telegramAccountKey,
    staffIds,
    presence,
  })
  return presence
}

export interface StreamTokenPayload {
  userId: number
  role: string
  exp: number
}

function streamSigningKey(): string {
  return `chat-stream:${process.env.JWT_SECRET || process.env.TG_MTPROTO_INTERNAL_SECRET || 'change-me-in-production'}`
}

export function signSupportStreamToken(userId: number, role: string, ttlSec = 10 * 60): string {
  const payload: StreamTokenPayload = {
    userId,
    role,
    exp: Math.floor(Date.now() / 1000) + ttlSec,
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', streamSigningKey()).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export function verifySupportStreamToken(token: unknown): StreamTokenPayload | null {
  if (typeof token !== 'string' || !token) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [encoded, sigProvided] = parts
  const sigExpected = crypto.createHmac('sha256', streamSigningKey()).update(encoded).digest('base64url')
  const a = Buffer.from(sigProvided, 'utf8')
  const b = Buffer.from(sigExpected, 'utf8')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as StreamTokenPayload
    if (
      !parsed ||
      !Number.isInteger(parsed.userId) ||
      parsed.userId <= 0 ||
      typeof parsed.role !== 'string' ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}
