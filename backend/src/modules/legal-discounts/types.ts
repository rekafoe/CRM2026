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

export type ContractRuleScopeType = 'category' | 'product' | 'product_subtype' | 'service';
export type ContractRuleKind = 'percent_discount' | 'fixed_unit_price' | 'price_type_override' | 'exclude';
export type PromoRuleType = 'prepayment' | 'promo_period' | 'item_volume' | 'first_legal_order';
export type PromoStackingMode = 'max' | 'cascade' | 'additive_on_top' | 'exclusive';

export interface LegalContractPriceRule {
  id: number;
  profileId: number;
  scopeType: ContractRuleScopeType;
  scopeId: number;
  subtypeKey: string | null;
  ruleKind: ContractRuleKind;
  value: number | null;
  priceTypeKey: string | null;
  minQuantity: number | null;
  maxQuantity: number | null;
  stackable: boolean;
  priority: number;
  isActive: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LegalPromoConditions {
  minPrepaymentPercent?: number;
  minOrderSubtotal?: number;
  minQuantity?: number;
  minItemSubtotal?: number;
  productIds?: number[];
  categoryIds?: number[];
  customerIds?: number[];
  legalGroupIds?: number[];
}

export interface LegalPromoRule {
  id: number;
  name: string;
  code: string | null;
  ruleType: PromoRuleType;
  discountPercent: number;
  priority: number;
  stackingMode: PromoStackingMode;
  conditions: LegalPromoConditions;
  validFrom: string | null;
  validTo: string | null;
  maxUses: number | null;
  usesCount: number;
  isActive: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LegalDiscountAuditEntry {
  id: number;
  entityType: string;
  entityId: number | null;
  action: string;
  oldJson: string | null;
  newJson: string | null;
  userId: number | null;
  userName?: string | null;
  reason: string | null;
  createdAt: string;
}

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
  | 'best_of_legal_discount_won'
  | 'contract_rule_excluded'
  | 'contract_fixed_price'
  | 'contract_price_type_override'
  | 'contract_rule_percent'
  | 'item_volume_promo';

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
  contractRuleId?: number | null;
  promoRuleIds?: number[];
}

export interface DiscountCandidate {
  kind: 'profile_base' | 'order_amount_scale' | 'cumulative_turnover_scale' | 'promo_rule';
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
  productId?: number | null;
  categoryId?: number | null;
  subtypeKey?: string | null;
  serviceId?: number | null;
}

export interface OrderDiscountContext {
  isPaid?: boolean;
  prepaymentPercent?: number;
  isFirstLegalOrder?: boolean;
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
  contractRules?: LegalContractPriceRule[];
  promoRules?: LegalPromoRule[];
  orderContext?: OrderDiscountContext;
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
  contractRules?: LegalContractPriceRule[];
}

export type DiscountRoleLimitTargetType = 'role' | 'user';

export interface DiscountRoleLimit {
  id: number;
  targetType: DiscountRoleLimitTargetType;
  targetKey: string;
  maxManualDiscountPercent: number;
  maxTotalDiscountPercent: number;
  canApprove: boolean;
  canUnlockOrderDiscount: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EffectiveDiscountRoleLimit {
  maxManualDiscountPercent: number;
  maxTotalDiscountPercent: number;
  canApprove: boolean;
  canUnlockOrderDiscount: boolean;
  matchedTargetType: DiscountRoleLimitTargetType | 'fallback';
  matchedTargetKey: string;
}

export type DiscountApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';

export interface DiscountApprovalRequest {
  id: number;
  orderId: number;
  orderNumber?: string | null;
  customerId: number | null;
  customerName?: string | null;
  requestedByUserId: number;
  requestedByName?: string | null;
  approverUserId: number | null;
  approverName?: string | null;
  currentDiscountPercent: number;
  autoDiscountPercent: number;
  requestedDiscountPercent: number;
  orderSubtotal: number;
  estimatedDiscountAmount: number;
  reason: string;
  status: DiscountApprovalStatus;
  decisionComment: string | null;
  decidedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}
