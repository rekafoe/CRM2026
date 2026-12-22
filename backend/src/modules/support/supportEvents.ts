import crypto from 'crypto'
import { EventEmitter } from 'events'

export interface SupportChatRealtimeEvent {
  type: 'conversation_updated' | 'message_created'
  conversationId: string
  channel: 'website' | 'telegram' | 'staff'
  telegramAccountKey?: string | null
  staffIds?: number[]
  ts: string
}

const emitter = new EventEmitter()
emitter.setMaxListeners(200)

export function publishSupportChatEvent(event: Omit<SupportChatRealtimeEvent, 'ts'>): void {
  emitter.emit('chat', { ...event, ts: new Date().toISOString() })
}

export function subscribeSupportChatEvents(
  listener: (event: SupportChatRealtimeEvent) => void,
): () => void {
  emitter.on('chat', listener)
  return () => {
    emitter.off('chat', listener)
  }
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
