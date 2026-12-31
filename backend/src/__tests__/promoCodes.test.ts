import { resolvePromoCodeDiscount } from '../constants/promoCodes'

describe('resolvePromoCodeDiscount', () => {
  it('resolves known promo codes case-insensitively with trimming', () => {
    expect(resolvePromoCodeDiscount('  SORRY30 ')).toEqual({
      code: 'sorry30',
      discountPercent: 30,
      maxUsesPerCustomer: 1,
    })
    expect(resolvePromoCodeDiscount('PrintMore2026')).toEqual({
      code: 'printmore2026',
      discountPercent: 10,
    })
  })

  it('returns null for unknown or empty promo codes', () => {
    expect(resolvePromoCodeDiscount('')).toBeNull()
    expect(resolvePromoCodeDiscount('unknown99')).toBeNull()
  })
})
