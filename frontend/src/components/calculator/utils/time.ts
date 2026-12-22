import type { PriceType as PriceTypeDTO } from '../../../types/pricing';

export type PriceType = string;

const baseDaysMap: Record<string, number> = {
  standard: 3,
  urgent: 1,
  online: 3,
  promo: 7,
  special: 7,
};

function findInCatalog(
  priceType: string,
  catalog?: Pick<PriceTypeDTO, 'key' | 'productionDays' | 'slaLabelCrm' | 'isUrgent'>[]
) {
  if (!catalog || catalog.length === 0) return undefined;
  const key = String(priceType || '').trim().toLowerCase();
  return catalog.find((pt) => pt.key.toLowerCase() === key);
}

export function getProductionDaysByPriceType(
  priceType: PriceType,
  catalog?: Pick<PriceTypeDTO, 'key' | 'productionDays' | 'slaLabelCrm' | 'isUrgent'>[]
): number {
  const fromCatalog = findInCatalog(priceType, catalog);
  if (fromCatalog && Number.isFinite(fromCatalog.productionDays)) {
    return fromCatalog.productionDays;
  }
  return baseDaysMap[String(priceType || '').trim().toLowerCase()] ?? 3;
}

export function getProductionTimeLabel(
  priceType: PriceType,
  catalog?: Pick<PriceTypeDTO, 'key' | 'productionDays' | 'slaLabelCrm' | 'isUrgent'>[]
): string {
  const fromCatalog = findInCatalog(priceType, catalog);
  if (fromCatalog?.slaLabelCrm && fromCatalog.slaLabelCrm.trim()) {
    return fromCatalog.slaLabelCrm.trim();
  }
  if (fromCatalog?.isUrgent || String(priceType || '').trim().toLowerCase() === 'urgent') {
    return '1–3 часа';
  }
  const days = getProductionDaysByPriceType(priceType, catalog);
  return getProductionTimeLabelFromDays(days);
}

export function getProductionTimeLabelFromDays(days: number): string {
  if (days === 1) return '1 день';
  if (days >= 2 && days <= 4) return `${days} дня`;
  return `${days} дней`;
}
