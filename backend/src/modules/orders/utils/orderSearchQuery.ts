/** Лимит выдачи поиска в пуле: хватает на редкий телефон/УНП, без выгрузки всей таблицы. */
export const ORDER_POOL_SEARCH_LIMIT = 500
export const ORDER_SEARCH_MAX_LIMIT = 10000

export function clampOrderSearchLimit(limit: number | undefined): number | undefined {
  if (limit == null || !Number.isFinite(limit)) return undefined
  return Math.min(Math.max(Math.floor(limit), 1), ORDER_SEARCH_MAX_LIMIT)
}

export function digitsOnly(value: string): string {
  return String(value || '').replace(/\D/g, '')
}

export function escapeLikePattern(value: string): string {
  return String(value || '').replace(/[#%_]/g, (ch) => `#${ch}`)
}

export function isExplicitOrderNumberQuery(query: string): boolean {
  return /^(?:#|ORD-|WEB-|MAP-|TG-|site-ord-|tg-ord-)/i.test(String(query || '').trim())
}

/**
 * Ввод номера заказа: 2112, #2112, ORD-2112.
 * Не телефон (≥7 цифр) и не УНП (9 цифр) — их ищем отдельно.
 */
export function isExactOrderNumberSearch(query: string): boolean {
  const trimmed = String(query || '').trim()
  if (!trimmed) return false
  if (isExplicitOrderNumberQuery(trimmed)) return true
  const lookup = parseOrderLookupId(trimmed)
  if (!lookup) return false
  return digitsOnly(trimmed).length < 7
}

export function orderLookupSortSql(
  lookup: NonNullable<ReturnType<typeof parseOrderLookupId>>,
  alias = 'o',
): { sql: string; params: unknown[] } {
  const prefix = alias ? `${alias}.` : ''
  const placeholders = lookup.candidates.map(() => '?').join(', ')
  return {
    sql: `CASE WHEN (${prefix}id = ? OR ${prefix}number IN (${placeholders})) THEN 0 ELSE 1 END`,
    params: [lookup.numericId, ...lookup.candidates],
  }
}

/** Телефон, УНП, email, явный номер заказа — ищем точечно, без обрезки по «последним 100 именам». */
export function isIdentifierQuery(query: string): boolean {
  const q = String(query || '').trim()
  if (!q) return false
  if (isExplicitOrderNumberQuery(q)) return true
  if (q.includes('@')) return true
  const digits = digitsOnly(q)
  if (digits.length < 7) return false
  return q.replace(/[\d\s+\-()./]/g, '').length === 0
}

/**
 * Недописанный телефон или набор разделителей (например "+375 29", "375-29", "---"):
 * только телефонные символы, есть разделитель/плюс и меньше 7 цифр.
 * Чистые цифры ("2112") не считаются телефоном — это точный поиск по номеру заказа.
 */
export function isIncompletePhoneQuery(query: string): boolean {
  const trimmed = String(query || '').trim()
  if (!trimmed) return false
  if (isExplicitOrderNumberQuery(trimmed)) return false
  if (trimmed.includes('@')) return false
  if (trimmed.replace(/[\d\s+\-()./]/g, '').length !== 0) return false
  if (/^\d+$/.test(trimmed)) return false
  return digitsOnly(trimmed).length < 7
}

export function parseOrderLookupId(query: string): { numericId: number; candidates: string[] } | null {
  const normalized = String(query || '').trim().replace(/^#/, '')
  const match = normalized.match(/^(?:ORD-|WEB-|MAP-|TG-|site-ord-|tg-ord-)?(\d+)$/i)
  if (!match) return null
  const numericId = Number(match[1])
  if (!Number.isFinite(numericId)) return null
  const rawDigits = match[1]
  const paddedDigits = rawDigits.length < 4 ? rawDigits.padStart(4, '0') : rawDigits
  const candidates = new Set<string>([
    normalized,
    rawDigits,
    paddedDigits,
    `ORD-${rawDigits}`,
    `ORD-${paddedDigits}`,
    `WEB-${rawDigits}`,
    `WEB-${paddedDigits}`,
    `MAP-${rawDigits}`,
    `MAP-${paddedDigits}`,
    `TG-${rawDigits}`,
    `TG-${paddedDigits}`,
    `site-ord-${rawDigits}`,
    `tg-ord-${rawDigits}`,
  ])
  return {
    numericId,
    candidates: [...candidates],
  }
}

export function likeCaseVariants(query: string): string[] {
  const trimmed = String(query || '').trim()
  if (!trimmed) return []
  const variants = new Set<string>([
    trimmed,
    trimmed.toLocaleLowerCase('ru-RU'),
    trimmed.toLocaleUpperCase('ru-RU'),
  ])
  const titled =
    trimmed.charAt(0).toLocaleUpperCase('ru-RU') + trimmed.slice(1).toLocaleLowerCase('ru-RU')
  variants.add(titled)
  return [...variants]
}

function sqlPhoneDigits(columnSql: string): string {
  return `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${columnSql}, ''), ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', ''), '/', '')`
}

const TEXT_COLUMNS = [
  'o.number',
  'o.customerName',
  'o.customerPhone',
  'o.customerEmail',
  'c.tax_id',
  'c.company_name',
  'c.legal_name',
  'c.first_name',
  'c.last_name',
  'c.middle_name',
  'c.authorized_person',
  'c.phone',
  'c.email',
] as const

export type OrderSearchClause = {
  sql: string
  params: unknown[]
}

export type OrderSearchSchemaOptions = {
  useNormalizedOrderPhone?: boolean
  useNormalizedCustomerPhone?: boolean
  useNormalizedTaxId?: boolean
  useItemSearchText?: boolean
}

const ORDERS_TEXT_COLUMNS = ['number', 'customerName', 'customerPhone', 'customerEmail'] as const
const CUSTOMERS_TEXT_COLUMNS = [
  'tax_id',
  'company_name',
  'legal_name',
  'first_name',
  'last_name',
  'middle_name',
  'authorized_person',
  'phone',
  'email',
] as const

function pushOrderLookup(parts: string[], params: unknown[], lookup: NonNullable<ReturnType<typeof parseOrderLookupId>>): void {
  const placeholders = lookup.candidates.map(() => '?').join(', ')
  parts.push(`(o.id = ? OR o.number IN (${placeholders}))`)
  params.push(lookup.numericId, ...lookup.candidates)
}

/** Префиксный range-scan по ASCII-цифрам ('9' = 0x39, ':' = 0x3A) всегда использует B-tree индекс SQLite. */
function pushDigitsPrefixRange(parts: string[], params: unknown[], column: string, digits: string): void {
  parts.push(`(${column} >= ? AND ${column} < ?)`)
  params.push(digits, `${digits}:`)
}

function pushTaxIdMatch(
  parts: string[],
  params: unknown[],
  digits: string,
  useNormalized = false,
): void {
  if (useNormalized) {
    if (digits.length === 9) {
      parts.push(`c.tax_id_digits = ?`)
      params.push(digits)
      return
    }
    if (digits.length >= 7 && digits.length <= 12) {
      pushDigitsPrefixRange(parts, params, 'c.tax_id_digits', digits)
    }
    return
  }
  const normalizedTax = `REPLACE(REPLACE(TRIM(COALESCE(c.tax_id, '')), ' ', ''), '-', '')`
  if (digits.length === 9) {
    parts.push(`${normalizedTax} = ?`)
    params.push(digits)
    return
  }
  if (digits.length >= 7 && digits.length <= 12) {
    parts.push(`${normalizedTax} LIKE ? ESCAPE '#'`)
    params.push(`%${escapeLikePattern(digits)}%`)
  }
}

function pushNormalizedPhoneCondition(
  parts: string[],
  params: unknown[],
  prefix: 'o.customer_phone' | 'c.phone',
  digits: string,
): void {
  if (digits.length >= 9) {
    parts.push(`${prefix}_last9 = ?`)
    params.push(digits.slice(-9))
    pushDigitsPrefixRange(parts, params, `${prefix}_digits`, digits)
    return
  }
  if (digits.length === 8) {
    // Сужаем выборку по индексу last7 (0–2 строки), затем точно проверяем хвост из 8 цифр.
    parts.push(`(${prefix}_last7 = ? AND ${prefix}_last9 LIKE ? ESCAPE '#')`)
    params.push(digits.slice(-7), `%${escapeLikePattern(digits)}`)
    pushDigitsPrefixRange(parts, params, `${prefix}_digits`, digits)
    return
  }
  // digits.length === 7
  parts.push(`${prefix}_last7 = ?`)
  params.push(digits)
  pushDigitsPrefixRange(parts, params, `${prefix}_digits`, digits)
}

function pushPhoneDigitsMatch(
  parts: string[],
  params: unknown[],
  digits: string,
  options?: OrderSearchSchemaOptions,
): void {
  if (digits.length < 7) return
  const needle = digits.length > 9 ? digits.slice(-9) : digits
  const likeNeedle = `%${escapeLikePattern(needle)}%`

  if (options?.useNormalizedOrderPhone) {
    pushNormalizedPhoneCondition(parts, params, 'o.customer_phone', digits)
  } else {
    parts.push(`${sqlPhoneDigits('o.customerPhone')} LIKE ? ESCAPE '#'`)
    params.push(likeNeedle)
  }

  if (options?.useNormalizedCustomerPhone) {
    pushNormalizedPhoneCondition(parts, params, 'c.phone', digits)
  } else {
    parts.push(`${sqlPhoneDigits('c.phone')} LIKE ? ESCAPE '#'`)
    params.push(likeNeedle)
  }
}

function pushTextLikes(parts: string[], params: unknown[], query: string): void {
  for (const variant of likeCaseVariants(query)) {
    const pattern = `%${escapeLikePattern(variant)}%`
    for (const column of TEXT_COLUMNS) {
      parts.push(`${column} LIKE ? ESCAPE '#'`)
      params.push(pattern)
    }
  }
}

function pushEmailMatch(parts: string[], params: unknown[], query: string): void {
  const pattern = `%${escapeLikePattern(query.trim())}%`
  parts.push(`o.customerEmail LIKE ? ESCAPE '#'`)
  parts.push(`c.email LIKE ? ESCAPE '#'`)
  params.push(pattern, pattern)
}

/**
 * Условие WHERE для текстового поиска заказа.
 * Предполагает `LEFT JOIN customers c ON c.id = o.customer_id`.
 */
export function buildOrderQuerySearchClause(
  rawQuery: string,
  options?: OrderSearchSchemaOptions,
): OrderSearchClause | null {
  const trimmed = String(rawQuery || '').trim()
  if (!trimmed) return null
  if (isIncompletePhoneQuery(trimmed)) return null

  const parts: string[] = []
  const params: unknown[] = []
  const lookup = parseOrderLookupId(trimmed)
  const digits = digitsOnly(trimmed)
  const identifier = isIdentifierQuery(trimmed)

  if (lookup) {
    pushOrderLookup(parts, params, lookup)
    if (isExactOrderNumberSearch(trimmed)) {
      return { sql: `(${parts.join(' OR ')})`, params }
    }
  }

  if (identifier) {
    pushTaxIdMatch(parts, params, digits, Boolean(options?.useNormalizedTaxId))
    pushPhoneDigitsMatch(parts, params, digits, options)
    if (trimmed.includes('@')) {
      pushEmailMatch(parts, params, trimmed)
    }
    if (parts.length === 0) return null
    return { sql: `(${parts.join(' OR ')})`, params }
  }

  pushTextLikes(parts, params, trimmed)
  pushTaxIdMatch(parts, params, digits, Boolean(options?.useNormalizedTaxId))
  pushPhoneDigitsMatch(parts, params, digits, options)
  if (parts.length === 0) return null
  return { sql: `(${parts.join(' OR ')})`, params }
}

function pushLookupBranches(
  branches: string[],
  params: unknown[],
  lookup: NonNullable<ReturnType<typeof parseOrderLookupId>>,
): void {
  branches.push('SELECT id FROM orders WHERE id = ?')
  params.push(lookup.numericId)
  const placeholders = lookup.candidates.map(() => '?').join(', ')
  branches.push(`SELECT id FROM orders WHERE number IN (${placeholders})`)
  params.push(...lookup.candidates)
}

function pushIdentifierBranches(
  branches: string[],
  params: unknown[],
  trimmed: string,
  digits: string,
  options?: OrderSearchSchemaOptions,
): void {
  if (digits.length === 9 || (digits.length >= 7 && digits.length <= 12)) {
    if (options?.useNormalizedTaxId) {
      if (digits.length === 9) {
        branches.push(
          'SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.tax_id_digits = ?',
        )
        params.push(digits)
      } else {
        branches.push(
          'SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.tax_id_digits >= ? AND c.tax_id_digits < ?',
        )
        params.push(digits, `${digits}:`)
      }
    } else {
      const normalizedTax = `REPLACE(REPLACE(TRIM(COALESCE(c.tax_id, '')), ' ', ''), '-', '')`
      if (digits.length === 9) {
        branches.push(
          `SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE ${normalizedTax} = ?`,
        )
        params.push(digits)
      } else {
        branches.push(
          `SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE ${normalizedTax} LIKE ? ESCAPE '#'`,
        )
        params.push(`%${escapeLikePattern(digits)}%`)
      }
    }
  }

  if (digits.length >= 7) {
    const needle = digits.length > 9 ? digits.slice(-9) : digits
    const likeNeedle = `%${escapeLikePattern(needle)}%`

    if (options?.useNormalizedOrderPhone) {
      if (digits.length >= 9) {
        branches.push('SELECT id FROM orders WHERE customer_phone_last9 = ?')
        params.push(digits.slice(-9))
      } else if (digits.length === 8) {
        branches.push(
          `SELECT id FROM orders WHERE customer_phone_last7 = ? AND customer_phone_last9 LIKE ? ESCAPE '#'`,
        )
        params.push(digits.slice(-7), `%${escapeLikePattern(digits)}`)
      } else {
        branches.push('SELECT id FROM orders WHERE customer_phone_last7 = ?')
        params.push(digits)
      }
      branches.push(
        'SELECT id FROM orders WHERE customer_phone_digits >= ? AND customer_phone_digits < ?',
      )
      params.push(digits, `${digits}:`)
    } else {
      branches.push(
        `SELECT id FROM orders WHERE ${sqlPhoneDigits('customerPhone')} LIKE ? ESCAPE '#'`,
      )
      params.push(likeNeedle)
    }

    if (options?.useNormalizedCustomerPhone) {
      if (digits.length >= 9) {
        branches.push(
          'SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.phone_last9 = ?',
        )
        params.push(digits.slice(-9))
      } else if (digits.length === 8) {
        branches.push(
          `SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.phone_last7 = ? AND c.phone_last9 LIKE ? ESCAPE '#'`,
        )
        params.push(digits.slice(-7), `%${escapeLikePattern(digits)}`)
      } else {
        branches.push(
          'SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.phone_last7 = ?',
        )
        params.push(digits)
      }
      branches.push(
        'SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.phone_digits >= ? AND c.phone_digits < ?',
      )
      params.push(digits, `${digits}:`)
    } else {
      branches.push(
        `SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE ${sqlPhoneDigits('c.phone')} LIKE ? ESCAPE '#'`,
      )
      params.push(likeNeedle)
    }
  }

  if (trimmed.includes('@')) {
    const emailPattern = `%${escapeLikePattern(trimmed)}%`
    branches.push(`SELECT id FROM orders WHERE customerEmail LIKE ? ESCAPE '#'`)
    params.push(emailPattern)
    branches.push(
      `SELECT o.id FROM customers c INNER JOIN orders o ON o.customer_id = c.id WHERE c.email LIKE ? ESCAPE '#'`,
    )
    params.push(emailPattern)
  }
}

/**
 * UNION-подзапрос для CTE matched_ids (возвращает id заказов):
 * - каждую ветку SQLite выполняет по своему B-tree/covering-индексу (без OR между таблицами);
 * - поиск по позициям идёт только по items.search_text (или items.type), никогда по тяжёлому items.params.
 */
export function buildOrderSearchMatchIdsSubquery(
  rawQuery: string,
  options?: OrderSearchSchemaOptions,
): OrderSearchClause | null {
  const trimmed = String(rawQuery || '').trim()
  if (!trimmed) return null
  if (isIncompletePhoneQuery(trimmed)) return null

  const lookup = parseOrderLookupId(trimmed)
  if (isExplicitOrderNumberQuery(trimmed) && !lookup) return null

  const digits = digitsOnly(trimmed)
  const identifier = isIdentifierQuery(trimmed)
  const branches: string[] = []
  const params: unknown[] = []

  if (lookup && isExactOrderNumberSearch(trimmed)) {
    pushLookupBranches(branches, params, lookup)
    return { sql: branches.join('\nUNION\n'), params }
  }

  if (identifier) {
    if (lookup) {
      pushLookupBranches(branches, params, lookup)
    }
    pushIdentifierBranches(branches, params, trimmed, digits, options)
    if (branches.length === 0) return null
    return { sql: branches.join('\nUNION\n'), params }
  }

  const variants = likeCaseVariants(trimmed)
  const variantPatterns = variants.map((variant) => `%${escapeLikePattern(variant)}%`)

  const orderConds: string[] = []
  for (const pattern of variantPatterns) {
    for (const column of ORDERS_TEXT_COLUMNS) {
      orderConds.push(`${column} LIKE ? ESCAPE '#'`)
      params.push(pattern)
    }
  }
  branches.push(`SELECT id FROM orders WHERE (${orderConds.join(' OR ')})`)

  const customerConds: string[] = []
  for (const pattern of variantPatterns) {
    for (const column of CUSTOMERS_TEXT_COLUMNS) {
      customerConds.push(`${column} LIKE ? ESCAPE '#'`)
      params.push(pattern)
    }
  }
  branches.push(
    `SELECT o.id FROM orders o WHERE o.customer_id IN (SELECT id FROM customers WHERE (${customerConds.join(' OR ')}))`,
  )

  const itemCol = options?.useItemSearchText ? 'search_text' : 'type'
  const itemConds: string[] = []
  for (const pattern of variantPatterns) {
    itemConds.push(`${itemCol} LIKE ? ESCAPE '#'`)
    params.push(pattern)
  }
  branches.push(`SELECT orderId AS id FROM items WHERE (${itemConds.join(' OR ')})`)

  if (digits.length >= 7) {
    pushIdentifierBranches(branches, params, trimmed, digits, options)
  }

  return { sql: branches.join('\nUNION\n'), params }
}
