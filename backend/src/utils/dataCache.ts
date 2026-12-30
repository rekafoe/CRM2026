/**
 * Универсальный кеш для статических данных из БД
 * 
 * Используется для кеширования редко изменяющихся данных:
 * - Категории продуктов, материалов
 * - Статусы заказов
 * - Типы бумаги
 * - Активные операции/услуги
 * - Пресеты
 */

const DEFAULT_TTL_MS = 5 * 60 * 1000 // 5 минут по умолчанию

interface CacheEntry<T> {
  data: T
  timestamp: number
  ttl: number
}

const MAX_CACHE_ENTRIES = 4000

const cache = new Map<string, CacheEntry<any>>()
const inFlight = new Map<string, Promise<any>>()
let cacheVersion = 0

function pruneCacheIfNeeded(now: number): void {
  if (cache.size <= MAX_CACHE_ENTRIES) return

  for (const [key, entry] of cache.entries()) {
    if ((now - entry.timestamp) >= entry.ttl) {
      cache.delete(key)
    }
  }

  if (cache.size <= MAX_CACHE_ENTRIES) return

  const targetSize = Math.floor(MAX_CACHE_ENTRIES * 0.8)
  for (const key of cache.keys()) {
    cache.delete(key)
    if (cache.size <= targetSize) break
  }
}

/**
 * Прочитать валидное значение из кеша без запуска loader
 */
export function peekCachedData<T>(key: string): T | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if ((Date.now() - entry.timestamp) >= entry.ttl) {
    cache.delete(key)
    return undefined
  }
  return entry.data as T
}

/**
 * Явно записать значение в кеш с указанным TTL
 */
export function setCachedData<T>(
  key: string,
  data: T,
  ttl: number = DEFAULT_TTL_MS
): void {
  const now = Date.now()
  cache.set(key, {
    data,
    timestamp: now,
    ttl,
  })
  pruneCacheIfNeeded(now)
}

/**
 * Получить данные из кеша или выполнить загрузку (с singleflight-дедупликацией)
 * 
 * @param key - уникальный ключ кеша
 * @param loader - функция для загрузки данных из БД
 * @param ttl - время жизни кеша в миллисекундах (по умолчанию 5 минут)
 * @param force - принудительно обновить кеш
 */
export async function getCachedData<T>(
  key: string,
  loader: () => Promise<T>,
  ttl: number = DEFAULT_TTL_MS,
  force: boolean = false
): Promise<T> {
  const now = Date.now()

  if (!force) {
    const entry = cache.get(key)
    if (entry && (now - entry.timestamp) < entry.ttl) {
      return entry.data
    }

    const pending = inFlight.get(key)
    if (pending) {
      return pending as Promise<T>
    }
  }

  const startVersion = cacheVersion
  let promise: Promise<T>
  promise = Promise.resolve()
    .then(loader)
    .then((data) => {
      if (cacheVersion === startVersion) {
        const ts = Date.now()
        cache.set(key, {
          data,
          timestamp: ts,
          ttl,
        })
        pruneCacheIfNeeded(ts)
      }
      return data
    })
    .finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key)
      }
    })

  inFlight.set(key, promise)
  return promise
}

/**
 * Инвалидировать кеш по ключу
 */
export function invalidateCache(key: string): void {
  cacheVersion++
  cache.delete(key)
  inFlight.delete(key)
}

/**
 * Инвалидировать все кеши
 */
export function clearCache(): void {
  cacheVersion++
  cache.clear()
  inFlight.clear()
}

/**
 * Инвалидировать все кеши, содержащие указанную подстроку в ключе
 * Полезно для инвалидации связанных данных (например, все категории)
 */
export function invalidateCacheByPattern(pattern: string): void {
  cacheVersion++
  const keysToDelete: string[] = []
  for (const key of cache.keys()) {
    if (key.includes(pattern)) {
      keysToDelete.push(key)
    }
  }
  for (const key of keysToDelete) {
    cache.delete(key)
  }

  const inFlightKeysToDelete: string[] = []
  for (const key of inFlight.keys()) {
    if (key.includes(pattern)) {
      inFlightKeysToDelete.push(key)
    }
  }
  for (const key of inFlightKeysToDelete) {
    inFlight.delete(key)
  }
}

/**
 * Получить статистику кеша (для отладки)
 */
export function getCacheStats(): {
  size: number
  keys: string[]
  entries: Array<{ key: string; age: number; ttl: number }>
} {
  const now = Date.now()
  const entries: Array<{ key: string; age: number; ttl: number }> = []

  for (const [key, entry] of cache.entries()) {
    entries.push({
      key,
      age: now - entry.timestamp,
      ttl: entry.ttl,
    })
  }

  return {
    size: cache.size,
    keys: Array.from(cache.keys()),
    entries,
  }
}
