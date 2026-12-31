export const PROMO_CODES: Record<string, number> = {
  printmore2026: 10, // Скидка 10%
  sorry30: 30, // Временный промокод: скидка 30%
}

export interface ResolvedPromoCode {
  code: string
  discountPercent: number
}

export function resolvePromoCodeDiscount(rawCode: string): ResolvedPromoCode | null {
  const normalized = String(rawCode ?? '').trim().toLowerCase()
  const discountPercent = PROMO_CODES[normalized]
  if (!Number.isFinite(discountPercent) || discountPercent <= 0) {
    return null
  }
  return { code: normalized, discountPercent }
}
