/**
 * Константы и чистые расчётные хелперы клиентской бонусной системы.
 * Синхронны с правилами сайта (printcore-backend/src/bonuses/bonus.constants.ts).
 */
export const BONUS_EARN_RATE = 0.02
export const BONUS_CAP = 100
export const BONUS_MAX_REDEEM_RATIO = 0.5

export function roundBonusMoney(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}

export function calculateMaxBonusRedeem(balance: number, goodsSubtotal: number): number {
  const safeBalance = Math.max(0, Number.isFinite(balance) ? balance : 0)
  const safeSubtotal = Math.max(0, Number.isFinite(goodsSubtotal) ? goodsSubtotal : 0)
  return roundBonusMoney(Math.min(safeBalance, safeSubtotal * BONUS_MAX_REDEEM_RATIO))
}

export function calculateBonusEarnAmount(payableGoods: number, currentBalance: number): number {
  const safePayable = Math.max(0, Number.isFinite(payableGoods) ? payableGoods : 0)
  const safeBalance = Math.max(0, Number.isFinite(currentBalance) ? currentBalance : 0)
  const raw = roundBonusMoney(safePayable * BONUS_EARN_RATE)
  const room = Math.max(0, roundBonusMoney(BONUS_CAP - safeBalance))
  return roundBonusMoney(Math.min(raw, room))
}
