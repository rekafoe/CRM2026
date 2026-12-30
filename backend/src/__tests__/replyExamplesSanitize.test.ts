import {
  sanitizeExampleReply,
  sanitizeReplyPii,
  sanitizeReplyPrices,
} from '../modules/ai-chat/replyExamplesService'

describe('sanitizeReplyPii and sanitizeExampleReply', () => {
  it('masks Belarusian and international phone numbers', () => {
    const input = [
      'BY +: +375 (29) 123-45-67',
      'BY compact: 375331234567',
      'BY 80: 80(44) 765-43-21',
      'BY 80 compact: 80251234567',
      'BY 8 (029): 8 (029) 555-44-33',
      'RU: +7 (999) 123-45-67',
      'RU 8: 8 (495) 123-45-67',
      'PL: +48 500 600 700',
    ].join('\n')

    const sanitized = sanitizeReplyPii(input)
    expect(sanitized).toBe([
      'BY +: [телефон]',
      'BY compact: [телефон]',
      'BY 80: [телефон]',
      'BY 80 compact: [телефон]',
      'BY 8 (029): [телефон]',
      'RU: [телефон]',
      'RU 8: [телефон]',
      'PL: [телефон]',
    ].join('\n'))
  })

  it('masks client emails while preserving official public PrintCore emails and @handles', () => {
    const input =
      'Пишите с ivan.petrov@gmail.com или anna@company.by на zakaz@printcore.by (или info@printcore.by), а макет шлите в @printcorecenter.'
    const sanitized = sanitizeReplyPii(input)
    expect(sanitized).toBe(
      'Пишите с [email] или [email] на zakaz@printcore.by (или info@printcore.by), а макет шлите в @printcorecenter.',
    )
  })

  it('masks client order numbers (WEB-12345, ORD-1234, site-ord-12345)', () => {
    const input = 'По заказам WEB-12345, ORD-1234, site-ord-12345 и заказ №98765 статус готов.'
    const sanitized = sanitizeReplyPii(input)
    expect(sanitized).toBe(
      'По заказам [номер заказа], [номер заказа], [номер заказа] и заказ [номер заказа] статус готов.',
    )
  })

  it('does not touch sizes, quantities, dates, or regulatory price thresholds', () => {
    const input =
      'Визитки 90x50 и листовки 210х297, тираж 1000 шт., готовность 25.12. Мин. заказ 20 BYN, предоплата от 50 BYN, доставка от 100 BYN по Минску и от 300 BYN по РБ, дизайн от 30 BYN.'
    const sanitized = sanitizeExampleReply(input)
    expect(sanitized).toBe(input)
  })

  it('masks both PII and concrete product prices in sanitizeExampleReply while keeping sanitizeReplyPrices intact', () => {
    const input =
      'Клиент +375 29 111-22-33 (test@mail.ru), заказ WEB-54321: 100 визиток 90x50 стоят 45.50 BYN, готовность 25.12.'
    expect(sanitizeExampleReply(input)).toBe(
      'Клиент [телефон] ([email]), заказ [номер заказа]: 100 визиток 90x50 стоят [цена из CRM], готовность 25.12.',
    )
    expect(sanitizeReplyPrices('100 визиток стоят 45.50 BYN')).toBe('100 визиток стоят [цена из CRM]')
  })
})
