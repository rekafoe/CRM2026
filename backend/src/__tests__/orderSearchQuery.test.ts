import { OrderRepository } from '../repositories/orderRepository'
import { getDb } from '../config/database'
import { invalidateTableSchemaCache } from '../utils/tableSchemaCache'
import {
  buildOrderQuerySearchClause,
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

  it('поиск по типу и параметрам позиции остаётся включённым в light-режиме пула', async () => {
    invalidateTableSchemaCache()
    const all = jest.fn(async () => [])
    ;(getDb as jest.Mock).mockResolvedValue({ all, get: jest.fn(async () => null), run: jest.fn() })

    await OrderRepository.searchOrders(1, { query: 'Дипломы сертификаты', all: true, light: true })

    const selectCall = (all.mock.calls as unknown as Array<[string, ...unknown[]]>).find((c) =>
      String(c[0]).includes('FROM orders'),
    )
    expect(selectCall).toBeDefined()
    const sql = String(selectCall![0])
    expect(sql).toContain('i.type LIKE ? ESCAPE')
    expect(sql).toContain('i.params LIKE ? ESCAPE')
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
    expect(String(selectCall![0])).toContain('LIMIT ? OFFSET ?')
    expect(String(selectCall![0])).not.toContain('i.params LIKE')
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
})
