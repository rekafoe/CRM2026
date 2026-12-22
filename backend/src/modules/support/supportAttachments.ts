import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { uploadsDir } from '../../config/upload'

export const SUPPORT_CHAT_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024 // 15 MB
export const supportChatAttachmentsDir = path.join(uploadsDir, 'support-chats')

export interface SavedChatAttachment {
  storedName: string
  originalName: string
  mimeType: string
  size: number
}

function ensureAttachmentsDir(): void {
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

export function saveChatAttachmentBuffer(
  buffer: Buffer,
  originalNameRaw: string | undefined | null,
  mimeTypeRaw: string | undefined | null,
): SavedChatAttachment {
  ensureAttachmentsDir()
  const originalName = safeOriginalName(originalNameRaw)
  const mimeType = (mimeTypeRaw || 'application/octet-stream').split(';')[0].trim().slice(0, 120)
  const ext = safeExt(originalName, mimeType)
  const storedName = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`
  const target = path.join(supportChatAttachmentsDir, storedName)
  fs.writeFileSync(target, buffer)
  return {
    storedName,
    originalName,
    mimeType,
    size: buffer.length,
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
