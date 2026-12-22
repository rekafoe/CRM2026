import { PriceTypeApplyTarget, PriceTypeLegalDiscountPolicy } from '../pricing/dtos/priceType.dto';

export type StackingMode = 'max' | 'cascade' | 'exclusive';
export type MarginGuardMode = 'clamp' | 'require_approval' | 'warn_only';
export type ScaleType = 'order_amount' | 'cumulative_turnover';
export type TurnoverPeriodKind =
  | 'calendar_month'
  | 'calendar_quarter'
  | 'rolling_30d'
  | 'rolling_90d'
  | 'year'
  | 'all_time';
export type TurnoverBasis =
  | 'completed_or_paid'
  | 'non_cancelled_orders'
  | 'completed_orders'
  | 'paid_orders';
export type LegalDiscountProfileStatus = 'draft' | 'active' | 'suspended' | 'expired';
export type OrderDiscountSource = 'none' | 'auto_legal' | 'manual' | 'approved_override';

export interface LegalCustomerGroup {
  id: number;
  name: string;
  notes: string | null;
  aggregateTurnover: boolean;
  memberCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface LegalDiscountScaleTier {
  id?: number;
  scaleId?: number;
  minThreshold: number;
  maxThreshold: number | null;
  discountPercent: number;
  label: string | null;
  sortOrder: number;
}

export interface LegalDiscountScale {
  id: number;
  name: string;
  scaleType: ScaleType;
  periodKind: TurnoverPeriodKind;
  holdPreviousPeriod: boolean;
  turnoverBasis: TurnoverBasis;
  isDefault: boolean;
  isActive: boolean;
  validFrom: string | null;
  validTo: string | null;
  notes: string | null;
  tiers: LegalDiscountScaleTier[];
  createdAt: string;
  updatedAt: string;
}

export interface LegalDiscountProfile {
  id: number;
  customerId: number | null;
  legalGroupId: number | null;
  contractNumber: string | null;
  contractDate: string | null;
  validFrom: string | null;
  validTo: string | null;
  status: LegalDiscountProfileStatus;
  baseDiscountPercent: number;
  priceTypeKey: string | null;
  turnoverScaleId: number | null;
  orderAmountScaleId: number | null;
  stackingMode: StackingMode;
  maxTotalDiscountPercent: number | null;
  excludeUrgent: boolean;
  excludeDesign: boolean;
  allowBonuses: boolean;
  marginMode: MarginGuardMode | null;
  minMarkupPercent: number | null;
  notes: string | null;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface LegalDiscountGlobalSettings {
  stackingMode: StackingMode;
  maxDiscountPercent: number;
  minMarkupPercent: number;
  marginMode: MarginGuardMode;
}

export interface DateRange {
  startIso: string | null;
  endIso: string | null;
}

export interface TurnoverSnapshot {
  periodKind: TurnoverPeriodKind;
  turnoverBasis: TurnoverBasis;
  holdPreviousPeriod: boolean;
  aggregatedGroupId: number | null;
  customerIds: number[];
  currentPeriodTurnover: number;
  previousPeriodTurnover: number;
  effectiveTurnover: number;
  currentRange: DateRange;
  previousRange: DateRange | null;
}

export type ItemDiscountReason =
  | 'applied'
  | 'no_discount'
  | 'excluded_design'
  | 'excluded_urgent'
  | 'policy_forbidden'
  | 'best_of_kept_price_type'
  | 'best_of_legal_discount_won';

export interface ItemLegalDiscountMeta {
  applied: boolean;
  requestedPercent: number;
  effectivePercent: number;
  discountAmount: number;
  baseTotalCost: number;
  finalTotalCost: number;
  priceTypeKey: string;
  policy: PriceTypeLegalDiscountPolicy;
  reason: ItemDiscountReason;
  directCost: number | null;
  minAllowedPrice: number | null;
  marginClamped: boolean;
  marginWarning: boolean;
  requiresApproval: boolean;
}

export interface DiscountCandidate {
  kind: 'profile_base' | 'order_amount_scale' | 'cumulative_turnover_scale';
  label: string;
  percent: number;
  applied: boolean;
  meta?: Record<string, unknown>;
}

export interface OrderDiscountBreakdownItem extends ItemLegalDiscountMeta {
  itemId: number;
}

export interface OrderDiscountBreakdown {
  version: 1;
  calculatedAt: string;
  source: OrderDiscountSource;
  customerId: number | null;
  legalGroupId: number | null;
  profileId: number | null;
  contractNumber: string | null;
  stackingMode: StackingMode;
  maxDiscountCapPercent: number;
  minMarkupPercent: number;
  marginMode: MarginGuardMode;
  candidates: DiscountCandidate[];
  chosenOrderDiscountPercent: number;
  eligibleBaseSubtotal: number;
  totalBaseSubtotal: number;
  totalFinalSubtotal: number;
  totalDiscountAmount: number;
  effectiveOrderPercent: number;
  requiresApproval: boolean;
  hasMarginClamp: boolean;
  hasMarginWarning: boolean;
  turnoverSnapshot?: TurnoverSnapshot;
  items: OrderDiscountBreakdownItem[];
}

export interface EnginePriceTypeInfo {
  key: string;
  multiplier: number;
  applyTarget: PriceTypeApplyTarget;
  legalDiscountPolicy: PriceTypeLegalDiscountPolicy;
  isUrgent: boolean;
}

export interface EngineOrderItemInput {
  id: number;
  type: string;
  quantity: number;
  baseTotalCost: number;
  baseUnitPrice: number;
  params: Record<string, unknown>;
  directCost: number | null;
}

export interface CalculateOrderDiscountsInput {
  customerId: number | null;
  legalGroupId: number | null;
  items: EngineOrderItemInput[];
  profile: LegalDiscountProfile | null;
  orderAmountScale: LegalDiscountScale | null;
  turnoverScale: LegalDiscountScale | null;
  turnoverSnapshot?: TurnoverSnapshot;
  priceTypesByKey: Map<string, EnginePriceTypeInfo>;
  settings: LegalDiscountGlobalSettings;
  referenceDate?: Date;
}

export interface RecalculateOrderDiscountResult {
  applied: boolean;
  reason?: string;
  breakdown?: OrderDiscountBreakdown;
}

export interface CustomerLegalDiscountSummary {
  customerId: number;
  isLegal: boolean;
  legalGroup: LegalCustomerGroup | null;
  activeProfile: LegalDiscountProfile | null;
  globalSettings: LegalDiscountGlobalSettings;
  orderAmountScale: LegalDiscountScale | null;
  turnoverScale: LegalDiscountScale | null;
  turnoverSnapshot: TurnoverSnapshot | null;
  currentTurnoverTier: LegalDiscountScaleTier | null;
  nextTurnoverTier: LegalDiscountScaleTier | null;
  amountToNextTier: number | null;
}
