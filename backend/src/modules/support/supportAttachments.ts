import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import multer from 'multer'
import { uploadsDir } from '../../config/upload'

const defaultMaxMb = Number(process.env.SUPPORT_CHAT_MAX_ATTACHMENT_MB || 250)
export const SUPPORT_CHAT_MAX_ATTACHMENT_BYTES =
  (Number.isFinite(defaultMaxMb) && defaultMaxMb > 0 ? defaultMaxMb : 250) * 1024 * 1024

export const supportChatAttachmentsDir = path.join(uploadsDir, 'support-chats')

export interface SavedChatAttachment {
  storedName: string
  originalName: string
  mimeType: string
  size: number
}

export function ensureChatAttachmentsDir(): void {
  if (!fs.existsSync(supportChatAttachmentsDir)) {
    fs.mkdirSync(supportChatAttachmentsDir, { recursive: true })
  }
}

function safeOriginalName(raw: string | undefined | null): string {
  const base = path.basename(String(raw || 'file')).replace(/[\u0000-\u001F<>:"/\\|?*]+/g, '_').trim()
  return (base || 'file').slice(0, 180)
}

function extFromMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(';')[0].trim()
  const map: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'text/plain': '.txt',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'video/mp4': '.mp4',
  }
  return map[normalized] || ''
}

function safeExt(originalName: string, mimeType: string): string {
  const rawExt = path.extname(originalName).toLowerCase()
  if (/^\.[a-z0-9]{1,10}$/.test(rawExt)) return rawExt
  return extFromMime(mimeType)
}

export function createChatAttachmentMulter() {
  ensureChatAttachmentsDir()
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        ensureChatAttachmentsDir()
        cb(null, supportChatAttachmentsDir)
      } catch (err) {
        cb(err as Error, supportChatAttachmentsDir)
      }
    },
    filename: (_req, file, cb) => {
      const originalName = safeOriginalName(file.originalname)
      const mimeType = (file.mimetype || 'application/octet-stream').split(';')[0].trim().slice(0, 120)
      const ext = safeExt(originalName, mimeType)
      cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`)
    },
  })
  return multer({
    storage,
    limits: { fileSize: SUPPORT_CHAT_MAX_ATTACHMENT_BYTES },
  })
}

export function attachmentFromMulterFile(file: Express.Multer.File): SavedChatAttachment {
  return {
    storedName: file.filename,
    originalName: safeOriginalName(file.originalname),
    mimeType: (file.mimetype || 'application/octet-stream').split(';')[0].trim().slice(0, 120),
    size: file.size,
  }
}

export function safeUnlinkChatAttachment(filePath: string | undefined | null): void {
  if (!filePath) return
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup error
  }
}

export function resolveChatAttachmentPath(storedName: string): string | null {
  const name = path.basename(String(storedName || '').trim())
  if (!/^[a-zA-Z0-9._-]{1,120}$/.test(name)) return null
  const full = path.join(supportChatAttachmentsDir, name)
  if (!full.startsWith(supportChatAttachmentsDir + path.sep)) return null
  return full
}

export function attachmentFallbackLabel(originalName: string, mimeType: string): string {
  if (mimeType.startsWith('image/')) return `[Фото] ${originalName}`
  if (mimeType.startsWith('video/')) return `[Видео] ${originalName}`
  if (mimeType.startsWith('audio/')) return `[Аудио] ${originalName}`
  return `[Файл] ${originalName}`
}

const DEFAULT_TOKEN_TTL_SEC = 10 * 60 // 10 minutes

function signingKey(): string {
  return `chat-attachment:${process.env.JWT_SECRET || process.env.TG_MTPROTO_INTERNAL_SECRET || 'change-me-in-production'}`
}

export function signChatAttachmentToken(storedName: string, ttlSec = DEFAULT_TOKEN_TTL_SEC): string {
  const safeName = path.basename(String(storedName || '').trim())
  const exp = Math.floor(Date.now() / 1000) + ttlSec
  const payload = `${safeName}.${exp}`
  const sig = crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url')
  return `${exp}.${sig}`
}

export function verifyChatAttachmentToken(storedName: string, token: unknown): boolean {
  if (typeof token !== 'string' || !token) return false
  const parts = token.split('.')
  if (parts.length !== 2) return false
  const [expStr, sigProvided] = parts
  const exp = Number(expStr)
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false
  const safeName = path.basename(String(storedName || '').trim())
  if (!/^[a-zA-Z0-9._-]{1,120}$/.test(safeName)) return false
  const payload = `${safeName}.${exp}`
  const sigExpected = crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url')
  const a = Buffer.from(sigProvided, 'utf8')
  const b = Buffer.from(sigExpected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}
