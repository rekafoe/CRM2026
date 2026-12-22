export type PricingServiceType = 'print' | 'postprint' | 'other' | 'generic' | string;
export type ServiceConsumptionMode = 'fixed' | 'roll_feed';
export type ServiceMeterBasis = 'knife_path' | 'feed';

export type PriceTypeApplyTarget = 'print_only' | 'full_item';
export type PriceTypeLegalDiscountPolicy = 'allowed' | 'forbidden' | 'best_of';
export type PriceTypeChannel = 'crm' | 'website' | 'mini_app';
export type PriceTypeCustomerType = 'individual' | 'legal';

export interface PriceType {
  id: number;
  key: string;
  name: string;
  multiplier: number;
  productionDays: number;
  description?: string | null;
  sortOrder: number;
  isSystem: boolean;
  isActive: boolean;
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
  createdAt?: string;
  updatedAt?: string;
}

export interface ServiceCategory {
  id: number;
  name: string;
  sortOrder: number;
  createdAt?: string;
}

export interface PricingService {
  id: number;
  name: string;
  type: PricingServiceType;
  unit: string;
  priceUnit?: string;
  rate: number;
  isActive: boolean;
  operationType?: string;
  minQuantity?: number;
  maxQuantity?: number;
  operator_percent?: number;
  categoryId?: number | null;
  categoryName?: string | null;
  /** ID материала для списания при выполнении операции */
  material_id?: number | null;
  /** Расход материала на единицу операции */
  qty_per_item?: number | null;
  consumption_mode?: ServiceConsumptionMode | null;
  meter_basis?: ServiceMeterBasis | null;
}

export interface ServiceVolumeTier {
  id: number;
  serviceId: number;
  variantId?: number; // Для сложных услуг - привязка к варианту
  minQuantity: number;
  rate: number;
  isActive: boolean;
}

export interface ServiceVolumeTierPayload {
  minQuantity: number;
  rate: number;
  isActive?: boolean;
  variantId?: number; // Для сложных услуг - привязка к варианту
}

export interface ServiceVariant {
  id: number;
  serviceId: number;
  variantName: string;
  parameters: Record<string, any>; // JSON с параметрами (type, density и т.д.)
  sortOrder: number;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
  material_id?: number | null;
  qty_per_item?: number | null;
  /** Ширина рулона мм из материала варианта — для подписей в калькуляторе/на сайте */
  roll_width_mm?: number | null;
  /** Родитель в дереве вариантов (дублируется в parameters.parentVariantId для совместимости) */
  parentVariantId?: number | null;
  consumption_mode?: ServiceConsumptionMode | null;
  meter_basis?: ServiceMeterBasis | null;
}

/** PUT варианта: поля опциональны — на бэкенде не переданное не затирает колонку */
export interface ServiceVariantPayload {
  variantName?: string;
  parameters?: Record<string, any>;
  sortOrder?: number;
  isActive?: boolean;
  material_id?: number | null;
  qty_per_item?: number | null;
  parentVariantId?: number | null;
  consumption_mode?: ServiceConsumptionMode | null;
  meter_basis?: ServiceMeterBasis | null;
}

export interface CreatePricingServicePayload {
  name: string;
  type: PricingServiceType;
  unit: string;
  priceUnit?: string;
  rate: number;
  isActive?: boolean;
  operationType?: string;
  minQuantity?: number;
  maxQuantity?: number | null;
  operator_percent?: number;
  categoryId?: number | null;
  material_id?: number | null;
  qty_per_item?: number | null;
  consumption_mode?: ServiceConsumptionMode | null;
  meter_basis?: ServiceMeterBasis | null;
}

export interface UpdatePricingServicePayload extends Partial<CreatePricingServicePayload> {}
// Типы для политики ценообразования

export interface PricingTier {
  id: string
  name: string
  description: string
  deliveryTime: string // 'urgent' | 'online' | 'promo'
  multiplier: number // Коэффициент к базовой цене
  minOrder: number
  maxOrder?: number
  isActive: boolean
}

export interface ProductPricing {
  id: string
  productType: string
  productName: string
  basePrice: number // Базовая цена за единицу
  pricingTiers: PricingTier[]
  materials: {
    materialId: string
    materialName: string
    quantity: number
    unitPrice: number
    totalPrice: number
  }[]
  services: {
    serviceId: string
    serviceName: string
    quantity: number
    unitPrice: number
    totalPrice: number
  }[]
  totalCost: number
  markup: number // Наценка в процентах
  finalPrice: number
}

export interface PricingPolicy {
  id: string
  name: string
  description: string
  isActive: boolean
  tiers: {
    urgent: PricingTier
    online: PricingTier
    promo: PricingTier
  }
  markups: {
    materials: number // Наценка на материалы
    services: number // Наценка на услуги
    labor: number // Наценка на труд
  }
  discounts: {
    volume: {
      minQuantity: number
      discountPercent: number
    }[]
    loyalty: {
      customerType: string
      discountPercent: number
    }[]
  }
}

export interface PriceAnalysis {
  website: string
  analyzedAt: Date
  products: {
    name: string
    type: string
    specifications: string
    prices: {
      urgent: number
      online: number
      promo: number
    }
    materials: {
      name: string
      quantity: number
      unit: string
      price: number
    }[]
    services: {
      name: string
      price: number
    }[]
  }[]
  recommendations: {
    suggestedMarkup: number
    competitivePricing: boolean
    notes: string
  }
}

