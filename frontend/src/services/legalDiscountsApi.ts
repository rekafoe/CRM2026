import { api } from '../api';
import type {
  ContractRuleKind,
  ContractRuleScopeType,
  CustomerLegalDiscountSummary,
  DiscountApprovalRequest,
  DiscountApprovalStatus,
  DiscountRoleLimit,
  DiscountRoleLimitTargetType,
  EffectiveDiscountRoleLimit,
  LegalContractPriceRule,
  LegalCustomerGroup,
  LegalDiscountAuditEntry,
  LegalDiscountGlobalSettings,
  LegalDiscountProfile,
  LegalDiscountProfileStatus,
  LegalDiscountScale,
  LegalDiscountScaleTier,
  LegalPromoConditions,
  LegalPromoRule,
  MarginGuardMode,
  OrderDiscountBreakdown,
  PromoRuleType,
  PromoStackingMode,
  RecalculateOrderDiscountResponse,
  ScaleType,
  StackingMode,
  TurnoverBasis,
  TurnoverPeriodKind,
} from '../types/legalDiscounts';

export const getLegalDiscountSettings = () =>
  api.get<LegalDiscountGlobalSettings>('/legal-discounts/settings');

export const updateLegalDiscountSettings = (patch: Partial<LegalDiscountGlobalSettings>) =>
  api.put<LegalDiscountGlobalSettings>('/legal-discounts/settings', patch);

export const getLegalCustomerGroups = () =>
  api.get<LegalCustomerGroup[]>('/legal-discounts/groups');

export const createLegalCustomerGroup = (data: {
  name: string;
  notes?: string | null;
  aggregateTurnover?: boolean;
}) => api.post<LegalCustomerGroup>('/legal-discounts/groups', data);

export const updateLegalCustomerGroup = (
  id: number,
  data: { name?: string; notes?: string | null; aggregateTurnover?: boolean },
) => api.put<LegalCustomerGroup>(`/legal-discounts/groups/${id}`, data);

export const deleteLegalCustomerGroup = (id: number) =>
  api.delete(`/legal-discounts/groups/${id}`);

export const getLegalDiscountScales = (params?: { scaleType?: ScaleType; activeOnly?: boolean }) =>
  api.get<LegalDiscountScale[]>('/legal-discounts/scales', { params });

export interface LegalDiscountScalePayload {
  name: string;
  scaleType: ScaleType;
  periodKind?: TurnoverPeriodKind;
  holdPreviousPeriod?: boolean;
  turnoverBasis?: TurnoverBasis;
  isDefault?: boolean;
  isActive?: boolean;
  validFrom?: string | null;
  validTo?: string | null;
  notes?: string | null;
  tiers?: Array<Pick<LegalDiscountScaleTier, 'minThreshold' | 'maxThreshold' | 'discountPercent' | 'label' | 'sortOrder'>>;
}

export const createLegalDiscountScale = (data: LegalDiscountScalePayload) =>
  api.post<LegalDiscountScale>('/legal-discounts/scales', data);

export const updateLegalDiscountScale = (id: number, data: Partial<LegalDiscountScalePayload>) =>
  api.put<LegalDiscountScale>(`/legal-discounts/scales/${id}`, data);

export const deleteLegalDiscountScale = (id: number) =>
  api.delete(`/legal-discounts/scales/${id}`);

export const getLegalDiscountProfiles = (params?: {
  customerId?: number;
  legalGroupId?: number;
  status?: LegalDiscountProfileStatus;
}) => api.get<LegalDiscountProfile[]>('/legal-discounts/profiles', { params });

export interface LegalDiscountProfilePayload {
  customerId?: number | null;
  legalGroupId?: number | null;
  contractNumber?: string | null;
  contractDate?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  status?: LegalDiscountProfileStatus;
  baseDiscountPercent?: number;
  priceTypeKey?: string | null;
  turnoverScaleId?: number | null;
  orderAmountScaleId?: number | null;
  stackingMode?: StackingMode;
  maxTotalDiscountPercent?: number | null;
  excludeUrgent?: boolean;
  excludeDesign?: boolean;
  allowBonuses?: boolean;
  marginMode?: MarginGuardMode | null;
  minMarkupPercent?: number | null;
  notes?: string | null;
}

export const createLegalDiscountProfile = (data: LegalDiscountProfilePayload) =>
  api.post<LegalDiscountProfile>('/legal-discounts/profiles', data);

export const updateLegalDiscountProfile = (
  id: number,
  data: Partial<LegalDiscountProfilePayload>,
) => api.put<LegalDiscountProfile>(`/legal-discounts/profiles/${id}`, data);

export const deleteLegalDiscountProfile = (id: number) =>
  api.delete(`/legal-discounts/profiles/${id}`);

export const getCustomerLegalDiscountSummary = (customerId: number) =>
  api.get<CustomerLegalDiscountSummary>(`/customers/${customerId}/legal-discount-summary`);

export const previewOrderLegalDiscount = (orderId: number) =>
  api.get<OrderDiscountBreakdown>(`/legal-discounts/orders/${orderId}/preview`);

export const recalculateOrderLegalDiscount = (orderId: number, force = false) =>
  api.post<RecalculateOrderDiscountResponse>(`/orders/${orderId}/recalculate-discount`, { force });

export const setOrderDiscountLock = (
  orderId: number,
  payload: { locked: boolean; reason?: string },
) => api.post<{ orderId: number; locked: boolean }>(`/orders/${orderId}/discount-lock`, payload);

// ===== Contract Price Rules (Phase 2) =====
export interface LegalContractRulePayload {
  scopeType: ContractRuleScopeType;
  scopeId: number;
  subtypeKey?: string | null;
  ruleKind: ContractRuleKind;
  value?: number | null;
  priceTypeKey?: string | null;
  minQuantity?: number | null;
  maxQuantity?: number | null;
  stackable?: boolean;
  priority?: number;
  isActive?: boolean;
  notes?: string | null;
}

export const getContractPriceRules = (profileId: number) =>
  api.get<LegalContractPriceRule[]>(`/legal-discounts/profiles/${profileId}/rules`);

export const createContractPriceRule = (profileId: number, data: LegalContractRulePayload) =>
  api.post<LegalContractPriceRule>(`/legal-discounts/profiles/${profileId}/rules`, data);

export const updateContractPriceRule = (id: number, data: Partial<LegalContractRulePayload>) =>
  api.put<LegalContractPriceRule>(`/legal-discounts/rules/${id}`, data);

export const deleteContractPriceRule = (id: number) =>
  api.delete(`/legal-discounts/rules/${id}`);

// ===== Promo Rules (Phase 2) =====
export interface LegalPromoRulePayload {
  name: string;
  code?: string | null;
  ruleType: PromoRuleType;
  discountPercent: number;
  priority?: number;
  stackingMode?: PromoStackingMode;
  conditions?: LegalPromoConditions;
  validFrom?: string | null;
  validTo?: string | null;
  maxUses?: number | null;
  isActive?: boolean;
  notes?: string | null;
}

export const getLegalPromoRules = (params?: { activeOnly?: boolean; ruleType?: PromoRuleType }) =>
  api.get<LegalPromoRule[]>('/legal-discounts/promo-rules', { params });

export const createLegalPromoRule = (data: LegalPromoRulePayload) =>
  api.post<LegalPromoRule>('/legal-discounts/promo-rules', data);

export const updateLegalPromoRule = (id: number, data: Partial<LegalPromoRulePayload>) =>
  api.put<LegalPromoRule>(`/legal-discounts/promo-rules/${id}`, data);

export const deleteLegalPromoRule = (id: number) =>
  api.delete(`/legal-discounts/promo-rules/${id}`);

// ===== Audit Log (Phase 2) =====
export const getLegalDiscountAuditLog = (params?: {
  entityType?: string;
  entityId?: number;
  limit?: number;
}) => api.get<LegalDiscountAuditEntry[]>('/legal-discounts/audit', { params });

// ===== Role Limits (Phase 3) =====
export const getDiscountRoleLimits = () =>
  api.get<DiscountRoleLimit[]>('/legal-discounts/role-limits');

export const getMyDiscountRoleLimit = () =>
  api.get<EffectiveDiscountRoleLimit>('/legal-discounts/role-limits/me');

export const upsertDiscountRoleLimit = (data: {
  targetType: DiscountRoleLimitTargetType;
  targetKey: string;
  maxManualDiscountPercent: number;
  maxTotalDiscountPercent?: number;
  canApprove?: boolean;
  canUnlockOrderDiscount?: boolean;
  notes?: string | null;
}) => api.put<DiscountRoleLimit>('/legal-discounts/role-limits', data);

export const deleteDiscountRoleLimit = (id: number) =>
  api.delete(`/legal-discounts/role-limits/${id}`);

// ===== Approval Requests (Phase 3) =====
export const getDiscountApprovalRequests = (params?: {
  status?: DiscountApprovalStatus;
  orderId?: number;
  mine?: boolean;
  limit?: number;
}) =>
  api.get<DiscountApprovalRequest[]>('/legal-discounts/approvals', {
    params: {
      ...(params?.status ? { status: params.status } : {}),
      ...(params?.orderId != null ? { orderId: params.orderId } : {}),
      ...(params?.mine ? { mine: 1 } : {}),
      ...(params?.limit != null ? { limit: params.limit } : {}),
    },
  });

export const createDiscountApprovalRequest = (
  orderId: number,
  data: { requestedDiscountPercent: number; reason: string },
) => api.post<DiscountApprovalRequest>(`/legal-discounts/orders/${orderId}/approval-requests`, data);

export const decideDiscountApprovalRequest = (
  id: number,
  data: { decision: 'approved' | 'rejected'; comment?: string },
) => api.post<DiscountApprovalRequest>(`/legal-discounts/approvals/${id}/decide`, data);

export const cancelDiscountApprovalRequest = (id: number) =>
  api.post<DiscountApprovalRequest>(`/legal-discounts/approvals/${id}/cancel`);
