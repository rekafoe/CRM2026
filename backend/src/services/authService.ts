import { getDb } from '../config/database'
import { hashPassword, getTodayString } from '../utils'
import { User } from '../models'

const AUTH_ME_CACHE_TTL_MS = Math.max(
  5_000,
  parseInt(process.env.AUTH_ME_CACHE_TTL_MS || '60000', 10) || 60_000,
)
type CurrentUserPayload = {
  id: number
  name: string
  role: string
  department_id: number | null
  signing_basis: string
  name_genitive: string
}
type CurrentUserCacheEntry = { user: CurrentUserPayload; expiresAt: number }
const currentUserCache = new Map<string, CurrentUserCacheEntry>()

export function invalidateCurrentUserCache(userIdOrToken?: number | string): void {
  if (userIdOrToken === undefined) {
    currentUserCache.clear()
    return
  }
  if (typeof userIdOrToken === 'string') {
    currentUserCache.delete(userIdOrToken)
    return
  }
  for (const [key, entry] of currentUserCache) {
    if (entry.user.id === userIdOrToken) {
      currentUserCache.delete(key)
    }
  }
}

function getCachedCurrentUser(token: string): CurrentUserPayload | null {
  const entry = currentUserCache.get(token)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    currentUserCache.delete(token)
    return null
  }
  return { ...entry.user }
}

function setCachedCurrentUser(token: string, user: CurrentUserPayload): void {
  currentUserCache.set(token, { user, expiresAt: Date.now() + AUTH_ME_CACHE_TTL_MS })
  if (currentUserCache.size > 2000) {
    const now = Date.now()
    for (const [key, value] of currentUserCache) {
      if (value.expiresAt <= now) currentUserCache.delete(key)
    }
  }
}

function isMissingColumnError(err: unknown): boolean {
  return /no such column/i.test(String((err as { message?: unknown })?.message ?? err ?? ''))
}

export class AuthService {
  static async login(email: string, password: string) {
    if (!email || !password) {
      throw new Error('Email и пароль обязательны')
    }

    const hashedPassword = hashPassword(password)
    
    const db = await getDb()
    
    // Сначала проверим, существует ли пользователь с таким email
    const userExists = await db.get<{ id: number; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users WHERE email = ?',
      email
    )
    
    if (!userExists) {
      throw new Error('Неверные данные')
    }
    
    const user = await db.get<{ id: number; api_token: string; name: string; role: string }>(
      'SELECT id, api_token, name, role FROM users WHERE email = ? AND password_hash = ?',
      email,
      hashedPassword
    )

    if (!user) {
      throw new Error('Неверные данные')
    }

    // Ensure daily report exists for today for this user
    const today = getTodayString()
    const exists = await db.get('SELECT id FROM daily_reports WHERE report_date = ? AND user_id = ?', today, user.id)
    if (!exists) {
      try {
        await db.run('INSERT INTO daily_reports (report_date, user_id) VALUES (?, ?)', today, user.id)
      } catch {}
    }

    return {
      token: user.api_token,
      name: user.name,
      role: user.role,
      user_id: user.id,
      session_date: today
    }
  }

  static async getCurrentUser(token: string) {
    const cached = getCachedCurrentUser(token)
    if (cached) {
      return cached
    }

    const db = await getDb()
    let user: { id: number; name: string; role: string; department_id?: number | null; signing_basis?: string | null; name_genitive?: string | null } | undefined
    const queries = [
      'SELECT id, name, role, department_id, signing_basis, name_genitive FROM users WHERE api_token = ?',
      'SELECT id, name, role, department_id, signing_basis FROM users WHERE api_token = ?',
      'SELECT id, name, role, department_id FROM users WHERE api_token = ?',
      'SELECT id, name, role FROM users WHERE api_token = ?',
    ]
    for (let i = 0; i < queries.length; i++) {
      try {
        user = await db.get(queries[i], token)
        break
      } catch (err) {
        if (!isMissingColumnError(err) || i === queries.length - 1) {
          throw err
        }
      }
    }
    
    if (!user) {
      throw new Error('Неверный токен')
    }
    
    const payload: CurrentUserPayload = {
      id: user.id,
      name: user.name,
      role: user.role,
      department_id: user.department_id ?? null,
      signing_basis: typeof user.signing_basis === 'string' ? user.signing_basis.trim() : '',
      name_genitive: typeof user.name_genitive === 'string' ? user.name_genitive.trim() : '',
    }
    setCachedCurrentUser(token, payload)
    return { ...payload }
  }
}
