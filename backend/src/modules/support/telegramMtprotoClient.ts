import crypto from 'crypto'
import fs from 'fs'

export function getMtprotoWorkerUrl(): string {
  return (process.env.TG_MTPROTO_WORKER_URL || '').trim().replace(/\/+$/, '')
}

export function getMtprotoInternalSecret(): string {
  return (process.env.TG_MTPROTO_INTERNAL_SECRET || '').trim()
}

export function isMtprotoSecretValid(provided: string | undefined): boolean {
  const expected = getMtprotoInternalSecret()
  if (!expected || !provided) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

export function shouldPrefixMtprotoOperator(): boolean {
  return String(process.env.TG_MTPROTO_PREFIX_OPERATOR || '').toLowerCase() === 'true'
}

export interface SendMtprotoMessageParams {
  accountKey: string
  chatId: string
  text: string
}

export interface SendMtprotoMediaParams {
  accountKey: string
  chatId: string
  caption?: string
  filePath: string
  fileName: string
  mimeType: string
}

export async function sendViaMtprotoWorker(params: SendMtprotoMessageParams): Promise<boolean> {
  const baseUrl = getMtprotoWorkerUrl()
  const secret = getMtprotoInternalSecret()
  if (!baseUrl) {
    throw new Error('TG_MTPROTO_WORKER_URL is not configured')
  }
  if (!secret) {
    throw new Error('TG_MTPROTO_INTERNAL_SECRET is not configured')
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)

  try {
    const response = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': secret,
      },
      body: JSON.stringify({
        accountKey: params.accountKey,
        peerId: params.chatId,
        text: params.text,
      }),
      signal: controller.signal,
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`MTProto worker responded ${response.status}: ${body.slice(0, 200)}`)
    }

    return true
  } finally {
    clearTimeout(timer)
  }
}

export async function sendMediaViaMtprotoWorker(params: SendMtprotoMediaParams): Promise<boolean> {
  const baseUrl = getMtprotoWorkerUrl()
  const secret = getMtprotoInternalSecret()
  if (!baseUrl) {
    throw new Error('TG_MTPROTO_WORKER_URL is not configured')
  }
  if (!secret) {
    throw new Error('TG_MTPROTO_INTERNAL_SECRET is not configured')
  }

  const form = new FormData()
  form.append('accountKey', params.accountKey)
  form.append('peerId', params.chatId)
  if (params.caption) form.append('caption', params.caption)
  const blob = await fs.openAsBlob(params.filePath, {
    type: params.mimeType || 'application/octet-stream',
  })
  form.append('file', blob, params.fileName || 'file')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)

  try {
    const response = await fetch(`${baseUrl}/send-media`, {
      method: 'POST',
      headers: {
        'X-Internal-Secret': secret,
      },
      body: form,
      signal: controller.signal,
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`MTProto worker send-media responded ${response.status}: ${body.slice(0, 200)}`)
    }

    return true
  } finally {
    clearTimeout(timer)
  }
}
