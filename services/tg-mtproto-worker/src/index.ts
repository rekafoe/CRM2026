import 'dotenv/config'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import express, { Request, Response } from 'express'
import multer from 'multer'
import { Api, TelegramClient } from 'telegram'
import { CustomFile } from 'telegram/client/uploads'
import { StringSession } from 'telegram/sessions'
import { NewMessage, NewMessageEvent } from 'telegram/events'

const defaultMaxMb = Number(process.env.MAX_MEDIA_MB || 250)
const MAX_MEDIA_MB = Number.isFinite(defaultMaxMb) && defaultMaxMb > 0 ? defaultMaxMb : 250
const MAX_MEDIA_BYTES = MAX_MEDIA_MB * 1024 * 1024
const WORKER_TMP_DIR = path.join(os.tmpdir(), 'tg-mtproto-worker')

function ensureWorkerTmpDir(): void {
  if (!fs.existsSync(WORKER_TMP_DIR)) {
    fs.mkdirSync(WORKER_TMP_DIR, { recursive: true })
  }
}

function safeUnlink(filePath: string | undefined | null): void {
  if (!filePath) return
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup error
  }
}

ensureWorkerTmpDir()
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        ensureWorkerTmpDir()
        cb(null, WORKER_TMP_DIR)
      } catch (err) {
        cb(err as Error, WORKER_TMP_DIR)
      }
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase()
      const safeExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ''
      cb(null, `out-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`)
    },
  }),
  limits: { fileSize: MAX_MEDIA_BYTES },
})

interface AccountConfig {
  accountKey: string
  label: string
  session: string
}

interface ActiveAccount {
  config: AccountConfig
  client: TelegramClient
  connected: boolean
  meId: string | null
  meUsername: string | null
}

const PORT = Number(process.env.PORT || 3100)
const INTERNAL_SECRET = (process.env.INTERNAL_SECRET || '').trim()
const CRM_WEBHOOK_URL = (process.env.CRM_WEBHOOK_URL || '').trim()
const CRM_MEDIA_WEBHOOK_URL = CRM_WEBHOOK_URL
  ? CRM_WEBHOOK_URL.replace(/\/events\/?$/, '/events/media')
  : ''
const CRM_AVATAR_WEBHOOK_URL = CRM_WEBHOOK_URL
  ? CRM_WEBHOOK_URL.replace(/\/events\/?$/, '/events/avatar')
  : ''
const API_ID = Number(process.env.TG_API_ID || 0)
const API_HASH = (process.env.TG_API_HASH || '').trim()

function loadAccounts(): AccountConfig[] {
  const accounts: AccountConfig[] = []
  for (let i = 1; i <= 10; i++) {
    const session = (process.env[`TG_SESSION_${i}`] || '').trim()
    if (!session) continue
    const accountKey = (process.env[`TG_ACCOUNT_${i}_KEY`] || `account_${i}`).trim()
    const label = (process.env[`TG_ACCOUNT_${i}_LABEL`] || `TG Аккаунт ${i}`).trim()
    accounts.push({ accountKey, label, session })
  }
  return accounts
}

function isSecretValid(provided: string | undefined): boolean {
  if (!INTERNAL_SECRET || !provided) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(INTERNAL_SECRET, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function formatUserName(user: Api.User | null | undefined): string | null {
  if (!user) return null
  const parts = [user.firstName, user.lastName].filter(Boolean).join(' ').trim()
  if (parts) return parts
  if (user.username) return `@${user.username}`
  if (user.phone) return `+${user.phone.replace(/^\+/, '')}`
  return null
}

const resolvedUserCache = new Map<string, { name: string; phone: string | null; isBot: boolean }>()

async function resolveTelegramUser(
  client: TelegramClient,
  event: NewMessageEvent,
  msg: Api.Message,
  chatId: string,
): Promise<{ name: string; phone: string | null; isBot: boolean }> {
  const cached = resolvedUserCache.get(chatId)
  if (cached) return cached

  const candidates: Array<() => Promise<unknown>> = [
    () => msg.getChat(),
    () => (!msg.out ? msg.getSender() : Promise.resolve(null)),
    () => event.getChat(),
    () => (msg.peerId ? client.getEntity(msg.peerId) : Promise.resolve(null)),
    () => client.getEntity(chatId),
  ]

  let userEntity: Api.User | null = null
  for (const load of candidates) {
    try {
      const entity = await load()
      if (entity instanceof Api.User) {
        userEntity = entity
        if (formatUserName(entity)) break
      }
    } catch {
      // try next resolution strategy
    }
  }

  const name = formatUserName(userEntity)
  const phone = userEntity?.phone ? `+${userEntity.phone.replace(/^\+/, '')}` : null
  const isBot = Boolean(userEntity?.bot)

  if (name) {
    const resolved = { name, phone, isBot }
    resolvedUserCache.set(chatId, resolved)
    return resolved
  }

  return { name: 'Клиент Telegram', phone, isBot }
}

const workerMetrics = {
  startedAt: Date.now(),
  forwarded: 0,
  failed: 0,
  lastEventAt: null as string | null,
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function forwardEventToCrm(payload: {
  accountKey: string
  accountLabel: string
  chatId: string
  text: string
  direction: 'in' | 'out'
  customerName?: string | null
  customerPhone?: string | null
  operatorName?: string | null
  createdAt?: string | null
  silent?: boolean
}): Promise<boolean> {
  if (!CRM_WEBHOOK_URL || !INTERNAL_SECRET) {
    console.warn('[worker] CRM_WEBHOOK_URL or INTERNAL_SECRET not set, skipping forward')
    return false
  }

  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20_000)

    try {
      const response = await fetch(CRM_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Secret': INTERNAL_SECRET,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      if (response.ok) {
        workerMetrics.forwarded += 1
        workerMetrics.lastEventAt = new Date().toISOString()
        if (!payload.silent) {
          console.log(
            `[${payload.accountKey}] Forwarded ${payload.direction} message from chat ${payload.chatId} -> CRM ${response.status}`,
          )
        }
        return true
      }

      const body = await response.text().catch(() => '')
      // Do not retry 4xx config/auth errors
      if (response.status >= 400 && response.status < 500) {
        workerMetrics.failed += 1
        console.error(`[worker] CRM webhook returned ${response.status}: ${body.slice(0, 300)}`)
        return false
      }

      console.warn(
        `[worker] CRM webhook ${response.status} (attempt ${attempt}/${maxAttempts}): ${body.slice(0, 200)}`,
      )
    } catch (error) {
      console.warn(`[worker] Forward failed (attempt ${attempt}/${maxAttempts}):`, error)
    } finally {
      clearTimeout(timer)
    }

    if (attempt < maxAttempts) {
      await sleep(1500 * Math.pow(2, attempt - 1))
    }
  }

  workerMetrics.failed += 1
  console.error(
    `[${payload.accountKey}] Dropping ${payload.direction} message from chat ${payload.chatId} after ${maxAttempts} failed attempts`,
  )
  return false
}

async function forwardMediaToCrm(
  payload: {
    accountKey: string
    accountLabel: string
    chatId: string
    text: string
    direction: 'in' | 'out'
    customerName?: string | null
    customerPhone?: string | null
    operatorName?: string | null
  },
  filePath: string,
  fileSize: number,
  fileName: string,
  mimeType: string,
): Promise<void> {
  if (!CRM_MEDIA_WEBHOOK_URL || !INTERNAL_SECRET) {
    console.warn('[worker] CRM_WEBHOOK_URL or INTERNAL_SECRET not set, skipping media forward')
    return
  }

  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const form = new FormData()
    form.append('accountKey', payload.accountKey)
    form.append('accountLabel', payload.accountLabel)
    form.append('chatId', payload.chatId)
    form.append('text', payload.text)
    form.append('direction', payload.direction)
    if (payload.customerName) form.append('customerName', payload.customerName)
    if (payload.customerPhone) form.append('customerPhone', payload.customerPhone)
    if (payload.operatorName) form.append('operatorName', payload.operatorName)
    const blob = await fs.openAsBlob(filePath, {
      type: mimeType || 'application/octet-stream',
    })
    form.append('file', blob, fileName || 'file')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120_000)

    try {
      const response = await fetch(CRM_MEDIA_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'X-Internal-Secret': INTERNAL_SECRET,
        },
        body: form,
        signal: controller.signal,
      })

      if (response.ok) {
        workerMetrics.forwarded += 1
        workerMetrics.lastEventAt = new Date().toISOString()
        console.log(
          `[${payload.accountKey}] Forwarded ${payload.direction} media "${fileName}" (${fileSize}B) from chat ${payload.chatId} -> CRM ${response.status}`,
        )
        return
      }

      const body = await response.text().catch(() => '')
      if (response.status >= 400 && response.status < 500) {
        workerMetrics.failed += 1
        console.error(`[worker] CRM media webhook returned ${response.status}: ${body.slice(0, 300)}`)
        return
      }

      console.warn(
        `[worker] CRM media webhook ${response.status} (attempt ${attempt}/${maxAttempts}): ${body.slice(0, 200)}`,
      )
    } catch (error) {
      console.warn(`[worker] Media forward failed (attempt ${attempt}/${maxAttempts}):`, error)
    } finally {
      clearTimeout(timer)
    }

    if (attempt < maxAttempts) {
      await sleep(1000 * Math.pow(2, attempt - 1))
    }
  }

  workerMetrics.failed += 1
  console.error(
    `[${payload.accountKey}] Dropping media "${fileName}" from chat ${payload.chatId} after ${maxAttempts} failed attempts`,
  )
}

function attachMessageListener(account: ActiveAccount): void {
  const { client, config } = account
  let eventQueue: Promise<void> = Promise.resolve()

  client.addEventHandler((event: NewMessageEvent) => {
    eventQueue = eventQueue
      .then(async () => {
        try {
          const msg = event.message
          if (!msg) return

      const peerClass = msg.peerId?.className
      const isPrivate = Boolean(event.isPrivate || peerClass === 'PeerUser')
      const chatId =
        msg.chatId?.toString() ||
        (msg.peerId instanceof Api.PeerUser ? msg.peerId.userId.toString() : '')

      if (!isPrivate) {
        console.log(`[${config.accountKey}] Ignored non-private message (peer=${peerClass || 'unknown'}, chat=${chatId || '?'})`)
        return
      }

      if (!chatId || !/^-?\d+$/.test(chatId)) {
        console.log(`[${config.accountKey}] Ignored message with invalid chatId: ${String(chatId)}`)
        return
      }

      // Игнорируем «Избранное» (сообщения самому себе)
      if (account.meId && chatId === account.meId) {
        console.log(`[${config.accountKey}] Ignored self message (Saved Messages)`)
        return
      }

      const user = await resolveTelegramUser(client, event, msg, chatId)
      if (user.isBot) {
        console.log(`[${config.accountKey}] Ignored bot message (chat=${chatId})`)
        return
      }

      const direction: 'in' | 'out' = msg.out ? 'out' : 'in'
      const rawText = (msg.message || '').trim()
      const basePayload = {
        accountKey: config.accountKey,
        accountLabel: config.label,
        chatId,
        text: rawText,
        direction,
        customerName: user.name,
        customerPhone: user.phone,
        operatorName: direction === 'out' ? config.label : null,
      }

      const hasDownloadableMedia =
        msg.media instanceof Api.MessageMediaPhoto ||
        msg.media instanceof Api.MessageMediaDocument

      if (hasDownloadableMedia) {
        const declaredSize = Number(msg.file?.size || 0)
        const mimeType = msg.file?.mimeType || (msg.media instanceof Api.MessageMediaPhoto ? 'image/jpeg' : 'application/octet-stream')
        const extMap: Record<string, string> = {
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
        const ext = extMap[mimeType.toLowerCase().split(';')[0].trim()] || (mimeType.startsWith('image/') ? '.jpg' : '')
        const fallbackName = msg.media instanceof Api.MessageMediaPhoto
          ? `photo-${msg.id}${ext || '.jpg'}`
          : `file-${msg.id}${ext}`
        const fileName = msg.file?.name || fallbackName

        if (declaredSize > MAX_MEDIA_BYTES) {
          console.warn(`[${config.accountKey}] Media "${fileName}" exceeds ${MAX_MEDIA_MB} MB (${declaredSize}B)`)
          await forwardEventToCrm({
            ...basePayload,
            text: rawText
              ? `${rawText}\n[Файл слишком большой (>${MAX_MEDIA_MB} МБ): ${fileName}]`
              : `[Файл слишком большой (>${MAX_MEDIA_MB} МБ): ${fileName}]`,
          })
          return
        }

        ensureWorkerTmpDir()
        const nameExt = path.extname(fileName).toLowerCase()
        const tempExt = /^\.[a-z0-9]{1,10}$/.test(nameExt) ? nameExt : ext
        const tempPath = path.join(
          WORKER_TMP_DIR,
          `in-${msg.id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${tempExt}`,
        )
        console.log(`[${config.accountKey}] Downloading ${direction} media "${fileName}" to disk from chat ${chatId}`)
        try {
          await client.downloadMedia(msg, { outputFile: tempPath })
          // Wait briefly so OS/GramJS finishes flushing file descriptor before openAsBlob reads it
          await sleep(120)
          const stat = fs.existsSync(tempPath) ? fs.statSync(tempPath) : null
          if (stat && stat.size > 0 && stat.size <= MAX_MEDIA_BYTES) {
            await forwardMediaToCrm(basePayload, tempPath, stat.size, fileName, mimeType)
            void syncClientAvatar(client, config.accountKey, chatId)
            return
          }
          console.warn(`[${config.accountKey}] Could not download media "${fileName}" (empty or too large)`)
          await forwardEventToCrm({
            ...basePayload,
            text: rawText || `[Вложение: ${fileName}]`,
          })
        } finally {
          safeUnlink(tempPath)
        }
        return
      }

      if (!rawText) {
        console.log(`[${config.accountKey}] Ignored empty/non-text private message (chat=${chatId})`)
        return
      }

      console.log(
        `[${config.accountKey}] Received ${direction} message from chat ${chatId}: "${rawText.slice(0, 40)}"`,
      )

      await forwardEventToCrm(basePayload)
      void syncClientAvatar(client, config.accountKey, chatId)
        } catch (error) {
          console.error(`[${config.accountKey}] Error handling NewMessage:`, error)
        }
      })
      .catch((error) => {
        console.error(`[${config.accountKey}] Queue error:`, error)
      })
  }, new NewMessage({}))
}

const avatarSyncedCache = new Set<string>()
const avatarInFlight = new Set<string>()

async function syncClientAvatar(client: TelegramClient, accountKey: string, chatId: string): Promise<void> {
  if (!CRM_AVATAR_WEBHOOK_URL || !INTERNAL_SECRET) return
  const cacheKey = `${accountKey}:${chatId}`
  if (avatarSyncedCache.has(cacheKey) || avatarInFlight.has(cacheKey)) return
  avatarInFlight.add(cacheKey)
  const tempPath = path.join(
    WORKER_TMP_DIR,
    `avatar-${accountKey}-${chatId}-${Date.now()}.jpg`,
  )
  try {
    const result = await client.downloadProfilePhoto(chatId, { isBig: false })
    if (!result || !Buffer.isBuffer(result) || result.length === 0) {
      avatarSyncedCache.add(cacheKey)
      return
    }
    fs.writeFileSync(tempPath, result)
    const form = new FormData()
    form.append('accountKey', accountKey)
    form.append('chatId', chatId)
    const blob = await fs.openAsBlob(tempPath, { type: 'image/jpeg' })
    form.append('file', blob, `avatar-${chatId}.jpg`)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20_000)
    try {
      const response = await fetch(CRM_AVATAR_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'X-Internal-Secret': INTERNAL_SECRET },
        body: form,
        signal: controller.signal,
      })
      if (response.ok) {
        avatarSyncedCache.add(cacheKey)
        console.log(`[${accountKey}] Synced avatar for chat ${chatId} (${result.length}B)`)
      }
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    console.warn(`[${accountKey}] Avatar sync skipped for chat ${chatId}:`, (err as Error).message)
  } finally {
    avatarInFlight.delete(cacheKey)
    safeUnlink(tempPath)
  }
}

async function startAccount(config: AccountConfig): Promise<ActiveAccount> {
  const client = new TelegramClient(
    new StringSession(config.session),
    API_ID,
    API_HASH,
    {
      connectionRetries: 5,
      autoReconnect: true,
    },
  )

  await client.connect()
  const authorized = await client.isUserAuthorized()
  if (!authorized) {
    throw new Error(`Session for ${config.accountKey} is not authorized. Re-run npm run login.`)
  }

  const me = await client.getMe()
  // Warm up GramJS entity cache so incoming messages immediately resolve real names
  await client.getDialogs({ limit: 50 }).catch((err) => {
    console.warn(`[${config.accountKey}] Could not warm dialog cache:`, err)
  })
  const active: ActiveAccount = {
    config,
    client,
    connected: true,
    meId: me instanceof Api.User ? me.id.toString() : null,
    meUsername: me instanceof Api.User && me.username ? me.username : null,
  }

  attachMessageListener(active)
  console.log(
    `[${config.accountKey}] Connected as ${active.meUsername ? `@${active.meUsername}` : active.meId} (${config.label})`,
  )
  return active
}

async function main() {
  if (!API_ID || !API_HASH) {
    console.error('[worker] TG_API_ID and TG_API_HASH are required')
    process.exit(1)
  }

  const accounts = loadAccounts()
  if (accounts.length === 0) {
    console.warn('[worker] No TG_SESSION_* variables found; HTTP server will start in standby mode')
  }

  const registry = new Map<string, ActiveAccount>()

  for (const config of accounts) {
    try {
      const active = await startAccount(config)
      registry.set(config.accountKey, active)
    } catch (error) {
      console.error(`[worker] Failed to start account ${config.accountKey}:`, error)
    }
  }

  const app = express()
  app.use(express.json({ limit: '1mb' }))

  app.get('/health', (_req: Request, res: Response) => {
    const status = Array.from(registry.values()).map((acc) => ({
      accountKey: acc.config.accountKey,
      label: acc.config.label,
      connected: Boolean(acc.connected && acc.client.connected),
      meUsername: acc.meUsername,
    }))
    res.json({
      ok: true,
      uptimeSec: Math.round((Date.now() - workerMetrics.startedAt) / 1000),
      metrics: {
        forwarded: workerMetrics.forwarded,
        failed: workerMetrics.failed,
        lastEventAt: workerMetrics.lastEventAt,
      },
      accounts: status,
    })
  })

  app.post('/send', async (req: Request, res: Response) => {
    if (!INTERNAL_SECRET) {
      res.status(503).json({ message: 'INTERNAL_SECRET is not configured' })
      return
    }
    const provided = req.header('X-Internal-Secret') || req.header('x-internal-secret')
    if (!isSecretValid(provided)) {
      res.status(401).json({ message: 'Unauthorized' })
      return
    }

    const accountKey = typeof req.body?.accountKey === 'string' ? req.body.accountKey.trim() : ''
    const peerId = req.body?.peerId != null ? String(req.body.peerId).trim() : ''
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : ''

    if (!accountKey || !peerId || !text) {
      res.status(400).json({ message: 'accountKey, peerId, and text are required' })
      return
    }

    const account = registry.get(accountKey)
    if (!account) {
      res.status(404).json({ message: `Account "${accountKey}" is not connected` })
      return
    }

    try {
      await account.client.sendMessage(peerId, { message: text })
      res.json({ ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to send Telegram message'
      console.error(`[${accountKey}] Send failed to ${peerId}:`, error)
      res.status(502).json({ message })
    }
  })

  app.post(
    '/send-media',
    (req: Request, res: Response, next) => {
      if (!INTERNAL_SECRET) {
        res.status(503).json({ message: 'INTERNAL_SECRET is not configured' })
        return
      }
      const provided = req.header('X-Internal-Secret') || req.header('x-internal-secret')
      if (!isSecretValid(provided)) {
        res.status(401).json({ message: 'Unauthorized' })
        return
      }
      next()
    },
    upload.single('file'),
    async (req: Request, res: Response) => {
      const accountKey = typeof req.body?.accountKey === 'string' ? req.body.accountKey.trim() : ''
      const peerId = req.body?.peerId != null ? String(req.body.peerId).trim() : ''
      const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : ''
      const file = req.file

      if (!accountKey || !peerId || !file) {
        safeUnlink(file?.path)
        res.status(400).json({ message: 'accountKey, peerId, and file are required' })
        return
      }

      const account = registry.get(accountKey)
      if (!account) {
        safeUnlink(file.path)
        res.status(404).json({ message: `Account "${accountKey}" is not connected` })
        return
      }

      const asPhoto = String(req.body?.asPhoto || '').toLowerCase() === 'true'
      const rawOriginal = file.originalname || 'file'
      const fixedName = (() => {
        try {
          const decoded = Buffer.from(rawOriginal, 'latin1').toString('utf8')
          return /[А-Яа-яЁё]/.test(decoded) && !/[А-Яа-яЁё]/.test(rawOriginal) ? decoded : rawOriginal
        } catch {
          return rawOriginal
        }
      })()
      const customFile = new CustomFile(fixedName, file.size, file.path)

      try {
        await account.client.sendFile(peerId, {
          file: customFile,
          caption: caption || undefined,
          forceDocument: !asPhoto,
          attributes: !asPhoto ? [new Api.DocumentAttributeFilename({ fileName: fixedName })] : undefined,
        })
        console.log(`[${accountKey}] Sent ${asPhoto ? 'photo' : 'document'} "${fixedName}" (${file.size}B) to ${peerId}`)
        res.json({ ok: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to send Telegram media'
        console.error(`[${accountKey}] Send media failed to ${peerId}:`, error)
        res.status(502).json({ message })
      } finally {
        safeUnlink(file.path)
      }
    },
  )

  if (CRM_WEBHOOK_URL && !CRM_WEBHOOK_URL.includes('/telegram-mtproto/events')) {
    console.warn(
      `[worker] Warning: CRM_WEBHOOK_URL usually ends with /api/webhooks/telegram-mtproto/events (got: ${CRM_WEBHOOK_URL})`,
    )
  }

  const syncHistoryDialogs = Math.max(0, Number(process.env.SYNC_HISTORY_DIALOGS ?? 10) || 0)
  const syncHistoryMessages = Math.max(0, Number(process.env.SYNC_HISTORY_MESSAGES ?? 10) || 0)

  const waitForCrmHealthy = async (maxChecks = 6): Promise<boolean> => {
    if (!CRM_WEBHOOK_URL) return false
    let healthUrl = ''
    try {
      healthUrl = `${new URL(CRM_WEBHOOK_URL).origin}/health`
    } catch {
      return true
    }
    for (let i = 1; i <= maxChecks; i++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5_000)
      try {
        const res = await fetch(healthUrl, { signal: controller.signal })
        if (res.ok) return true
        console.warn(`[worker] CRM health returned ${res.status} (${i}/${maxChecks}), waiting...`)
      } catch {
        console.warn(`[worker] CRM health unreachable (${i}/${maxChecks}), waiting...`)
      } finally {
        clearTimeout(timer)
      }
      if (i < maxChecks) await sleep(5_000)
    }
    return false
  }

  const syncAccountHistory = async (account: ActiveAccount, maxDialogs = syncHistoryDialogs, maxMessages = syncHistoryMessages) => {
    if (!maxDialogs || !maxMessages) return { dialogs: 0, messages: 0 }
    if (!CRM_WEBHOOK_URL || !INTERNAL_SECRET) return { dialogs: 0, messages: 0 }

    const healthy = await waitForCrmHealthy()
    if (!healthy) {
      console.warn(`[${account.config.accountKey}] Skipping history sync: CRM is not healthy yet`)
      return { dialogs: 0, messages: 0 }
    }

    let syncedDialogs = 0
    let syncedMessages = 0
    let consecutiveFailures = 0
    try {
      const dialogs = await account.client.getDialogs({ limit: maxDialogs * 2 })
      for (const dialog of dialogs) {
        if (syncedDialogs >= maxDialogs) break
        const entity = dialog.entity
        if (!(entity instanceof Api.User)) continue
        if (entity.bot) continue
        const chatId = entity.id.toString()
        if (account.meId && chatId === account.meId) continue

        const userName = formatUserName(entity) || 'Клиент Telegram'
        const userPhone = entity.phone ? `+${entity.phone.replace(/^\+/, '')}` : null

        const messages = await account.client.getMessages(entity, { limit: maxMessages }).catch(() => [])
        const chronological = [...messages].reverse()
        for (const msg of chronological) {
          const text = (msg.message || '').trim()
          if (!text) continue
          const direction: 'in' | 'out' = msg.out ? 'out' : 'in'
          const tsIso = msg.date ? new Date(msg.date * 1000).toISOString() : undefined
          const ok = await forwardEventToCrm({
            accountKey: account.config.accountKey,
            accountLabel: account.config.label,
            chatId,
            text,
            direction,
            customerName: userName,
            customerPhone: userPhone,
            operatorName: direction === 'out' ? account.config.label : null,
            createdAt: tsIso,
            silent: true,
          })
          if (ok) {
            syncedMessages += 1
            consecutiveFailures = 0
            void syncClientAvatar(account.client, account.config.accountKey, chatId)
          } else {
            consecutiveFailures += 1
            if (consecutiveFailures >= 3) {
              console.warn(
                `[${account.config.accountKey}] Aborting history sync after ${consecutiveFailures} consecutive failures (CRM overloaded/restarting)`,
              )
              return { dialogs: syncedDialogs, messages: syncedMessages }
            }
          }
          await sleep(150)
        }
        syncedDialogs += 1
        await sleep(400)
      }
      console.log(
        `[${account.config.accountKey}] History sync done: ${syncedDialogs} dialogs, ${syncedMessages} messages`,
      )
    } catch (error) {
      console.warn(`[${account.config.accountKey}] History sync failed:`, error)
    }
    return { dialogs: syncedDialogs, messages: syncedMessages }
  }

  app.post('/sync-history', async (req: Request, res: Response) => {
    if (!INTERNAL_SECRET) {
      res.status(503).json({ message: 'INTERNAL_SECRET is not configured' })
      return
    }
    const provided = req.header('X-Internal-Secret') || req.header('x-internal-secret')
    if (!isSecretValid(provided)) {
      res.status(401).json({ message: 'Unauthorized' })
      return
    }
    const accountKey = typeof req.body?.accountKey === 'string' ? req.body.accountKey.trim() : ''
    const dialogs = Math.min(50, Math.max(1, Number(req.body?.dialogs || syncHistoryDialogs || 10)))
    const messages = Math.min(50, Math.max(1, Number(req.body?.messages || syncHistoryMessages || 10)))

    const targets = accountKey
      ? Array.from(registry.values()).filter((a) => a.config.accountKey === accountKey)
      : Array.from(registry.values())

    if (targets.length === 0) {
      res.status(404).json({ message: 'No matching connected accounts' })
      return
    }

    const results: Record<string, { dialogs: number; messages: number }> = {}
    for (const acc of targets) {
      results[acc.config.accountKey] = await syncAccountHistory(acc, dialogs, messages)
    }
    res.json({ ok: true, results })
  })

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[worker] Listening on :${PORT} (accounts: ${registry.size}/${accounts.length}, webhook=${CRM_WEBHOOK_URL || 'NOT SET'}, secret=${INTERNAL_SECRET ? 'set' : 'NOT SET'}, syncHistory=${syncHistoryDialogs}x${syncHistoryMessages})`,
    )
    if (syncHistoryDialogs > 0 && syncHistoryMessages > 0 && registry.size > 0) {
      setTimeout(() => {
        for (const acc of registry.values()) {
          void syncAccountHistory(acc, syncHistoryDialogs, syncHistoryMessages)
        }
      }, 5000)
    }
  })

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[worker] Received ${signal}, disconnecting Telegram clients...`)
    server.close()
    await Promise.allSettled(
      Array.from(registry.values()).map(async (acc) => {
        try {
          await acc.client.disconnect()
          console.log(`[${acc.config.accountKey}] Disconnected cleanly`)
        } catch (error) {
          console.warn(`[${acc.config.accountKey}] Disconnect error:`, error)
        }
      }),
    )
    process.exit(0)
  }

  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  process.on('SIGINT', () => { void shutdown('SIGINT') })
}

void main()
