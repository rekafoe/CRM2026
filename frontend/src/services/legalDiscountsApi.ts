import { api } from '../api';
import type {
  CustomerLegalDiscountSummary,
  LegalCustomerGroup,
  LegalDiscountGlobalSettings,
  LegalDiscountProfile,
  LegalDiscountProfileStatus,
  LegalDiscountScale,
  LegalDiscountScaleTier,
  MarginGuardMode,
  OrderDiscountBreakdown,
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
