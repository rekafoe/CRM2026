import { Request, Response, NextFunction } from 'express'
import { getDb, getReadDb } from '../config/database'
import { isWebsiteOrderApiKeyValid } from './websiteOrderApiKey'
import { isMiniAppBearerToken, verifyMiniAppSession } from '../utils/miniAppSession'

export interface AuthenticatedRequest extends Request {
  user?: {
    id: number;
    role: string;
  };
  /** Сессия Telegram Mini App (токен mapp1.*) */
  miniApp?: {
    telegramUserId: string;
  };
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

interface PublicRouteRule {
  method: Method
  path: RegExp
}

const PUBLIC_ROUTE_RULES: PublicRouteRule[] = [
  // infra / docs
  { method: 'GET', path: /^\/$/ },
  { method: 'GET', path: /^\/health$/ },
  { method: 'GET', path: /^\/api-docs(?:\/.*)?$/ },
  { method: 'GET', path: /^\/api-docs\.json$/ },
  { method: 'GET', path: /^\/miniapp-assets\/.+$/ },
  { method: 'GET', path: /^\/favicon\.ico$/ },
  { method: 'GET', path: /^\/api\/mail\/unsubscribe\/?$/ },
  { method: 'GET', path: /^\/api\/mail\/account-preference\/?$/ },
  { method: 'POST', path: /^\/api\/mail\/account-preference\/?$/ },
  { method: 'GET', path: /^\/api\/mail\/track\/open\/[^/]+\/?$/ },
  // Service-to-service: собственная авторизация по AUTH_MAIL_API_KEY внутри mail route.
  { method: 'POST', path: /^\/api\/mail\/website\/email-verification\/?$/ },
  // auth
  { method: 'POST', path: /^\/api\/auth\/login$/ },
  { method: 'GET', path: /^\/api\/auth\/me$/ },
  { method: 'POST', path: /^\/login$/ },
  // website/public calculator
  { method: 'GET', path: /^\/api\/presets(?:\/.*)?$/ },
  // Витрина/калькулятор: trailing slash, ЧПУ по route_key, пресеты (анонимно без 401)
  { method: 'GET', path: /^\/api\/products\/?$/ },
  { method: 'GET', path: /^\/api\/products\/by-route-key\/[^/]+\/?$/ },
  { method: 'GET', path: /^\/api\/products\/parameter-presets\/?$/ },
  { method: 'GET', path: /^\/api\/products\/categories\/?$/ },
  { method: 'GET', path: /^\/api\/products\/categories\/by-route-key\/[^/]+\/catalog\/?$/ },
  { method: 'GET', path: /^\/api\/products\/category\/[0-9]+\/?$/ },
  // Один сегмент — route_key (напр. /api/products/fotopechat). Не пересекаемся с /category/…, /categories, служебными путями
  {
    method: 'GET',
    path: /^\/api\/products\/(?!category$|categories$|parameter-presets$|by-route-key$|upload-image$|debug$)[a-z][-a-z0-9]*\/?$/,
  },
  { method: 'GET', path: /^\/api\/products\/[0-9]+\/schema\/?$/ },
  { method: 'GET', path: /^\/api\/products\/[0-9]+\/tier-prices\/?$/ },
  { method: 'POST', path: /^\/api\/products\/[0-9]+\/calculate$/ },
  { method: 'POST', path: /^\/api\/products\/[0-9]+\/validate-size$/ },
  { method: 'POST', path: /^\/api\/pricing\/calculate$/ },
  { method: 'POST', path: /^\/api\/pricing\/quote-cart$/ },
  { method: 'GET', path: /^\/api\/public-editor\/branding\/?$/ },
  { method: 'GET', path: /^\/api\/materials$/ },
  { method: 'GET', path: /^\/api\/paper-types(?:\/.*)?$/ },
  { method: 'GET', path: /^\/api\/material-categories$/ },
  { method: 'GET', path: /^\/api\/material-categories\/stats$/ },
  { method: 'GET', path: /^\/api\/material-categories\/[0-9]+$/ },
  { method: 'GET', path: /^\/api\/material-types$/ },
  { method: 'GET', path: /^\/api\/material-types\/[0-9]+$/ },
  { method: 'GET', path: /^\/api\/printing-technologies$/ },
  // webhooks / website orders
  { method: 'POST', path: /^\/api\/webhooks\/bepaid$/ },
  { method: 'GET', path: /^\/api\/webhooks\/instagram\/?$/ },
  { method: 'POST', path: /^\/api\/webhooks\/instagram\/?$/ },
  { method: 'POST', path: /^\/api\/webhooks\/telegram-mtproto\/events\/?$/ },
  { method: 'POST', path: /^\/api\/webhooks\/telegram-mtproto\/events\/media\/?$/ },
  { method: 'POST', path: /^\/api\/webhooks\/telegram-mtproto\/events\/avatar\/?$/ },
  { method: 'GET', path: /^\/api\/chats\/attachments\/[a-zA-Z0-9._-]{1,120}\/download$/ },
  { method: 'GET', path: /^\/api\/chats\/avatars\/[a-zA-Z0-9._-]{1,120}$/ },
  { method: 'GET', path: /^\/api\/chats\/stream\/?$/ },
  { method: 'POST', path: /^\/api\/orders\/from-website$/ },
  { method: 'POST', path: /^\/api\/orders\/from-website\/with-files$/ },
  { method: 'POST', path: /^\/api\/orders\/from-website\/[0-9]+\/files$/ },
  { method: 'POST', path: /^\/api\/orders\/from-website\/confirm-prepayment$/ },
  { method: 'POST', path: /^\/api\/orders\/from-website\/[0-9]+\/confirm-prepayment$/ },
  { method: 'GET', path: /^\/api\/orders\/from-website\/[0-9]+\/status$/ },
  { method: 'GET', path: /^\/api\/orders\/from-website\/statuses\/?$/ },
  { method: 'POST', path: /^\/api\/orders\/from-website\/statuses\/?$/ },
  { method: 'GET', path: /^\/api\/orders\/from-website\/taxpayers\/[^/]+$/ },
  // Только timestamp в памяти — без SQLite. Иначе poll CRM (5с) встаёт в очередь auth при нагрузке.
  { method: 'GET', path: /^\/api\/orders\/pool-sync\/?$/ },
  { method: 'GET', path: /^\/api\/orders\/[0-9]+\/items$/ },
  { method: 'GET', path: /^\/api\/orders\/[0-9]+\/prepay$/ },
  // Public design editor: templates are anonymous; draft mutations are checked by WEBSITE_ORDER_API_KEY in route.
  { method: 'GET', path: /^\/api\/design-templates\/public(?:\/.*)?$/ },
  { method: 'GET', path: /^\/api\/design-fonts\/public\/?$/ },
  { method: 'GET', path: /^\/api\/design-fonts\/public\/list\/?$/ },
  { method: 'GET', path: /^\/api\/design-fonts\/public\/[0-9]+\/content\/?$/ },
  { method: 'GET', path: /^\/api\/design-assets\/public\/?$/ },
  { method: 'GET', path: /^\/api\/design-assets\/public\/list\/?$/ },
  { method: 'GET', path: /^\/api\/design-assets\/public\/[0-9]+\/content\/?$/ },
  { method: 'GET', path: /^\/api\/design-assets\/public\/[0-9]+\/thumb\/?$/ },
  { method: 'GET', path: /^\/api\/public-editor\/drafts\/[^/]+\/files\/[0-9]+\/content\/?$/ },
  { method: 'GET', path: /^\/api\/public-editor\/drafts(?:\/.*)?$/ },
  { method: 'POST', path: /^\/api\/public-editor\/drafts(?:\/.*)?$/ },
  { method: 'PATCH', path: /^\/api\/public-editor\/drafts(?:\/.*)?$/ },
  // LK макеты / ensure customer: JWT не нужен — ключ сайта проверяет requireWebsiteOrderApiKey в роуте.
  { method: 'GET', path: /^\/api\/public-editor\/projects\/?$/ },
  { method: 'POST', path: /^\/api\/public-editor\/projects(?:\/.*)?$/ },
  { method: 'POST', path: /^\/api\/public-editor\/customers\/ensure\/?$/ },
  // Telegram шлёт POST без Bearer — только сюда (опционально X-Telegram-Bot-Api-Secret-Token)
  { method: 'POST', path: /^\/api\/notifications\/telegram\/webhook\/?$/ },
  // Mini App: обмен initData → сессия (без CRM api_token)
  { method: 'POST', path: /^\/api\/miniapp\/auth\/?$/ },
  // Чат сайта: ключ CRM_SUPPORT_API_KEY и личность клиента проверяет сам маршрут.
  { method: 'GET', path: /^\/api\/support\/conversations\/?$/ },
  { method: 'POST', path: /^\/api\/support\/conversations\/?$/ },
  { method: 'GET', path: /^\/api\/support\/conversations\/[A-Za-z0-9_-]{1,64}\/messages\/?$/ },
  { method: 'POST', path: /^\/api\/support\/conversations\/[A-Za-z0-9_-]{1,64}\/messages\/?$/ },
]

/**
 * Путь для PUBLIC_ROUTE_RULES: за прокси иногда (req.path или оба) — без /api, только /products/...;
 * иначе правила /api/products/... никогда не срабатывают → 401 и «пустой» каталог на сайте.
 */
function getAuthPathname(req: Request): string {
  const p = req.path || ''
  const noQuery = (req.originalUrl || '').split('?')[0] || ''
  let pick: string
  if (p.startsWith('/api') || p === '') {
    pick = p || noQuery
  } else if (noQuery.startsWith('/api')) {
    pick = noQuery
  } else {
    pick = p
  }
  if (!pick.startsWith('/api') && (pick === '/products' || pick.startsWith('/products/'))) {
    return '/api' + pick
  }
  return pick
}

function isPublicRoute(req: Request): boolean {
  const method = req.method.toUpperCase() as Method
  const pathname = getAuthPathname(req)
  return PUBLIC_ROUTE_RULES.some((rule) => rule.method === method && rule.path.test(pathname))
}

/** Кэш api_token → user: poll (pool-sync/inbox/me) иначе долбит SQLite на каждый запрос. */
const AUTH_CACHE_TTL_MS = Math.max(
  5_000,
  parseInt(process.env.AUTH_TOKEN_CACHE_TTL_MS || '60000', 10) || 60_000,
)
type AuthCacheEntry = { user: { id: number; role: string }; expiresAt: number }
const tokenUserCache = new Map<string, AuthCacheEntry>()

function getCachedAuthUser(token: string): { id: number; role: string } | null {
  const entry = tokenUserCache.get(token)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    tokenUserCache.delete(token)
    return null
  }
  return entry.user
}

function setCachedAuthUser(token: string, user: { id: number; role: string }) {
  tokenUserCache.set(token, { user, expiresAt: Date.now() + AUTH_CACHE_TTL_MS })
  // Простая защита от роста Map
  if (tokenUserCache.size > 2000) {
    const now = Date.now()
    for (const [key, value] of tokenUserCache) {
      if (value.expiresAt <= now) tokenUserCache.delete(key)
    }
  }
}

export function invalidateAuthTokenCache(userIdOrToken?: number | string): void {
  if (userIdOrToken === undefined) {
    tokenUserCache.clear()
    return
  }
  if (typeof userIdOrToken === 'string') {
    tokenUserCache.delete(userIdOrToken)
    return
  }
  for (const [key, entry] of tokenUserCache) {
    if (entry.user.id === userIdOrToken) {
      tokenUserCache.delete(key)
    }
  }
}

async function resolveUserByApiToken(token: string): Promise<{ id: number; role: string } | null> {
  const cached = getCachedAuthUser(token)
  if (cached) return cached
  const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()
  const user = await db.get<{ id: number; role: string }>(
    'SELECT id, role FROM users WHERE api_token = ?',
    token,
  )
  if (user) setCachedAuthUser(token, user)
  return user ?? null
}

function isPoolSyncPath(req: Request): boolean {
  const pathname = getAuthPathname(req)
  return /\/orders\/pool-sync\/?$/.test(pathname)
}

export const authenticate = async (req: Request, res: Response, next: NextFunction) => {
  // Пересчёт ЗП: всегда пропускаем запрос в обработчик (авторизация там: admin или secret)
  const isRecalcPath = req.path.endsWith('/earnings/recalculate') || req.path === '/earnings/recalculate'

  // Интеграционные endpoints сайта с валидным API-ключом проходят в роуты,
  // где дополнительно проверяются заказ/source и payload.
  const websiteOrderFilesPath = /\/api\/orders\/[0-9]+\/files$/
  const websiteExternalFilesPath = /\/api\/orders\/[0-9]+\/external-files(?:\/[0-9]+)?$/
  const websiteCrmPhotoPdfPath = /\/api\/orders\/[0-9]+\/crm-photo-pdf$/
  const requestPath = req.originalUrl?.split('?')[0] || req.path
  const isWebsiteOrderFilesPath = req.method === 'POST' && (websiteOrderFilesPath.test(req.path) || websiteOrderFilesPath.test(requestPath))
  const isWebsiteExternalFilesPath = (req.method === 'POST' || req.method === 'PATCH')
    && (websiteExternalFilesPath.test(req.path) || websiteExternalFilesPath.test(requestPath))
  const isWebsiteCrmPhotoPdfPath = req.method === 'POST'
    && (websiteCrmPhotoPdfPath.test(req.path) || websiteCrmPhotoPdfPath.test(requestPath))
  const isWebsiteOrderFilesWithWebsiteKey = (isWebsiteOrderFilesPath || isWebsiteExternalFilesPath || isWebsiteCrmPhotoPdfPath) && isWebsiteOrderApiKeyValid(req)

  const isOpenPath = isRecalcPath
    || isWebsiteOrderFilesWithWebsiteKey
    || isPublicRoute(req)
  
  if (isOpenPath) {
    // Open path = анонимный доступ разрешён, но если токен передан — попробуем определить пользователя
    // (нужно для админских действий на "частично открытых" эндпоинтах вроде /api/suppliers).
    // pool-sync: только in-memory timestamp — не ходим в БД даже при Bearer (иначе poll × N вкладок).
    if (isPoolSyncPath(req)) {
      return next()
    }

    const auth = req.headers['authorization'] || ''
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined

    if (token) {
      try {
        if (isMiniAppBearerToken(token)) {
          const p = verifyMiniAppSession(token)
          if (p) {
            ;(req as AuthenticatedRequest).miniApp = { telegramUserId: p.sub }
          }
        } else {
          const user = await resolveUserByApiToken(token)
          if (user) {
            ;(req as AuthenticatedRequest).user = user
          }
        }
      } catch {
        // игнорируем: для open-path не обязаны валидировать токен
      }
    }
    return next();
  }
  
  const auth = req.headers['authorization'] || ''
  const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined
  
  if (!token) { 
    res.status(401).json({ message: 'Unauthorized' })
    return 
  }

  if (isMiniAppBearerToken(token)) {
    const p = verifyMiniAppSession(token)
    if (p) {
      ;(req as AuthenticatedRequest).miniApp = { telegramUserId: p.sub }
      next()
      return
    }
    res.status(401).json({ message: 'Unauthorized' })
    return
  }
  
  const user = await resolveUserByApiToken(token)
  
  if (!user) {
    res.status(401).json({ message: 'Unauthorized' })
    return
  }
  
  ;(req as AuthenticatedRequest).user = user
  next()
}

// Экспорт для обратной совместимости
export const authMiddleware = authenticate
