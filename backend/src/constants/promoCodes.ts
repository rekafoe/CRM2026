export interface PromoCodeConfig {
  discountPercent: number
  /** Максимум применений на одного клиента (если не задано — без лимита). */
  maxUsesPerCustomer?: number
}

export const PROMO_CODES: Record<string, PromoCodeConfig> = {
  printmore2026: { discountPercent: 10 }, // Скидка 10%
  sorry30: { discountPercent: 30, maxUsesPerCustomer: 1 }, // Временный промокод: скидка 30%, 1 раз на клиента
}

export interface ResolvedPromoCode {
  code: string
  discountPercent: number
  maxUsesPerCustomer?: number
}

export function resolvePromoCodeDiscount(rawCode: string): ResolvedPromoCode | null {
  const normalized = String(rawCode ?? '').trim().toLowerCase()
  const config = PROMO_CODES[normalized]
  if (!config || !Number.isFinite(config.discountPercent) || config.discountPercent <= 0) {
    return null
  }
  return {
    code: normalized,
    discountPercent: config.discountPercent,
    ...(config.maxUsesPerCustomer ? { maxUsesPerCustomer: config.maxUsesPerCustomer } : {}),
  }
}
