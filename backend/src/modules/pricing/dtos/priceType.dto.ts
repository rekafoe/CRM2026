export type PriceTypeApplyTarget = 'print_only' | 'full_item';
export type PriceTypeLegalDiscountPolicy = 'allowed' | 'forbidden' | 'best_of';
export type PriceTypeChannel = 'crm' | 'website' | 'mini_app';
export type PriceTypeCustomerType = 'individual' | 'legal';

export const PRICE_TYPE_APPLY_TARGETS: ReadonlySet<PriceTypeApplyTarget> = new Set([
  'print_only',
  'full_item',
]);

export const PRICE_TYPE_LEGAL_DISCOUNT_POLICIES: ReadonlySet<PriceTypeLegalDiscountPolicy> = new Set([
  'allowed',
  'forbidden',
  'best_of',
]);

export const PRICE_TYPE_CHANNELS: ReadonlySet<PriceTypeChannel> = new Set([
  'crm',
  'website',
  'mini_app',
]);

export interface PriceTypeDTO {
  id: number;
  key: string;
  name: string;
  multiplier: number;
  productionDays: number;
  description?: string | null;
  sortOrder: number;
  isSystem: boolean;
  isActive: boolean;
  showInCrm: boolean;
  showOnWebsite: boolean;
  showInMiniapp: boolean;
  legalOnly: boolean;
  applyTarget: PriceTypeApplyTarget;
  legalDiscountPolicy: PriceTypeLegalDiscountPolicy;
  isUrgent: boolean;
  slaCrmHours?: number | null;
  slaWebsiteHours?: number | null;
  slaLabelCrm?: string | null;
  slaLabelWebsite?: string | null;
  color?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface PriceTypeListFilter {
  activeOnly?: boolean;
  channel?: PriceTypeChannel;
  customerType?: PriceTypeCustomerType;
  includeLegalOnly?: boolean;
}

export interface PriceTypeInfoEntry {
  name: string;
  description: string | null;
  color?: string | null;
  isUrgent?: boolean;
  legalDiscountPolicy?: PriceTypeLegalDiscountPolicy;
  applyTarget?: PriceTypeApplyTarget;
  productionDays?: number;
  slaLabelCrm?: string | null;
  slaLabelWebsite?: string | null;
}

export interface CreatePriceTypeDTO {
  key: string;
  name: string;
  multiplier: number;
  productionDays?: number;
  description?: string | null;
  sortOrder?: number;
  showInCrm?: boolean;
  showOnWebsite?: boolean;
  showInMiniapp?: boolean;
  legalOnly?: boolean;
  applyTarget?: PriceTypeApplyTarget;
  legalDiscountPolicy?: PriceTypeLegalDiscountPolicy;
  isUrgent?: boolean;
  slaCrmHours?: number | null;
  slaWebsiteHours?: number | null;
  slaLabelCrm?: string | null;
  slaLabelWebsite?: string | null;
  color?: string | null;
}

export interface UpdatePriceTypeDTO {
  name?: string;
  multiplier?: number;
  productionDays?: number;
  description?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  showInCrm?: boolean;
  showOnWebsite?: boolean;
  showInMiniapp?: boolean;
  legalOnly?: boolean;
  applyTarget?: PriceTypeApplyTarget;
  legalDiscountPolicy?: PriceTypeLegalDiscountPolicy;
  isUrgent?: boolean;
  slaCrmHours?: number | null;
  slaWebsiteHours?: number | null;
  slaLabelCrm?: string | null;
  slaLabelWebsite?: string | null;
  color?: string | null;
}
