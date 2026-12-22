import { api, apiClient } from '../../api/client';
import {
  PricingService,
  PriceType,
  PriceTypeApplyTarget,
  PriceTypeChannel,
  PriceTypeCustomerType,
  PriceTypeLegalDiscountPolicy,
  ServiceCategory,
  ServiceVolumeTier,
  ServiceVolumeTierPayload,
  CreatePricingServicePayload,
  UpdatePricingServicePayload,
  ServiceVariant,
  ServiceVariantPayload,
} from '../../types/pricing';

export interface CalculatePriceRequest {
  product_id: number;
  quantity: number;
  channel?: 'online' | 'manager' | 'promo' | 'rush';
  params: Record<string, any>;
}

export interface CalculatePriceResponse {
  price_total: number;
  breakdown?: Array<{ code: string; name: string; qty: number; unit?: string; unit_price: number; subtotal: number }>;
  warnings?: string[];
  currency?: string;
  version?: string;
  finalPrice?: number;
  pricePerUnit?: number;
  materialPicked?: any;
  resolverDetails?: any;
  materials?: any[];
  operations?: any[];
}

export interface BindingQuotePayload {
  serviceId: number;
  variantId?: number;
  quantity: number;
  unitsPerItem?: number;
}

export interface BindingQuoteResponse {
  serviceId: number;
  serviceName: string;
  variantId?: number;
  variantName?: string;
  priceUnit: string;
  unitPrice: number;
  units: number;
  total: number;
}

const mapService = (svc: any): PricingService => ({
  id: svc.id,
  name: svc.service_name ?? svc.name ?? '',
  type: svc.service_type ?? svc.type ?? 'generic',
  unit: svc.unit ?? '',
  priceUnit: svc.price_unit ?? svc.priceUnit,
  rate: Number(svc.price_per_unit ?? svc.rate ?? 0),
  isActive: svc.is_active !== undefined ? !!svc.is_active : true,
  operationType: svc.operation_type ?? svc.operationType,
  minQuantity: svc.min_quantity ?? svc.minQuantity ?? undefined,
  maxQuantity: svc.max_quantity ?? svc.maxQuantity ?? undefined,
  operator_percent: svc.operator_percent ?? svc.operatorPercent ?? undefined,
  categoryId: svc.categoryId ?? svc.category_id ?? undefined,
  categoryName: svc.categoryName ?? svc.category_name ?? undefined,
  material_id: svc.material_id != null ? Number(svc.material_id) : undefined,
  qty_per_item: svc.qty_per_item != null ? Number(svc.qty_per_item) : undefined,
  consumption_mode: svc.consumption_mode ?? svc.consumptionMode ?? undefined,
  meter_basis: svc.meter_basis ?? svc.meterBasis ?? undefined,
});

const mapTier = (tier: any): ServiceVolumeTier => ({
  id: tier.id,
  serviceId: tier.service_id ?? tier.serviceId,
  minQuantity: Number(tier.min_quantity ?? tier.minQuantity ?? 0),
  rate: Number(tier.price_per_unit ?? tier.rate ?? 0),
  isActive: tier.is_active !== undefined ? !!tier.is_active : true,
});

export async function getPricingServices(): Promise<PricingService[]> {
  const response = await api.get('/pricing/services');
  const payload: any = (response.data as any)?.data ?? response.data ?? [];
  const list = Array.isArray(payload) ? payload : [];
  return list.map(mapService);
}

export interface PlotterCuttingModeTariffApi {
  mode: 'roll' | 'sheet';
  label: string;
  price_per_meter: number;
  meter_basis: 'knife_path' | 'feed';
  volume_tier_basis?: 'knife_m' | 'feed_m' | 'cut_area_m2' | null;
  min_quantity: number;
  max_quantity?: number | null;
  operator_percent?: number | null;
  material_id?: number | null;
  qty_per_item?: number | null;
  weeding_price_per_item?: number | null;
  mounting_price_per_item?: number | null;
  weeding_tiers?: Array<{ min_quantity: number; price_per_unit: number }>;
  mounting_tiers?: Array<{ min_quantity: number; price_per_unit: number }>;
  proof_tiers?: Array<{ min_quantity: number; price_per_unit: number }>;
  proof_price_per_item?: number | null;
  volume_tiers?: Array<{ min_quantity: number; price_per_unit: number }>;
  cut_level_rules?: Array<{ max_cell_long_side_mm: number; multiplier: number; name?: string }>;
}

export interface PlotterCuttingTariffsBundleApi {
  roll: PlotterCuttingModeTariffApi;
  sheet: PlotterCuttingModeTariffApi;
}

export async function getPlotterCuttingTariffs(): Promise<PlotterCuttingTariffsBundleApi> {
  const response = await api.get('/pricing/plotter-cutting-tariffs');
  const data = (response.data as any)?.data ?? response.data;
  return data as PlotterCuttingTariffsBundleApi;
}

export type PlotterBareQuoteLine = {
  key: 'cut' | 'material' | 'weeding' | 'mounting' | 'proof';
  title: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  total: number;
};

export type PlotterBareQuoteResponse = {
  mode: 'roll' | 'sheet';
  lines: PlotterBareQuoteLine[];
  total: number;
  unitPrice: number;
  warnings: string[];
  knifePathM: number;
  feedM: number;
  sheetsNeeded: number;
  multiplier: number;
  levelName: string | null;
  cellLongSideMm: number;
  material: {
    id: number;
    name: string;
    kind: 'roll';
    sheet_width: number | null;
  } | null;
  cut_level_rules: Array<{ max_cell_long_side_mm: number; multiplier: number; name?: string }>;
  operations: { weeding: boolean; mounting: boolean; proof: boolean };
};

export type PlotterCalculatorMaterial = {
  id: number;
  name: string;
  sheet_width: number | null;
  sheet_price_single: number | null;
};

export type PlotterCalculatorMaterialsResponse = {
  material_ids: number[];
  rolls: PlotterCalculatorMaterial[];
  materials: PlotterCalculatorMaterial[];
};

export async function getPlotterCalculatorMaterials(): Promise<PlotterCalculatorMaterialsResponse> {
  const response = await api.get('/pricing/plotter-cutting/calculator-materials');
  const data = (response.data as any)?.data ?? response.data;
  return data as PlotterCalculatorMaterialsResponse;
}

export async function putPlotterCalculatorMaterials(materialIds: number[]): Promise<PlotterCalculatorMaterialsResponse> {
  const response = await api.put('/pricing/plotter-cutting/calculator-materials', { material_ids: materialIds });
  const data = (response.data as any)?.data ?? response.data;
  return data as PlotterCalculatorMaterialsResponse;
}

export async function quotePlotterCutting(body: {
  width_mm: number;
  height_mm: number;
  quantity: number;
  material_id?: number | null;
  weeding: boolean;
  mounting: boolean;
  proof: boolean;
  level_multiplier?: number | null;
  level_name?: string | null;
}): Promise<PlotterBareQuoteResponse> {
  const response = await api.post('/pricing/plotter-cutting/quote', body);
  const data = (response.data as any)?.data ?? response.data;
  return data as PlotterBareQuoteResponse;
}

export async function putPlotterCuttingTariffs(
  body: Partial<Record<'roll' | 'sheet', Partial<PlotterCuttingModeTariffApi>>>
): Promise<PlotterCuttingTariffsBundleApi> {
  const response = await api.put('/pricing/plotter-cutting-tariffs', body);
  const data = (response.data as any)?.data ?? response.data;
  return data as PlotterCuttingTariffsBundleApi;
}

export async function getBindingServices(): Promise<PricingService[]> {
  const response = await api.get('/pricing/bindings');
  const payload: any = (response.data as any)?.data ?? response.data ?? [];
  const list = Array.isArray(payload) ? payload : [];
  return list.map(mapService);
}

/** Алиасы селекта «Единица» → price_unit (CHECK в БД; m2 → per_m2). */
const PRICE_UNIT_ALIASES: Record<string, string> = {
  per_cut: 'per_cut',
  per_sheet: 'per_sheet',
  per_item: 'per_item',
  fixed: 'fixed',
  per_order: 'per_order',
  per_meter: 'per_meter',
  per_m2: 'per_m2',
  per_hour: 'per_hour',
  m2: 'per_m2',
  'м2': 'per_m2',
  'м²': 'per_m2',
  sqm: 'per_m2',
  hour: 'per_hour',
  sheet: 'per_sheet',
  item: 'per_item',
  click: 'per_item',
};

function resolveServiceUnitFields(unit?: string, priceUnit?: string): { unit?: string; priceUnit?: string } {
  if (unit === undefined && priceUnit === undefined) {
    return {};
  }
  const rawUnit = (unit ?? '').trim();
  const fromPrice = priceUnit ? PRICE_UNIT_ALIASES[priceUnit] || priceUnit : undefined;
  const fromUnit = rawUnit ? PRICE_UNIT_ALIASES[rawUnit] : undefined;
  const resolvedPriceUnit = fromPrice || fromUnit;
  const isSelector = Boolean(fromUnit);
  return {
    unit: isSelector ? 'item' : rawUnit || undefined,
    priceUnit: resolvedPriceUnit,
  };
}

export async function createPricingService(payload: CreatePricingServicePayload): Promise<PricingService> {
  const { unit: resolvedUnit, priceUnit: resolvedPriceUnit } = resolveServiceUnitFields(
    payload.unit,
    payload.priceUnit
  );

  const response = await api.post('/pricing/services', {
    name: payload.name,
    service_type: payload.type,
    unit: resolvedUnit,
    price_unit: resolvedPriceUnit,
    rate: payload.rate,
    is_active: payload.isActive ?? true,
    operation_type: payload.operationType || 'other',
    ...(payload.minQuantity !== undefined ? { min_quantity: payload.minQuantity } : {}),
    ...(payload.maxQuantity !== undefined ? { max_quantity: payload.maxQuantity } : {}),
    ...(payload.operator_percent !== undefined && Number.isFinite(Number(payload.operator_percent)) ? { operator_percent: Number(payload.operator_percent) } : {}),
    ...(payload.categoryId !== undefined && payload.categoryId !== null ? { category_id: payload.categoryId } : {}),
    ...(payload.material_id !== undefined && payload.material_id !== null ? { material_id: payload.material_id } : {}),
    ...(payload.qty_per_item !== undefined && payload.qty_per_item !== null ? { qty_per_item: payload.qty_per_item } : {}),
    ...(payload.consumption_mode !== undefined ? { consumption_mode: payload.consumption_mode } : {}),
    ...(payload.meter_basis !== undefined ? { meter_basis: payload.meter_basis } : {}),
  });
  const data = (response.data as any)?.data ?? response.data;
  return mapService(data);
}

export async function createBindingService(payload: CreatePricingServicePayload): Promise<PricingService> {
  const { unit: resolvedUnit, priceUnit: resolvedPriceUnit } = resolveServiceUnitFields(
    payload.unit,
    payload.priceUnit
  );

  const response = await api.post('/pricing/bindings', {
    name: payload.name,
    unit: resolvedUnit,
    price_unit: resolvedPriceUnit,
    rate: payload.rate,
    is_active: payload.isActive ?? true,
    min_quantity: payload.minQuantity,
    max_quantity: payload.maxQuantity,
    operator_percent: payload.operator_percent,
    category_id: payload.categoryId,
    material_id: payload.material_id,
    qty_per_item: payload.qty_per_item,
    consumption_mode: payload.consumption_mode,
    meter_basis: payload.meter_basis,
  });
  const data = (response.data as any)?.data ?? response.data;
  return mapService(data);
}

export async function updatePricingService(id: number, payload: UpdatePricingServicePayload): Promise<PricingService> {
  const { unit: resolvedUnit, priceUnit: resolvedPriceUnit } = resolveServiceUnitFields(
    payload.unit,
    payload.priceUnit
  );

  const response = await api.put(`/pricing/services/${id}`, {
    name: payload.name,
    service_type: payload.type,
    unit: resolvedUnit,
    price_unit: resolvedPriceUnit,
    rate: payload.rate,
    is_active: payload.isActive,
    ...(payload.operationType !== undefined ? { operation_type: payload.operationType } : {}),
    ...(payload.minQuantity !== undefined ? { min_quantity: payload.minQuantity } : {}),
    ...(payload.maxQuantity !== undefined ? { max_quantity: payload.maxQuantity } : {}),
    ...(payload.operator_percent !== undefined ? { operator_percent: Number(payload.operator_percent) } : {}),
    ...(payload.categoryId !== undefined ? { category_id: payload.categoryId } : {}),
    ...(payload.material_id !== undefined ? { material_id: payload.material_id } : {}),
    ...(payload.qty_per_item !== undefined ? { qty_per_item: payload.qty_per_item } : {}),
    ...(payload.consumption_mode !== undefined ? { consumption_mode: payload.consumption_mode } : {}),
    ...(payload.meter_basis !== undefined ? { meter_basis: payload.meter_basis } : {}),
  });
  const data = (response.data as any)?.data ?? response.data;
  return mapService(data);
}

export async function updateBindingService(id: number, payload: UpdatePricingServicePayload): Promise<PricingService> {
  const { unit: resolvedUnit, priceUnit: resolvedPriceUnit } = resolveServiceUnitFields(
    payload.unit,
    payload.priceUnit
  );

  const response = await api.put(`/pricing/bindings/${id}`, {
    name: payload.name,
    unit: resolvedUnit,
    price_unit: resolvedPriceUnit,
    rate: payload.rate,
    is_active: payload.isActive,
    min_quantity: payload.minQuantity,
    max_quantity: payload.maxQuantity,
    operator_percent: payload.operator_percent !== undefined ? Number(payload.operator_percent) : undefined,
    category_id: payload.categoryId,
    material_id: payload.material_id,
    qty_per_item: payload.qty_per_item,
    consumption_mode: payload.consumption_mode,
    meter_basis: payload.meter_basis,
  });
  const data = (response.data as any)?.data ?? response.data;
  return mapService(data);
}

export async function deletePricingService(id: number): Promise<void> {
  await api.delete(`/pricing/services/${id}`);
  invalidatePricingServicesBundleCache(id);
}

export async function deleteBindingService(id: number): Promise<void> {
  await api.delete(`/pricing/bindings/${id}`);
  invalidatePricingServicesBundleCache(id);
}

export async function quoteBindingService(payload: BindingQuotePayload): Promise<BindingQuoteResponse> {
  const response = await api.post('/pricing/bindings/quote', {
    service_id: payload.serviceId,
    variant_id: payload.variantId,
    quantity: payload.quantity,
    units_per_item: payload.unitsPerItem,
  });
  return (response.data as any)?.data ?? response.data;
}

// --- Типы цен (price types) ---
export interface PriceTypeQueryFilter {
  channel?: PriceTypeChannel;
  customerType?: PriceTypeCustomerType;
  includeLegalOnly?: boolean;
}

export interface PriceTypeMutationPayload {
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

const PRICE_TYPES_CACHE_TTL_MS = 60_000;
const priceTypesCache = new Map<string, { data: PriceType[]; ts: number }>();
const priceTypesInFlight = new Map<string, Promise<PriceType[]>>();
const priceTypeCacheListeners = new Set<() => void>();

export function onPriceTypesMutated(listener: () => void): () => void {
  priceTypeCacheListeners.add(listener);
  return () => {
    priceTypeCacheListeners.delete(listener);
  };
}

export function invalidatePriceTypesCache(): void {
  priceTypesCache.clear();
  priceTypesInFlight.clear();
}

function notifyPriceTypesMutated() {
  invalidatePriceTypesCache();
  priceTypeCacheListeners.forEach((fn) => fn());
}

export async function getPriceTypes(
  activeOnly = false,
  filters?: PriceTypeQueryFilter
): Promise<PriceType[]> {
  const params: Record<string, string> = {};
  if (activeOnly) params.active = '1';
  if (filters?.channel) params.channel = filters.channel;
  if (filters?.customerType) params.customerType = filters.customerType;
  if (filters?.includeLegalOnly) params.includeLegalOnly = '1';
  const key = [
    activeOnly ? 'active' : 'all',
    filters?.channel ?? '',
    filters?.customerType ?? '',
    filters?.includeLegalOnly ? '1' : '0',
  ].join('|');
  const now = Date.now();
  const cached = priceTypesCache.get(key);
  if (cached && now - cached.ts < PRICE_TYPES_CACHE_TTL_MS) {
    return cached.data;
  }
  const existing = priceTypesInFlight.get(key);
  if (existing) return existing;

  const req = api
    .get('/pricing/price-types', { params })
    .then((response) => {
      const payload: any = (response.data as any)?.data ?? response.data ?? [];
      const list = Array.isArray(payload) ? payload : [];
      priceTypesCache.set(key, { data: list, ts: Date.now() });
      return list;
    })
    .finally(() => {
      if (priceTypesInFlight.get(key) === req) {
        priceTypesInFlight.delete(key);
      }
    });
  priceTypesInFlight.set(key, req);
  return req;
}

export async function createPriceType(
  payload: { key: string; name: string; multiplier: number } & PriceTypeMutationPayload
): Promise<PriceType> {
  const response = await api.post('/pricing/price-types', {
    key: payload.key.trim(),
    name: payload.name.trim(),
    multiplier: Number(payload.multiplier ?? 1),
    production_days: payload.productionDays ?? 3,
    description: payload.description ?? null,
    sort_order: payload.sortOrder ?? 0,
    show_in_crm: payload.showInCrm,
    show_on_website: payload.showOnWebsite,
    show_in_miniapp: payload.showInMiniapp,
    legal_only: payload.legalOnly,
    apply_target: payload.applyTarget,
    legal_discount_policy: payload.legalDiscountPolicy,
    is_urgent: payload.isUrgent,
    sla_crm_hours: payload.slaCrmHours,
    sla_website_hours: payload.slaWebsiteHours,
    sla_label_crm: payload.slaLabelCrm,
    sla_label_website: payload.slaLabelWebsite,
    color: payload.color,
  });
  notifyPriceTypesMutated();
  return (response.data as any)?.data ?? response.data;
}

export async function updatePriceType(id: number, data: PriceTypeMutationPayload): Promise<PriceType> {
  const response = await api.put(`/pricing/price-types/${id}`, {
    name: data.name?.trim(),
    multiplier: data.multiplier,
    production_days: data.productionDays,
    productionDays: data.productionDays,
    description: data.description,
    sort_order: data.sortOrder,
    sortOrder: data.sortOrder,
    is_active: data.isActive,
    isActive: data.isActive,
    show_in_crm: data.showInCrm,
    show_on_website: data.showOnWebsite,
    show_in_miniapp: data.showInMiniapp,
    legal_only: data.legalOnly,
    apply_target: data.applyTarget,
    legal_discount_policy: data.legalDiscountPolicy,
    is_urgent: data.isUrgent,
    sla_crm_hours: data.slaCrmHours,
    sla_website_hours: data.slaWebsiteHours,
    sla_label_crm: data.slaLabelCrm,
    sla_label_website: data.slaLabelWebsite,
    color: data.color,
  });
  notifyPriceTypesMutated();
  return (response.data as any)?.data ?? response.data;
}

export async function deletePriceType(id: number): Promise<void> {
  await api.delete(`/pricing/price-types/${id}`);
  notifyPriceTypesMutated();
}

// --- Категории послепечатных услуг ---
export async function getRecentPostprintServiceIds(orderId?: number | null): Promise<number[]> {
  const response = await api.get('/pricing/postprint/recent', {
    params: orderId != null && orderId > 0 ? { orderId } : undefined,
  });
  const payload: any = (response.data as any)?.data ?? response.data ?? {};
  const ids = Array.isArray(payload?.serviceIds) ? payload.serviceIds : Array.isArray(payload) ? payload : [];
  return ids
    .map((id: unknown) => Number(id))
    .filter((id: number) => Number.isInteger(id) && id > 0);
}

export async function getServiceCategories(): Promise<ServiceCategory[]> {
  const response = await api.get('/pricing/service-categories');
  const payload: any = (response.data as any)?.data ?? response.data ?? [];
  return Array.isArray(payload) ? payload : [];
}

export async function createServiceCategory(name: string, sortOrder: number = 0): Promise<ServiceCategory> {
  const response = await api.post('/pricing/service-categories', { name: name.trim(), sort_order: sortOrder });
  return (response.data as any)?.data ?? response.data;
}

export async function updateServiceCategory(id: number, data: { name?: string; sortOrder?: number }): Promise<ServiceCategory> {
  const response = await api.put(`/pricing/service-categories/${id}`, {
    name: data.name?.trim(),
    sort_order: data.sortOrder,
  });
  return (response.data as any)?.data ?? response.data;
}

export async function deleteServiceCategory(id: number): Promise<void> {
  await api.delete(`/pricing/service-categories/${id}`);
}

export async function getServiceVolumeTiers(serviceId: number): Promise<ServiceVolumeTier[]> {
  const response = await api.get(`/pricing/services/${serviceId}/tiers`);
  const payload: any = (response.data as any)?.data ?? response.data ?? [];
  const list = Array.isArray(payload) ? payload : [];
  return list.map(mapTier);
}

export async function createServiceVolumeTier(serviceId: number, payload: ServiceVolumeTierPayload): Promise<ServiceVolumeTier> {
  const requestBody: any = {
    min_quantity: payload.minQuantity,
    price_per_unit: payload.rate,
    is_active: payload.isActive ?? true,
  };
  // Если есть variantId, используем специальный роут для варианта
  if (payload.variantId !== undefined) {
    //  Нормализуем variantId
    const normalizedVariantId = typeof payload.variantId === 'string' 
      ? parseInt(String(payload.variantId).split(':')[0], 10) 
      : Number(payload.variantId);
    
    if (isNaN(normalizedVariantId)) {
      throw new Error(`Invalid variantId: ${payload.variantId}`);
    }
    
    const response = await api.post(`/pricing/services/${serviceId}/variants/${normalizedVariantId}/tiers`, requestBody);
    invalidatePricingServicesBundleCache(serviceId);
    const data = (response.data as any)?.data ?? response.data;
    return mapTier(data);
  }
  const response = await api.post(`/pricing/services/${serviceId}/tiers`, requestBody);
  invalidatePricingServicesBundleCache(serviceId);
  const data = (response.data as any)?.data ?? response.data;
  return mapTier(data);
}

export async function updateServiceVolumeTier(serviceId: number, tierId: number, payload: ServiceVolumeTierPayload): Promise<ServiceVolumeTier> {
  const response = await api.put(`/pricing/services/${serviceId}/tiers/${tierId}`, {
    min_quantity: payload.minQuantity,
    price_per_unit: payload.rate,
    is_active: payload.isActive,
  });
  invalidatePricingServicesBundleCache(serviceId);
  const data = (response.data as any)?.data ?? response.data;
  return mapTier(data);
}

export async function deleteServiceVolumeTier(serviceId: number, tierId: number): Promise<void> {
  await api.delete(`/pricing/services/${serviceId}/tiers/${tierId}`);
  invalidatePricingServicesBundleCache(serviceId);
}

export async function calculatePrice(payload: CalculatePriceRequest): Promise<CalculatePriceResponse> {
  try {
    const params = { ...(payload.params || {}) } as Record<string, unknown>;
    // Текущий production-расчёт читает множитель из configuration.priceType, не с корня тела.
    if (payload.channel && params.priceType == null && params.price_type == null) {
      params.priceType = payload.channel;
    }
    const adapted: any = {
      productId: payload.product_id,
      configuration: params,
      quantity: payload.quantity,
    };
    const response = await api.post('/pricing/calculate', adapted);
    return (response.data as any)?.data || response.data;
  } catch (error) {
    throw error;
  }
}

// Service Variants API
const mapVariant = (data: any): ServiceVariant => {
  //  Нормализуем id - извлекаем только числовую часть (на случай, если пришла строка типа "154:1")
  const rawId = data.id ?? data.variant_id;
  const normalizedId = typeof rawId === 'string' 
    ? parseInt(rawId.split(':')[0], 10) 
    : Number(rawId);
  
  const parametersRaw =
    typeof data.parameters === 'string' ? JSON.parse(data.parameters) : (data.parameters || {});
  const fromColumn = data.parent_variant_id ?? data.parentVariantId;
  const fromParams = parametersRaw?.parentVariantId;
  const parentRaw =
    fromColumn !== undefined && fromColumn !== null && fromColumn !== ''
      ? fromColumn
      : fromParams !== undefined && fromParams !== null && fromParams !== ''
        ? fromParams
        : undefined;
  const parentN =
    parentRaw !== undefined && parentRaw !== null && parentRaw !== ''
      ? Number(parentRaw)
      : undefined;
  const parentFinal =
    parentN !== undefined && Number.isFinite(parentN) && parentN > 0 ? parentN : undefined;
  const parameters = { ...parametersRaw };
  if (parentFinal !== undefined) {
    parameters.parentVariantId = parentFinal;
  } else {
    delete parameters.parentVariantId;
  }

  return {
    id: isNaN(normalizedId) ? 0 : normalizedId,
    serviceId: data.serviceId ?? data.service_id,
    variantName: data.variantName ?? data.variant_name ?? '',
    parameters,
    sortOrder: data.sortOrder ?? data.sort_order ?? 0,
    isActive: data.isActive ?? data.is_active ?? true,
    createdAt: data.createdAt ?? data.created_at,
    updatedAt: data.updatedAt ?? data.updated_at,
    material_id: data.material_id != null ? Number(data.material_id) : undefined,
    qty_per_item: data.qty_per_item != null ? Number(data.qty_per_item) : undefined,
    roll_width_mm:
      data.roll_width_mm != null && Number.isFinite(Number(data.roll_width_mm))
        ? Number(data.roll_width_mm)
        : undefined,
    consumption_mode: data.consumption_mode ?? data.consumptionMode ?? undefined,
    meter_basis: data.meter_basis ?? data.meterBasis ?? undefined,
    ...(parentFinal !== undefined ? { parentVariantId: parentFinal } : {}),
  };
};

export async function getServiceVariants(serviceId: number): Promise<ServiceVariant[]> {
  const response = await api.get(`/pricing/services/${serviceId}/variants`);
  const payload: any = (response.data as any)?.data ?? response.data ?? [];
  const list = Array.isArray(payload) ? payload : [];
  return list.map(mapVariant);
}

export async function createServiceVariant(serviceId: number, payload: ServiceVariantPayload): Promise<ServiceVariant> {
  const response = await api.post(`/pricing/services/${serviceId}/variants`, {
    variant_name: payload.variantName,
    parameters: payload.parameters ?? {},
    sort_order: payload.sortOrder ?? 0,
    is_active: payload.isActive ?? true,
    ...(payload.material_id !== undefined && payload.material_id !== null ? { material_id: payload.material_id } : {}),
    ...(payload.qty_per_item !== undefined && payload.qty_per_item !== null ? { qty_per_item: payload.qty_per_item } : {}),
    ...(payload.consumption_mode !== undefined ? { consumption_mode: payload.consumption_mode } : {}),
    ...(payload.meter_basis !== undefined ? { meter_basis: payload.meter_basis } : {}),
    ...(payload.parentVariantId !== undefined ? { parent_variant_id: payload.parentVariantId } : {}),
  });
  invalidatePricingServicesBundleCache(serviceId);
  const data = (response.data as any)?.data ?? response.data;
  return mapVariant(data);
}

export async function updateServiceVariant(serviceId: number, variantId: number | string, payload: ServiceVariantPayload): Promise<ServiceVariant> {
  //  Нормализуем variantId - извлекаем только числовую часть (на случай, если пришла строка типа "154:1")
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(String(variantId).split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    throw new Error(`Invalid variantId: ${variantId}`);
  }
  
  const body: Record<string, unknown> = {};
  if (payload.variantName !== undefined) body.variant_name = payload.variantName;
  if (payload.parameters !== undefined) body.parameters = payload.parameters;
  if (payload.sortOrder !== undefined) body.sort_order = payload.sortOrder;
  if (payload.isActive !== undefined) body.is_active = payload.isActive;
  if (payload.material_id !== undefined) body.material_id = payload.material_id;
  if (payload.qty_per_item !== undefined) body.qty_per_item = payload.qty_per_item;
  if (payload.consumption_mode !== undefined) body.consumption_mode = payload.consumption_mode;
  if (payload.meter_basis !== undefined) body.meter_basis = payload.meter_basis;
  if (payload.parentVariantId !== undefined) body.parent_variant_id = payload.parentVariantId;

  const response = await api.put(`/pricing/services/${serviceId}/variants/${normalizedVariantId}`, body);
  invalidatePricingServicesBundleCache(serviceId);
  const data = (response.data as any)?.data ?? response.data;
  return mapVariant(data);
}

export async function deleteServiceVariant(serviceId: number, variantId: number | string): Promise<void> {
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(String(variantId).split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    throw new Error(`Invalid variantId: ${variantId}`);
  }
  
  await api.delete(`/pricing/services/${serviceId}/variants/${normalizedVariantId}`);
  invalidatePricingServicesBundleCache(serviceId);
}

export async function getServiceVariantTiers(serviceId: number, variantId: number | string): Promise<ServiceVolumeTier[]> {
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(String(variantId).split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    throw new Error(`Invalid variantId: ${variantId}`);
  }
  
  const response = await api.get(`/pricing/services/${serviceId}/variants/${normalizedVariantId}/tiers`);
  const payload: any = (response.data as any)?.data ?? response.data ?? [];
  const list = Array.isArray(payload) ? payload : [];
  return list.map(mapTier);
}

/**
 * Batch запрос: получить все tiers для всех вариантов услуги одним запросом
 * Оптимизация: вместо N запросов делаем один
 */
export async function getAllVariantTiers(serviceId: number): Promise<Record<number, ServiceVolumeTier[]>> {
  // Увеличиваем таймаут для batch запроса до 30 секунд
  const response = await api.get(`/pricing/services/${serviceId}/variants/tiers`, {
    timeout: 30000,
  });
  const data = response.data || {};
  
  // Преобразуем объект с ключами-строками в объект с числовыми ключами
  const result: Record<number, ServiceVolumeTier[]> = {};
  for (const [variantIdStr, tiers] of Object.entries(data)) {
    const variantId = Number(variantIdStr);
    if (!isNaN(variantId)) {
      const tiersList = Array.isArray(tiers) ? tiers : [];
      result[variantId] = tiersList.map(mapTier);
    }
  }
  
  return result;
}

export type PricingServicesBundleEntry = {
  variants: ServiceVariant[];
  baseTiers: ServiceVolumeTier[];
  variantTiers: Record<number, ServiceVolumeTier[]>;
};

const PRICING_BUNDLE_CACHE_TTL_MS = 60_000;
const PRICING_BUNDLE_CHUNK_SIZE = 200;
const pricingBundleCache = new Map<number, { entry: PricingServicesBundleEntry; ts: number }>();
const pricingBundleInFlight = new Map<number, Promise<PricingServicesBundleEntry>>();

function emptyPricingBundleEntry(): PricingServicesBundleEntry {
  return { variants: [], baseTiers: [], variantTiers: {} };
}

export function invalidatePricingServicesBundleCache(serviceId?: number): void {
  if (serviceId != null && Number.isFinite(Number(serviceId))) {
    const sid = Number(serviceId);
    pricingBundleCache.delete(sid);
    pricingBundleInFlight.delete(sid);
    return;
  }
  pricingBundleCache.clear();
  pricingBundleInFlight.clear();
}

/** Один HTTP-запрос: варианты, базовые tiers и tiers вариантов для списка услуг (с TTL-кэшем и дедупликацией) */
export async function getPricingServicesBundle(
  serviceIds: number[],
  force = false
): Promise<Record<number, PricingServicesBundleEntry>> {
  const uniq = [...new Set(serviceIds.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  if (uniq.length === 0) return {};

  const now = Date.now();
  const out: Record<number, PricingServicesBundleEntry> = {};
  const waitPromises: Array<[number, Promise<PricingServicesBundleEntry>]> = [];
  const missingIds: number[] = [];

  for (const sid of uniq) {
    if (!force) {
      const cached = pricingBundleCache.get(sid);
      if (cached && now - cached.ts < PRICING_BUNDLE_CACHE_TTL_MS) {
        out[sid] = cached.entry;
        continue;
      }
      const inFlight = pricingBundleInFlight.get(sid);
      if (inFlight) {
        waitPromises.push([sid, inFlight]);
        continue;
      }
    }
    missingIds.push(sid);
  }

  if (missingIds.length > 0) {
    for (let i = 0; i < missingIds.length; i += PRICING_BUNDLE_CHUNK_SIZE) {
      const chunk = missingIds.slice(i, i + PRICING_BUNDLE_CHUNK_SIZE);
      const chunkPromise = apiClient
        .post('/pricing/services/pricing-bundle', { serviceIds: chunk }, { timeout: 60000 })
        .then((response) => {
          const payload: Record<string, unknown> =
            ((response.data as { data?: Record<string, unknown> })?.data as Record<string, unknown>) ??
            ((response.data as Record<string, unknown> | undefined) ?? {});
          const fetchedAt = Date.now();
          const parsedChunk: Record<number, PricingServicesBundleEntry> = {};
          for (const sid of chunk) {
            const raw = payload[String(sid)];
            if (raw && typeof raw === 'object') {
              const entry = raw as {
                variants?: unknown[];
                baseTiers?: unknown[];
                variantTiers?: Record<string, unknown[]>;
              };
              const variantsList = Array.isArray(entry.variants) ? entry.variants : [];
              const baseList = Array.isArray(entry.baseTiers) ? entry.baseTiers : [];
              const vtRaw = entry.variantTiers && typeof entry.variantTiers === 'object' ? entry.variantTiers : {};
              const variantTiers: Record<number, ServiceVolumeTier[]> = {};
              for (const [vidStr, tiers] of Object.entries(vtRaw)) {
                const vid = Number(vidStr);
                if (!Number.isFinite(vid)) continue;
                variantTiers[vid] = Array.isArray(tiers) ? tiers.map(mapTier) : [];
              }
              parsedChunk[sid] = {
                variants: variantsList.map(mapVariant),
                baseTiers: baseList.map(mapTier),
                variantTiers,
              };
            } else {
              parsedChunk[sid] = emptyPricingBundleEntry();
            }
            pricingBundleCache.set(sid, { entry: parsedChunk[sid], ts: fetchedAt });
          }
          return parsedChunk;
        });

      for (const sid of chunk) {
        const sidPromise = chunkPromise
          .then((parsedChunk) => parsedChunk[sid] ?? emptyPricingBundleEntry())
          .finally(() => {
            if (pricingBundleInFlight.get(sid) === sidPromise) {
              pricingBundleInFlight.delete(sid);
            }
          });
        pricingBundleInFlight.set(sid, sidPromise);
        waitPromises.push([sid, sidPromise]);
      }
    }
  }

  if (waitPromises.length > 0) {
    const resolved = await Promise.all(
      waitPromises.map(async ([sid, promise]) => [sid, await promise] as const)
    );
    for (const [sid, entry] of resolved) {
      out[sid] = entry;
    }
  }

  return out;
}

export async function createServiceVariantTier(serviceId: number, variantId: number | string, payload: ServiceVolumeTierPayload): Promise<ServiceVolumeTier> {
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(String(variantId).split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    throw new Error(`Invalid variantId: ${variantId}`);
  }
  
  const response = await api.post(`/pricing/services/${serviceId}/variants/${normalizedVariantId}/tiers`, {
    min_quantity: payload.minQuantity,
    price_per_unit: payload.rate,
    is_active: payload.isActive ?? true,
  });
  invalidatePricingServicesBundleCache(serviceId);
  const data = (response.data as any)?.data ?? response.data;
  return mapTier(data);
}

export async function updateServiceVariantTier(serviceId: number, variantId: number | string, tierId: number, payload: ServiceVolumeTierPayload): Promise<ServiceVolumeTier> {
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(String(variantId).split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    throw new Error(`Invalid variantId: ${variantId}`);
  }
  
  // Используем общий роут для обновления tier, но передаем variantId в payload
  const response = await api.put(`/pricing/services/${serviceId}/tiers/${tierId}`, {
    min_quantity: payload.minQuantity,
    price_per_unit: payload.rate,
    is_active: payload.isActive,
    variant_id: normalizedVariantId,
  });
  invalidatePricingServicesBundleCache(serviceId);
  const data = (response.data as any)?.data ?? response.data;
  return mapTier(data);
}

export async function deleteServiceVariantTier(serviceId: number, tierId: number): Promise<void> {
  await api.delete(`/pricing/services/${serviceId}/tiers/${tierId}`);
  invalidatePricingServicesBundleCache(serviceId);
}

// ========== Новые функции для оптимизированной структуры диапазонов ==========

/**
 * Добавить границу диапазона для сервиса (общую для всех вариантов)
 */
export async function addRangeBoundary(serviceId: number, minQuantity: number): Promise<{ id: number; serviceId: number; minQuantity: number }> {
  const response = await api.post(`/pricing/services/${serviceId}/ranges`, { minQuantity });
  invalidatePricingServicesBundleCache(serviceId);
  return response.data as { id: number; serviceId: number; minQuantity: number };
}

/**
 * Удалить границу диапазона (и все связанные цены вариантов)
 */
export async function removeRangeBoundary(serviceId: number, minQuantity: number): Promise<void> {
  await api.delete(`/pricing/services/${serviceId}/ranges/${minQuantity}`);
  invalidatePricingServicesBundleCache(serviceId);
}

/**
 * Обновить границу диапазона (изменить min_quantity)
 */
export async function updateRangeBoundary(serviceId: number, oldMinQuantity: number, newMinQuantity: number): Promise<void> {
  await api.put(`/pricing/services/${serviceId}/ranges/${oldMinQuantity}`, { newMinQuantity });
  invalidatePricingServicesBundleCache(serviceId);
}

/**
 * Обновить цену варианта для конкретного диапазона
 */
export async function updateVariantPrice(serviceId: number, variantId: number | string, minQuantity: number, price: number): Promise<void> {
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(String(variantId).split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    throw new Error(`Invalid variantId: ${variantId}`);
  }
  
  await api.put(`/pricing/services/${serviceId}/variants/${normalizedVariantId}/prices/${minQuantity}`, { price });
  invalidatePricingServicesBundleCache(serviceId);
}

export default {
  calculatePrice,
  getPricingServices,
  getBindingServices,
  createPricingService,
  createBindingService,
  updatePricingService,
  updateBindingService,
  deletePricingService,
  deleteBindingService,
  quoteBindingService,
  getServiceVolumeTiers,
  createServiceVolumeTier,
  updateServiceVolumeTier,
  deleteServiceVolumeTier,
  getServiceVariants,
  createServiceVariant,
  updateServiceVariant,
  deleteServiceVariant,
  getServiceVariantTiers,
  getAllVariantTiers,
  getPricingServicesBundle,
  createServiceVariantTier,
  // Новые функции для оптимизированной структуры
  addRangeBoundary,
  removeRangeBoundary,
  updateRangeBoundary,
  updateVariantPrice,
};


