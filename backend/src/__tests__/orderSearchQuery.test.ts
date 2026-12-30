import { OrderRepository } from '../repositories/orderRepository'
import { getDb } from '../config/database'
import { invalidateTableSchemaCache } from '../utils/tableSchemaCache'
import { stripHeavyItemParamsForLightList } from '../models/mappers/itemMapper'
import {
  buildOrderQuerySearchClause,
  buildOrderSearchMatchIdsSubquery,
  digitsOnly,
  isExactOrderNumberSearch,
  isExplicitOrderNumberQuery,
  isIdentifierQuery,
  isIncompletePhoneQuery,
  likeCaseVariants,
  parseOrderLookupId,
} from '../modules/orders/utils/orderSearchQuery'

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}))

describe('orderSearchQuery', () => {
  it('явный номер заказа ищет только id/number', () => {
    const clause = buildOrderQuerySearchClause('ORD-10104')
    expect(clause).not.toBeNull()
    expect(clause!.sql).toContain('o.id = ?')
    expect(clause!.sql).toContain('o.number IN')
    expect(clause!.sql).not.toContain('tax_id')
    expect(clause!.sql).not.toContain('customerName')
    expect(clause!.params).toContain(10104)
    expect(clause!.params).toContain('ORD-10104')
    expect(isExplicitOrderNumberQuery('#10104')).toBe(true)
  })

  it('старый номер 2112 ищется точечно, без LIKE и без зависимости от лимита', () => {
    expect(isExactOrderNumberSearch('2112')).toBe(true)
    expect(isExactOrderNumberSearch('#2112')).toBe(true)
    expect(isExactOrderNumberSearch('ORD-2112')).toBe(true)
    const clause = buildOrderQuerySearchClause('2112')
    expect(clause!.sql).toContain('o.id = ?')
    expect(clause!.params[0]).toBe(2112)
    expect(clause!.params).toContain('ORD-2112')
    expect(clause!.sql).not.toContain('LIKE')
    expect(clause!.sql).not.toContain('customerName')
  })

  it('УНП из 9 цифр ищет tax_id и не режет выдачу поиском по имени', () => {
    expect(isIdentifierQuery('100582333')).toBe(true)
    expect(isExactOrderNumberSearch('100582333')).toBe(false)
    const clause = buildOrderQuerySearchClause('100582333')
    expect(clause!.sql).toContain('c.tax_id')
    expect(clause!.sql).toContain('o.customerPhone')
    expect(clause!.sql).not.toContain('customerName LIKE')
    expect(clause!.params).toContain('100582333')
  })

  it('телефон с маской ищет по цифрам, а не как номер заказа', () => {
    const clause = buildOrderQuerySearchClause('+375 (29) 123-45-67')
    expect(isIdentifierQuery('+375 (29) 123-45-67')).toBe(true)
    expect(parseOrderLookupId('+375 (29) 123-45-67')).toBeNull()
    expect(clause!.sql).toContain('REPLACE')
    expect(clause!.params.some((p) => String(p).includes('291234567'))).toBe(true)
    expect(digitsOnly('+375 (29) 123-45-67')).toBe('375291234567')
  })

  it('поиск по позициям использует matched_ids CTE (search_text или type), никогда не items.params LIKE', async () => {
    invalidateTableSchemaCache()
    const allWithSearchText = jest.fn(async (sql: string) => {
      if (String(sql).includes('PRAGMA table_info(items)')) {
        return [{ name: 'search_text' }]
      }
      return []
    })
    ;(getDb as jest.Mock).mockResolvedValue({
      all: allWithSearchText,
      get: jest.fn(async () => null),
      run: jest.fn(),
    })

    await OrderRepository.searchOrders(1, { query: 'Дипломы сертификаты', all: true, light: true })

    const selectCallWithIndex = (allWithSearchText.mock.calls as unknown as Array<[string, ...unknown[]]>).find((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCallWithIndex).toBeDefined()
    const sqlWithIndex = String(selectCallWithIndex![0])
    expect(sqlWithIndex).toContain('matched_ids AS (')
    expect(sqlWithIndex).toContain("search_text LIKE ? ESCAPE '#'")
    expect(sqlWithIndex).not.toContain('params LIKE')

    invalidateTableSchemaCache()
    const allFallback = jest.fn(async () => [])
    ;(getDb as jest.Mock).mockResolvedValue({
      all: allFallback,
      get: jest.fn(async () => null),
      run: jest.fn(),
    })

    await OrderRepository.searchOrders(1, { query: 'Дипломы сертификаты', all: true, light: true })

    const selectCallFallback = (allFallback.mock.calls as unknown as Array<[string, ...unknown[]]>).find((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCallFallback).toBeDefined()
    const sqlFallback = String(selectCallFallback![0])
    expect(sqlFallback).toContain('matched_ids AS (')
    expect(sqlFallback).toContain("type LIKE ? ESCAPE '#'")
    expect(sqlFallback).not.toContain('search_text LIKE')
    expect(sqlFallback).not.toContain('params LIKE')
  })

  it('имя клиента остаётся текстовым LIKE с вариантами регистра', () => {
    expect(isIdentifierQuery('Иванов')).toBe(false)
    const clause = buildOrderQuerySearchClause('Иванов')
    expect(clause!.sql).toContain('o.customerName LIKE')
    expect(clause!.sql).toContain('c.company_name LIKE')
    expect(likeCaseVariants('Иванов')).toEqual(expect.arrayContaining(['Иванов', 'иванов']))
  })

  it('неполный префикс номера заказа (ORD-, WEB-, site-ord-, #) возвращает пустой результат без SQL WHERE 1=1', async () => {
    invalidateTableSchemaCache()
    const all = jest.fn(async () => [])
    ;(getDb as jest.Mock).mockResolvedValue({ all, get: jest.fn(async () => null), run: jest.fn() })

    for (const prefix of ['ORD-', 'WEB-', 'MAP-', 'TG-', 'site-ord-', 'tg-ord-', '#', 'ORD-abc']) {
      expect(buildOrderQuerySearchClause(prefix)).toBeNull()
      expect(buildOrderSearchMatchIdsSubquery(prefix)).toBeNull()
      const res = await OrderRepository.searchOrders(1, { query: prefix, all: true, light: true, limit: 500 })
      expect(res).toEqual([])
    }
    const selectCalls = (all.mock.calls as unknown as Array<[string, ...unknown[]]>).filter((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCalls).toHaveLength(0)
  })

  it('недописанный телефон (+375 29, 375-29, ---) не запускает 52 LIKE и items.params', async () => {
    invalidateTableSchemaCache()
    const all = jest.fn(async () => [])
    ;(getDb as jest.Mock).mockResolvedValue({ all, get: jest.fn(async () => null), run: jest.fn() })

    for (const partial of ['+375 29', '375-29', '123-456', '---', '+++']) {
      expect(isIncompletePhoneQuery(partial)).toBe(true)
      expect(buildOrderQuerySearchClause(partial)).toBeNull()
      expect(buildOrderSearchMatchIdsSubquery(partial)).toBeNull()
      const res = await OrderRepository.searchOrders(1, { query: partial, all: true, light: true, limit: 500 })
      expect(res).toEqual([])
    }
    // Чистые цифры — это номер заказа, не недописанный телефон
    expect(isIncompletePhoneQuery('2112')).toBe(false)
    const selectCalls = (all.mock.calls as unknown as Array<[string, ...unknown[]]>).filter((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCalls).toHaveLength(0)
  })

  it('при наличии нормализованных колонок телефон и УНП ищутся по индексам без REPLACE', () => {
    const schema = {
      useNormalizedOrderPhone: true,
      useNormalizedCustomerPhone: true,
      useNormalizedTaxId: true,
    }

    const phone12 = buildOrderQuerySearchClause('+375 (29) 123-45-67', schema)
    expect(phone12!.sql).toContain('o.customer_phone_last9 = ?')
    expect(phone12!.sql).toContain('c.phone_last9 = ?')
    expect(phone12!.sql).toContain('o.customer_phone_digits >= ? AND o.customer_phone_digits < ?')
    expect(phone12!.sql).not.toContain('REPLACE(')
    expect(phone12!.params).toContain('291234567')

    const phone7 = buildOrderQuerySearchClause('123-45-67', schema)
    expect(phone7!.sql).toContain('o.customer_phone_last7 = ?')
    expect(phone7!.sql).toContain('c.phone_last7 = ?')
    expect(phone7!.sql).not.toContain('REPLACE(')

    const phone8 = buildOrderQuerySearchClause('9123-45-67', schema)
    expect(phone8!.sql).toContain('o.customer_phone_last7 = ? AND o.customer_phone_last9 LIKE ?')
    expect(phone8!.sql).not.toContain('REPLACE(')

    const tax9 = buildOrderQuerySearchClause('100582333', schema)
    expect(tax9!.sql).toContain('c.tax_id_digits = ?')
    expect(tax9!.sql).not.toContain('REPLACE(')
  })

  it('префиксы WEB-, MAP-, TG- и короткий номер ищут точечно по индексу (без LIKE и с LIMIT)', async () => {
    invalidateTableSchemaCache()
    const all = jest.fn(async () => [])
    ;(getDb as jest.Mock).mockResolvedValue({ all, get: jest.fn(async () => null), run: jest.fn() })

    for (const q of ['WEB-0042', 'MAP-15', 'TG-7']) {
      expect(isExplicitOrderNumberQuery(q)).toBe(true)
      expect(isExactOrderNumberSearch(q)).toBe(true)
      const clause = buildOrderQuerySearchClause(q)
      expect(clause).not.toBeNull()
      expect(clause!.sql).toContain('o.id = ?')
      expect(clause!.sql).toContain('o.number IN')
      expect(clause!.sql).not.toContain('LIKE')
    }

    const padded = parseOrderLookupId('42')
    expect(padded!.candidates).toEqual(
      expect.arrayContaining(['ORD-0042', 'WEB-0042', 'MAP-0042', 'TG-0042']),
    )

    await OrderRepository.searchOrders(1, { query: 'WEB-0042', all: true, light: true, limit: 500 })
    const selectCall = (all.mock.calls as unknown as Array<[string, ...unknown[]]>).find((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCall).toBeDefined()
    expect(String(selectCall![0])).toContain('matched_ids AS (')
    expect(String(selectCall![0])).toContain('LIMIT ? OFFSET ?')
    expect(String(selectCall![0])).not.toContain('params LIKE')
  })

  it('buildOrderSearchMatchIdsSubquery строит UNION по индексам и согласованные ?-параметры', () => {
    const schema = {
      useNormalizedOrderPhone: true,
      useNormalizedCustomerPhone: true,
      useNormalizedTaxId: true,
      useItemSearchText: true,
    }

    const assertParamsMatch = (clause: NonNullable<ReturnType<typeof buildOrderSearchMatchIdsSubquery>>) => {
      const placeholders = (clause.sql.match(/\?/g) || []).length
      expect(placeholders).toBe(clause.params.length)
      expect(clause.sql).not.toContain('params LIKE')
    }

    const exact = buildOrderSearchMatchIdsSubquery('ORD-10104', schema)!
    expect(exact).not.toBeNull()
    expect(exact.sql).toContain('SELECT id FROM orders WHERE id = ?')
    expect(exact.sql).toContain('SELECT id FROM orders WHERE number IN')
    expect(exact.sql).toContain('\nUNION\n')
    expect(exact.sql).not.toContain('LIKE')
    assertParamsMatch(exact)

    const shortNum = buildOrderSearchMatchIdsSubquery('2112', schema)!
    expect(shortNum.sql).not.toContain('LIKE')
    expect(shortNum.params[0]).toBe(2112)
    assertParamsMatch(shortNum)

    const phone = buildOrderSearchMatchIdsSubquery('+375 (29) 123-45-67', schema)!
    expect(phone.sql).toContain('customer_phone_last9 = ?')
    expect(phone.sql).toContain('c.phone_last9 = ?')
    expect(phone.sql).toContain('customer_phone_digits >= ? AND customer_phone_digits < ?')
    expect(phone.sql).not.toContain('REPLACE(')
    assertParamsMatch(phone)

    const phone8 = buildOrderSearchMatchIdsSubquery('9123-45-67', schema)!
    expect(phone8.sql).toContain("customer_phone_last7 = ? AND customer_phone_last9 LIKE ? ESCAPE '#'")
    expect(phone8.sql).toContain("c.phone_last7 = ? AND c.phone_last9 LIKE ? ESCAPE '#'")
    assertParamsMatch(phone8)

    const tax9 = buildOrderSearchMatchIdsSubquery('100582333', schema)!
    expect(tax9.sql).toContain('c.tax_id_digits = ?')
    expect(tax9.sql).toContain('SELECT id FROM orders WHERE id = ?')
    expect(tax9.sql).not.toContain('REPLACE(')
    assertParamsMatch(tax9)

    const tax8 = buildOrderSearchMatchIdsSubquery('10058233', schema)!
    expect(tax8.sql).toContain('c.tax_id_digits >= ? AND c.tax_id_digits < ?')
    assertParamsMatch(tax8)

    const taxLegacy = buildOrderSearchMatchIdsSubquery('100582333', {})!
    expect(taxLegacy.sql).toContain('REPLACE(REPLACE(TRIM(COALESCE(c.tax_id')
    assertParamsMatch(taxLegacy)

    const email = buildOrderSearchMatchIdsSubquery('user@example.com', schema)!
    expect(email.sql).toContain("customerEmail LIKE ? ESCAPE '#'")
    expect(email.sql).toContain("c.email LIKE ? ESCAPE '#'")
    assertParamsMatch(email)

    const textIndexed = buildOrderSearchMatchIdsSubquery('Иванов', schema)!
    expect(textIndexed.sql).toContain('o.customer_id IN (SELECT id FROM customers WHERE')
    expect(textIndexed.sql).toContain("SELECT orderId AS id FROM items WHERE (search_text LIKE ? ESCAPE '#'")
    assertParamsMatch(textIndexed)

    const textFallback = buildOrderSearchMatchIdsSubquery('Иванов', { ...schema, useItemSearchText: false })!
    expect(textFallback.sql).toContain("SELECT orderId AS id FROM items WHERE (type LIKE ? ESCAPE '#'")
    expect(textFallback.sql).not.toContain('search_text LIKE')
    assertParamsMatch(textFallback)

    const mixed = buildOrderSearchMatchIdsSubquery('ИП 100582333', schema)!
    expect(mixed.sql).toContain('o.customer_id IN (SELECT id FROM customers WHERE')
    expect(mixed.sql).toContain('c.tax_id_digits = ?')
    expect(mixed.sql).toContain('customer_phone_last9 = ?')
    assertParamsMatch(mixed)

    for (const emptyOrBad of ['', '   ', 'ORD-', 'WEB-', 'site-ord-', '#', 'ORD-abc', '+375 29', '---']) {
      expect(buildOrderSearchMatchIdsSubquery(emptyOrBad, schema)).toBeNull()
    }
  })

  it('getItemsByOrderIds дробит IN (...) на чанки по 500 ID', async () => {
    const all = jest.fn(async () => [])
    ;(getDb as jest.Mock).mockResolvedValue({ all, get: jest.fn(async () => null), run: jest.fn() })
    const ids = Array.from({ length: 1200 }, (_, i) => i + 1)

    await OrderRepository.getItemsByOrderIds(ids)
    const itemQueries = (all.mock.calls as unknown as Array<[string, ...unknown[]]>).filter((c) =>
      String(c[0]).includes('FROM items WHERE orderId IN'),
    )
    expect(itemQueries).toHaveLength(3)
  })

  it('stripHeavyItemParamsForLightList вырезает тяжёлые поля, сохраняя SLA и цены', () => {
    const rawItem = {
      id: 10,
      orderId: 99,
      type: 'Визитки',
      price: 25,
      quantity: 100,
      params: {
        description: 'Визитки двухсторонние',
        productName: 'Визитки',
        priceType: 'urgent',
        readyDate: '2026-12-30T15:00:00.000Z',
        storedTotalCost: 25,
        designState: { pages: [{ fabricJSON: { objects: ['x'.repeat(5000)] } }] },
        photoBatch: { totalFiles: 20, files: ['y'.repeat(5000)] },
        previewDataUrl: 'data:image/png;base64,AAAA',
        oversizedNote: 'z'.repeat(2500),
        specifications: {
          printType: 'premium',
          paperType: 'glossy',
          designState: { huge: true },
          inlineThumb: 'data:image/jpeg;base64,BBBB',
          longSpec: 'w'.repeat(1200),
        },
      },
    } as any

    const light = stripHeavyItemParamsForLightList(rawItem)
    const p = light.params as Record<string, any>
    expect(p.description).toBe('Визитки двухсторонние')
    expect(p.productName).toBe('Визитки')
    expect(p.priceType).toBe('urgent')
    expect(p.readyDate).toBe('2026-12-30T15:00:00.000Z')
    expect(p.storedTotalCost).toBe(25)
    expect(p.designState).toBeUndefined()
    expect(p.photoBatch).toBeUndefined()
    expect(p.previewDataUrl).toBeUndefined()
    expect(p.oversizedNote).toBeUndefined()
    expect(p.specifications).toEqual({
      printType: 'premium',
      paperType: 'glossy',
    })
  })

  it('searchOrders добавляет LEFT JOIN departments d при наличии fulfillment_department_id', async () => {
    invalidateTableSchemaCache()
    const all = jest.fn(async (sql: string) => {
      const s = String(sql)
      if (s.includes('PRAGMA table_info(orders)')) {
        return [{ name: 'fulfillment_department_id' }]
      }
      if (s.includes('PRAGMA table_info(departments)')) {
        return [{ name: 'name' }, { name: 'code' }]
      }
      return []
    })
    ;(getDb as jest.Mock).mockResolvedValue({ all, get: jest.fn(async () => null), run: jest.fn() })

    await OrderRepository.searchOrders(1, { query: 'WEB-0042', all: true, light: true, limit: 500 })

    const selectCall = (all.mock.calls as unknown as Array<[string, ...unknown[]]>).find((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCall).toBeDefined()
    const sql = String(selectCall![0])
    expect(sql).toContain('LEFT JOIN departments d ON d.id = p.fulfillment_department_id')
    expect(sql).toContain('d.name as fulfillment_department_name')
    expect(sql).toContain('d.code as fulfillment_department_code')
  })
})
