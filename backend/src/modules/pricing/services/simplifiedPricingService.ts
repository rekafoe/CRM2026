/**
 *  Упрощённый калькулятор цен
 * 
 * Используется для продуктов с calculator_type='simplified'
 * Рассчитывает цены напрямую из config_data.simplified
 */

import { getDb } from '../../../db';
import { isRollWideM2Enabled } from '../../../config/app';
import { getTableColumns } from '../../../utils/tableSchemaCache';
import { logger } from '../../../utils/logger';
import { PricingServiceRepository } from '../repositories/serviceRepository';
import { LayoutCalculationService } from './layoutCalculationService';
import {
  UvFlatbedPricingService,
  type UvFlatbedPricingResult,
  type UvPrintConfiguration,
} from './uvFlatbedPricingService';
import { isExplicitUvPrintWithoutMaterial } from '../uvPrintWithoutMaterial';
import {
  RollWideM2PricingService,
  type RollWideM2PricingResult,
} from './rollWideM2PricingService';
import { PriceTypeService } from './priceTypeService';
import {
  BindingPricingService,
  BindingQuoteResult,
  resolveConfiguredBindingInput,
} from './bindingPricingService';
import { quoteCoverLamination, type CoverLaminationQuote } from './coverLamination';
import {
  blockSheetCount,
  formatMm,
  pickChannel,
  READY_LID_CHANNELS_PER_ITEM,
  READY_LID_COVERS_PER_ITEM,
  readyLidThicknessMm,
  WRAP_BOARDS_PER_ITEM,
} from './readyCoverFit';
import {
  computeKnifePathMetersSheet,
  computeOptimizedRollFeedMeters,
  productPlotterRollFeedMeters,
  resolvePlotterMargins,
  SHEET_PLOTTER_SRA3_MM,
} from './plotterLayout';
import {
  billedM2ForQuantity,
  defaultRollFeedForPriceUnit,
  finishingFinKey,
  loadFinishingRollWidthMmMap,
  quotePerM2Finishing,
  resolveWarehouseFeedMeters,
} from './finishingPerM2';
import { finishingServiceDisplayName } from './finishingServiceCaption';
import {
  enforceRequiredFinishing,
  flatFinishingUnits,
  getEffectiveFinishing,
  isTemplateFinishingRequired,
  readFinishingQuantityScope,
  resolveCountableFinishingUnits,
  type FinishingQuantityScope,
} from './finishingQuantity';
import {
  buildPlotterTiersFromDto,
  findPlotterVolumeTier,
  resolvePlotterTierVolumeQty,
} from './plotterVolumeTier';
import type {
  PlotterCuttingTariffsBundleDTO,
  PlotterVolumeTierBasis,
} from '../dtos/plotterCuttingTariff.dto';
import { PlotterCuttingTariffRepository } from '../repositories/plotterCuttingTariffRepository';
import {
  computeCoverSheetsTotal,
  computeMultipageCoverPrintUnits,
  computeMultipagePrintUnits,
  computeMultipageSheetsPerItem,
  coverLayoutPerSheet,
  resolveCoverSheetRule,
  resolveSheetBlock,
  sheetBlockPriceTypeMultiplier,
  type CoverSheetRule,
  resolveBlockPagesForPrint,
  resolveMultipagePageSplit,
  usesMultipageSheetPricing,
  usesSheetBlock,
  validateBindingPagesLimit,
  validateMultiPageCountForTemplate,
  resolveEffectiveSimplifiedPages,
  type SimplifiedPagesConfigLike,
} from '../../../utils/multipagePagesConsistency';
import {
  getCoverAllowedMaterialIds,
  resolveCoverMaterialIdForPricing,
} from '../../../utils/multipageCoverMaterials';
import {
  PLOTTER_FIN_ROLL,
  PLOTTER_FIN_SHEET,
  PLOTTER_FIN_WEEDING,
  PLOTTER_FIN_MOUNTING,
  isPlotterCuttingSyntheticServiceId,
} from '../constants/plotterCuttingFinishingIds';
import { sheetLayoutPrintTierQuantity } from '../utils/sheetLayoutPrintTierQuantity';
import { sheetQuantityRecommendation } from '../utils/sheetQuantityRecommendation';
import { smoothedSheetPrintTotal } from '../utils/smoothedSheetPrintTotal';
import { resolveTemplatePrintTierQuantity } from '../utils/resolveTemplatePrintTierQuantity';
import {
  MaterialPrintResolver,
  pickMaterialDrivenPrintRow,
  type MaterialPrintResolution,
} from './materialPrintResolver';
import {
  materialDirectCost,
  printDirectCost,
  printUsageFromParams,
  type MaterialUse,
  type PrintCostRates,
} from '../../../services/earningsDirectCost';
import { resolveMaterialPurchasePrice } from '../../../utils/materialCost';

function parseServiceMeterBasis(parametersRaw: string | null | undefined): 'knife_path' | 'feed' {
  if (!parametersRaw) return 'knife_path';
  try {
    const o = typeof parametersRaw === 'string' ? JSON.parse(parametersRaw) : parametersRaw;
    return o && typeof o === 'object' && (o as { meter_basis?: string }).meter_basis === 'feed'
      ? 'feed'
      : 'knife_path';
  } catch {
    return 'knife_path';
  }
}

function normalizeConsumptionMode(raw: unknown, fallback: 'fixed' | 'roll_feed' = 'fixed'): 'fixed' | 'roll_feed' {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (v === 'roll_feed' || v === 'fixed') return v;
  return fallback;
}

function normalizeMeterBasis(raw: unknown, fallback: 'knife_path' | 'feed' = 'knife_path'): 'knife_path' | 'feed' {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return v === 'feed' ? 'feed' : v === 'knife_path' ? 'knife_path' : fallback;
}

const ALLOWED_FINISHING_PRICE_UNITS = new Set([
  'per_item',
  'per_sheet',
  'per_cut',
  'per_meter',
  'per_m2',
  'fixed',
  'per_order',
  'per_hour',
]);

function normalizeFinishingPriceUnit(raw: unknown, fallback: string = 'per_item'): string {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ALLOWED_FINISHING_PRICE_UNITS.has(v) ? v : fallback;
}

export interface SimplifiedPricingResult {
  productId: number;
  productName: string;
  quantity: number;
  
  // Выбранная конфигурация
  selectedSize?: {
    id: number | string;
    label: string;
    width_mm: number;
    height_mm: number;
  };
  selectedPrint?: {
    technology_code: string;
    color_mode: 'color' | 'bw';
    sides_mode: 'single' | 'duplex' | 'duplex_bw_back';
  };
  selectedMaterial?: {
    material_id: number;
    material_name: string;
    density?: number; //  Плотность материала
    paper_type_name?: string; //  display_name типа бумаги для установки materialType на фронтенде
  };
  /** Материал-основа (заготовка): футболка, кружка — 1 шт на изделие */
  selectedBaseMaterial?: {
    material_id: number;
    material_name: string;
  };
  selectedFinishing?: Array<{
    service_id: number;
    service_name: string;
    price_unit: string;
    units_per_item: number;
  }>;
  resolvedMaterialPrint?: MaterialPrintResolution;

  /** Фактический обрез (мм), если отличается от строки тарифов (allow_custom_trim) */
  actualTrimMm?: { width: number; height: number };
  /** Дозаливка (мм с каждой стороны), применённая в раскладке */
  layoutBleedMm?: number;

  // Стоимость по компонентам
  printPrice: number;
  materialPrice: number;
  finishingPrice: number;
  subtotal: number;
  finalPrice: number;
  pricePerUnit: number;

  /**
   * Объём для выбора print tier при группировке позиций заказа/корзины.
   * Должен быть в той же оси, что и обычный calculate для выбранного типа продукта.
   */
  tierVolumeForGrouping?: number;
  /**
   * Цена штуки задана ступенями размера (fixed_unit_prices): не суммировать
   * тираж с другими позициями корзины при выборе ступени.
   */
  suppressCartTierGrouping?: boolean;
  
  // Детализация
  printDetails?: {
    tier: { min_qty: number; max_qty?: number; price: number };
    priceForQuantity: number;
  };
  /** УФ-планшет: разбивка по слоям */
  uvPrintDetails?: UvFlatbedPricingResult;
  /** ШФП рулон по м²: агрегированные детали ставки */
  rollWideM2Details?: RollWideM2PricingResult;
  materialDetails?: {
    tier: { min_qty: number; max_qty?: number; price: number };
    priceForQuantity: number;
  };
  /** Детали материала-основы (заготовка) — 1 шт на изделие */
  baseMaterialDetails?: {
    tier: { min_qty: number; max_qty?: number; price: number };
    priceForQuantity: number;
  };
  finishingDetails?: Array<{
    service_id: number;
    variant_id?: number;
    service_name: string;
    tier: { min_qty: number; max_qty?: number; price: number };
    units_needed: number;
    raw_units_needed?: number;
    /** Погонные метры подачи (для per_m2 / roll_feed) — отдельно от units_needed в м² */
    feed_meters?: number;
    priceForQuantity: number;
    price_unit?: string;
    operation_type?: string;
    consumption_mode?: 'fixed' | 'roll_feed';
    meter_basis?: 'knife_path' | 'feed';
  }>;
  /** Материалы по операциям отделки (ламинирование, крепление и т.д.) — для списания со склада */
  operationMaterials?: Array<{ material_id: number; material_name: string; quantity: number }>;

  calculatedAt: string;
  calculationMethod: 'simplified';
  /** Цены за единицу по диапазонам тиража для выбранной конфигурации (от min_qty шт) */
  tier_prices?: Array<{ min_qty: number; max_qty?: number; unit_price: number; total_price?: number }>;
  /** Проверка вместимости формата на печатный лист (SRA3/A3/A4); sheetsNeeded — листов к списанию */
  layout?: {
    fitsOnSheet: boolean;
    itemsPerSheet: number;
    sheetsNeeded: number;
    /** Для рулонного списания материала: пог. м к списанию */
    metersNeeded?: number;
    /** Для roll-wide m²: суммарная площадь тиража */
    totalM2Needed?: number;
    wastePercentage?: number;
    recommendedSheetSize?: { width: number; height: number };
    /** Количество резов на лист (для резки стопой) */
    cutsPerSheet?: number;
    /** Оценка пробега ножа плоттера (м), если включён plotter в подтипе */
    knifePathM?: number;
    /** Дозаливка (мм с каждой стороны), использованная в расчёте ячейки trim+2×bleed */
    bleedMm?: number;
  };
  warnings?: string[];
  /**
   * Раскладка листа не обязательна. Меньше листа — цена как для одного листа.
   * Между листами — соседние рекомендуемые тиражи, цена остаётся за введённое количество.
   */
  quantityRecommendation?: {
    itemsPerSheet: number;
    pricedQuantity: number;
    recommendedQuantity?: number;
    lowerQuantity?: number;
    higherQuantity?: number;
  };
  breakdown?: {
    coverPrice: number;
    readyLidPrice?: number;
    innerBlockPrice: number;
    bindingPrice: number;
    otherFinishingPrice: number;
  };
}

interface SimplifiedQtyTier {
  min_qty: number;
  max_qty?: number;
  unit_price: number; // цена за 1 ед. для этого диапазона
  // Обратная совместимость - если unit_price нет, но есть price или tier_prices
  price?: number;
  tier_prices?: number[];
}

function plotterRollFinItemTiersToSimplifiedQty(
  rows: Array<{ min_quantity: number; price_per_unit: number }> | undefined | null,
  legacyScalar: number | null | undefined,
): SimplifiedQtyTier[] {
  const merged =
    rows && rows.length > 0
      ? rows
      : legacyScalar != null && Number.isFinite(Number(legacyScalar))
        ? [{ min_quantity: 1, price_per_unit: Number(legacyScalar) }]
        : [{ min_quantity: 1, price_per_unit: 0 }];
  const sorted = [...merged].sort((a, b) => a.min_quantity - b.min_quantity);
  return sorted.map((row) => ({
    min_qty: row.min_quantity,
    unit_price: row.price_per_unit,
  }));
}

interface SimplifiedSizeConfig {
  id: number | string;
  label: string;
  width_mm: number;
  height_mm: number;
  min_qty?: number;
  max_qty?: number;
  allowed_material_ids?: number[];
  /** Если true — размер использует свой список материалов; иначе — общие типа (common_allowed_material_ids) */
  use_own_materials?: boolean;
  /** Если true — размер использует свой список услуг; иначе — общие типа (common_finishing) */
  use_own_finishing?: boolean;
  /** Материалы-основы (заготовки): футболки, кружки — расход 1 шт на изделие */
  allowed_base_material_ids?: number[];
  default_print?: {
    technology_code?: string;
    color_mode?: 'color' | 'bw';
    sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
  };
  print_prices: Array<{
    technology_code: string;
    color_mode: 'color' | 'bw';
    sides_mode: 'single' | 'duplex' | 'duplex_bw_back';
    tiers: SimplifiedQtyTier[];
  }>;
  material_prices: Array<{
    material_id: number;
    tiers: SimplifiedQtyTier[];
  }>;
  finishing: Array<{
    service_id: number;
    price_unit: 'per_cut' | 'per_item' | 'per_sheet' | 'fixed' | 'per_order' | 'per_meter' | 'per_m2' | 'per_hour';
    units_per_item: number;
    /**
     * run — норма один раз на тираж; item — норма × тираж («за изделие»).
     * Пусто — как у price_unit услуги, без смены раскладки.
     */
    quantity_scope?: FinishingQuantityScope;
    variant_id?: number; //  ID варианта для услуг с вариантами (например, ламинация)
    is_required?: boolean | number | string;
    /** Видимый обязательный выбор на сайте; без флага услуга скрыта и добавляется автоматически. */
    show_on_site?: boolean | number | string;
    //  tiers больше не храним в шаблоне - цены берутся из централизованной системы услуг
    // tiers оставлен только для обратной совместимости со старыми данными
    tiers?: SimplifiedQtyTier[]; // Опционально, только для чтения старых данных
  }>;
}

interface SimplifiedTypeConfig {
  sizes: SimplifiedSizeConfig[];
  /** Общие материалы типа: используются размерами с use_own_materials !== true */
  common_allowed_material_ids?: number[];
  /** Общие услуги типа: используются размерами с use_own_finishing !== true */
  common_finishing?: SimplifiedSizeConfig['finishing'];
  /** Плоттерная резка: одна точка включения в подтипе */
  plotter?: {
    enabled?: boolean;
    mode?: 'sheet' | 'roll';
    roll_allowed_material_ids?: number[];
    mounting_film_material_id?: number;
  };
  roll_m2?: {
    mode?: 'roll_wide_m2';
  };
  uv_print?: {
    mode?: 'flatbed_m2';
    layers?: Array<'color' | 'white' | 'varnish'>;
    default_passes?: { color?: number; white?: number; varnish?: number };
    dimensions_mode?: 'custom_only' | 'presets_and_custom';
  };
}

/** Если у размера заданы заготовки, одна из них обязательна: явный выбор, дефолт шаблона или первая в списке. */
export function resolveRequiredBaseMaterialId(
  allowed: Array<number | string> | undefined,
  requested: unknown,
  preferred: unknown,
): number | undefined {
  const allowedIds = (allowed ?? [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (allowedIds.length === 0) return undefined;
  const requestedId = Number(requested);
  if (Number.isInteger(requestedId) && allowedIds.includes(requestedId)) return requestedId;
  const preferredId = Number(preferred);
  if (Number.isInteger(preferredId) && allowedIds.includes(preferredId)) return preferredId;
  return allowedIds[0];
}

function getEffectiveAllowedMaterialIds(typeConfig: SimplifiedTypeConfig, size: SimplifiedSizeConfig): number[] {
  const common = typeConfig.common_allowed_material_ids;
  if ((size as any).use_own_materials === true) return size.allowed_material_ids ?? [];
  if ((size as any).use_own_materials === false) return common ?? [];
  return (common != null && common.length > 0) ? common : (size.allowed_material_ids ?? []);
}

interface SimplifiedConfig {
  sizes: SimplifiedSizeConfig[];
  /** Технология и физический SKU определяются сервером по типу выбранного материала. */
  material_driven_printing?: boolean;
  /** Учитывать раскладку на лист: false = 1 изделие на лист */
  use_layout?: boolean;
  /** Для duplex/duplex_bw_back: считать печать как single ×2 (материалы не удваиваются) */
  duplex_as_single_x2?: boolean;
  /** Учитывать стоимость материалов: false = materialPrice = 0 */
  include_material_cost?: boolean;
  /**
   * false — держать ступенчатую цену шаблона на всём диапазоне.
   * По умолчанию итог между порогами сглаживается, чтобы меньший тираж не стоил дороже большего.
   */
  sheet_print_smoothing?: boolean;
  /**
   * Цена штуки задана ступенями в шаблоне (размер × тираж).
   * Не подменять её автоопределением ШФП по м², даже если технология sol_m в центре цен — рулон.
   */
  fixed_unit_prices?: boolean;
  /**
   * Множитель типа цены только для этого продукта. Глобальный справочник price_types не трогаем:
   * например срочно ×1,30 у холста, когда в справочнике срочно ×1,5.
   */
  price_type_multipliers?: Record<string, number>;
  /** Произвольный trim: тарифы по якорю (pricing_size_id / custom_trim_pricing_size_id) */
  allow_custom_trim?: boolean;
  custom_trim_pricing_size_id?: number | string;
  default_bleed_mm?: number;
  /**
   * Если false и у выбранного материала нет sheet_width/height — ошибка вместо подбора SRA3/A3/A4.
   */
  allow_optimal_sheet_fallback?: boolean;
  prepress?: { bleedMm?: number };
  /** Печать необязательна — только материал/плоттер без print_technology; цена печати 0 */
  print_optional?: boolean;
  /** УФ-планшет: печать по м² (слои color/white/varnish) */
  uv_print?: {
    mode?: 'flatbed_m2';
    layers?: Array<'color' | 'white' | 'varnish'>;
    default_passes?: { color?: number; white?: number; varnish?: number };
    dimensions_mode?: 'custom_only' | 'presets_and_custom';
  };
  /** ШФП рулон: печать по м² */
  roll_m2?: {
    mode?: 'roll_wide_m2';
  };
  pages?: {
    options?: number[];
    default?: number;
    allow_custom?: boolean;
    min?: number;
    max?: number;
    step?: number;
  };
  multiPageStructure?: {
    coverChoice?: 'printed' | 'ready';
    notebook?: {
      use_sheets?: boolean;
      sheets?: number;
    };
    readyLid?: {
      cover_material_ids?: number[];
      channel_material_ids?: number[];
    };
    innerBlock?: {
      pagesSource?: 'parameter' | 'fixed';
      fixedPages?: number;
      /** false — блок не печатается: бумага белая или уже с линовкой. Бумага блока в цене остаётся. */
      printed?: boolean;
      print?: {
        technology_code?: string;
        color_mode?: 'color' | 'bw';
        sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
      };
      material_id?: number;
    };
    cover?: {
      mode?: 'none' | 'self' | 'separate';
      print?: {
        technology_code?: string;
        color_mode?: 'color' | 'bw';
        sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
      };
      /** Разрешённые материалы обложки (калькулятор / заказ: cover_material_id) */
      allowed_material_ids?: number[];
      material_id?: number;
      qty_per_item?: number;
      page_count?: number;
      /** Бумага кашируется на картон, без раскладки блока. Это печатная обложка, не готовая крышка. */
      wrap?: boolean;
      /** Переплётный картон. Списание: 2 шт на изделие, перед и зад. */
      board_material_ids?: number[];
      board_material_id?: number;
      /** Ламинация только листов обложки, не блока. */
      lamination?: {
        service_id?: number;
        variant_id?: number;
      };
    };
    binding?: {
      service_id?: number;
      variant_id?: number;
      units_per_item?: number;
    };
  };
}

export class SimplifiedPricingService {
  /**
   * Рассчитывает цену для упрощённого калькулятора
   */
  static async calculatePrice(
    productId: number,
    configuration: {
      size_id?: number | string;
      trim_size?: { width: number; height: number };
      print_technology?: string;
      print_color_mode?: 'color' | 'bw';
      print_sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
      material_id?: number;
      usage_context?: 'indoor' | 'outdoor';
      /** Материал-основа (заготовка): футболка, кружка — 1 шт на изделие */
      base_material_id?: number;
      cover_material_id?: number;
      /** Переплётный картон печатной обложки. Не готовая крышка. */
      board_material_id?: number;
      /** Готовая крышка, выбранная клиентом. Канал сервер подставляет сам. */
      lid_material_id?: number;
      notebook_sheets?: number;
      cover_print_technology?: string;
      cover_print_color_mode?: 'color' | 'bw';
      cover_print_sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
      binding_service_id?: number;
      binding_variant_id?: number;
      binding_units_per_item?: number;
      finishing?: Array<{
        service_id: number;
        price_unit?: 'per_cut' | 'per_item';
        units_per_item?: number;
        quantity_scope?: FinishingQuantityScope;
      }>;
      /** Дозаливка мм (с каждой стороны) — переопределяет дефолт из шаблона */
      bleed_mm?: number;
      /** Якорь строки размера для тарифов при allow_custom_trim */
      pricing_size_id?: number | string;
      plotter_weeding?: boolean;
      plotter_mounting?: boolean;
      uv_print?: UvPrintConfiguration;
      /** УФ-планшет: печать без листа/носителя. Для остальных технологий игнорируется. */
      print_without_material?: boolean | number | string;
    },
    quantity: number
  ): Promise<SimplifiedPricingResult> {
    const db = await getDb();
    
    // 1. Получаем продукт
    const product = await db.get<{ id: number; name: string; calculator_type: string; product_type?: string | null }>(
      `SELECT id, name, calculator_type, product_type FROM products WHERE id = ?`,
      [productId]
    );
    
    if (!product) {
      throw new Error('Product not found');
    }
    
    if (product.calculator_type !== 'simplified') {
      throw new Error(`Product calculator_type is not 'simplified', got: ${product.calculator_type}`);
    }
    
    // 2. Загружаем config_data.simplified из product_template_configs
    const templateConfig = await db.get<{ config_data: string }>(
      `SELECT config_data FROM product_template_configs 
       WHERE product_id = ? AND name = 'template' AND is_active = 1
       ORDER BY id DESC LIMIT 1`,
      [productId]
    );
    
    if (!templateConfig?.config_data) {
      throw new Error('Simplified config not found for product. Please configure product template first.');
    }
    
    const configData = typeof templateConfig.config_data === 'string'
      ? JSON.parse(templateConfig.config_data)
      : templateConfig.config_data;
    
    const simplifiedConfig: SimplifiedConfig = configData.simplified || { sizes: [] };
    const multiPageStructure = product.product_type === 'multi_page'
      ? (simplifiedConfig.multiPageStructure || null)
      : null;
    
    // Для продуктов с типами (typeConfigs) размеры берём из typeConfigs[typeId].sizes
    const typeId = (configuration as any).typeId ?? (configuration as any).type_id;
    const typeConfigs = (configData.simplified as any)?.typeConfigs;
    let sizesToUse: SimplifiedSizeConfig[] = simplifiedConfig.sizes ?? [];
    
    const typeConfig: SimplifiedTypeConfig | null = typeId && typeConfigs?.[typeId] ? typeConfigs[typeId] : null;
    const effectivePagesConfig = resolveEffectiveSimplifiedPages(
      simplifiedConfig.pages,
      (typeConfig as { pages?: SimplifiedPagesConfigLike } | null)?.pages,
    );
    let uvTemplateConfig = typeConfig?.uv_print ?? simplifiedConfig.uv_print;
    let rollM2TemplateConfig = typeConfig?.roll_m2 ?? simplifiedConfig.roll_m2;
    let isUvFlatbedMode = uvTemplateConfig?.mode === 'flatbed_m2';
    let isRollWideM2TemplateMode = rollM2TemplateConfig?.mode === 'roll_wide_m2';
    if (typeId && typeConfigs?.[typeId]?.sizes?.length) {
      sizesToUse = typeConfigs[typeId].sizes;
      logger.info('Используем размеры из typeConfigs', { typeId, sizesCount: sizesToUse.length });
    } else if (typeConfigs && Object.keys(typeConfigs).length > 0) {
      // Продукт с подтипами (typeConfigs), но type_id не передан
      const err: any = new Error(
        'Для продукта с подтипами необходимо передать type_id (или typeId) в configuration. ' +
        'Получите список подтипов из GET /api/products/:productId/schema (simplified.types) и передайте id выбранного подтипа.'
      );
      err.status = 400;
      throw err;
    }
    
    if (!sizesToUse || sizesToUse.length === 0) {
      const err: any = new Error('No sizes configured in simplified config');
      err.status = 400;
      throw err;
    }
    
    const orderPricingContext = (configuration as {
      orderPricingContext?: { tierSheetsOverride?: number };
    }).orderPricingContext;
    const tierSheetsOverride =
      orderPricingContext?.tierSheetsOverride != null &&
      Number.isFinite(Number(orderPricingContext.tierSheetsOverride)) &&
      Number(orderPricingContext.tierSheetsOverride) > 0
        ? Math.floor(Number(orderPricingContext.tierSheetsOverride))
        : undefined;

    // 2.5. Нормализуем конфигурацию: преобразуем sides в print_sides_mode и находим material_id
    let normalizedConfig = { ...configuration };
    if ('orderPricingContext' in normalizedConfig) {
      delete (normalizedConfig as { orderPricingContext?: unknown }).orderPricingContext;
    }

    // УФ-планшет: явный отказ от листа. Не ищем материал по бумаге и не подставляем SKU.
    const uvPrintWithoutMaterial = isExplicitUvPrintWithoutMaterial(isUvFlatbedMode, normalizedConfig);
    if (uvPrintWithoutMaterial) {
      delete normalizedConfig.material_id;
      normalizedConfig.print_without_material = true;
      if (!normalizedConfig.print_technology) {
        normalizedConfig.print_technology = 'uv';
      }
    }
    
    // Блок задан листами: лист печатается с двух сторон, страницы и стороны с клиента не берём.
    const sheetBlock = resolveSheetBlock(
      multiPageStructure,
      (configuration as { notebook_sheets?: unknown }).notebook_sheets,
    );
    if (sheetBlock) {
      normalizedConfig.print_sides_mode = 'duplex';
    }

    // Преобразуем sides (1 или 2) в print_sides_mode
    if (!normalizedConfig.print_sides_mode && (configuration as any).sides) {
      const sides = (configuration as any).sides;
      if (sides === 1) {
        normalizedConfig.print_sides_mode = 'single';
      } else if (sides === 2) {
        normalizedConfig.print_sides_mode = 'duplex';
      }
      logger.info('Нормализация: sides -> print_sides_mode', {
        sides,
        print_sides_mode: normalizedConfig.print_sides_mode
      });
    }
    
    // Находим material_id по paperType и paperDensity, если material_id не указан.
    // Для явной УФ-печати без носителя бумагу не резолвим — иначе подставится чужой лист.
    if (
      !uvPrintWithoutMaterial &&
      !normalizedConfig.material_id &&
      (configuration as any).paperType &&
      (configuration as any).paperDensity
    ) {
      try {
        const paperTypeName = String((configuration as any).paperType); // paperType - это name (строка), не ID
        const paperDensity = Number((configuration as any).paperDensity);
        
        // 1. Находим тип бумаги в таблице paper_types по name
        const paperType = await db.get<{ id: number; name: string }>(
          `SELECT id, name FROM paper_types WHERE name = ? AND is_active = 1`,
          [paperTypeName]
        );
        
        if (paperType) {
          // 2. Находим материал в таблице materials по paper_type_id и density
          const material = await db.get<{ id: number; name: string; density: number }>(
            `SELECT id, name, density FROM materials WHERE paper_type_id = ? AND density = ? AND is_active = 1 LIMIT 1`,
            [paperType.id, paperDensity]
          );
          
          if (material) {
            normalizedConfig.material_id = material.id;
            logger.info('Нормализация: найдено material_id по paperType и paperDensity', {
              paperType: paperTypeName,
              paperTypeId: paperType.id,
              paperDensity,
              material_id: normalizedConfig.material_id,
              material_name: material.name
            });
          } else {
            logger.warn('Материал не найден по типу бумаги и плотности', {
              paperType: paperTypeName,
              paperTypeId: paperType.id,
              paperDensity
            });
          }
        } else {
          logger.warn('Тип бумаги не найден', { paperType: paperTypeName });
        }
      } catch (error) {
        logger.error('Ошибка при поиске material_id', { error, paperType: (configuration as any).paperType, paperDensity: (configuration as any).paperDensity });
      }
    }
    
    // 3. Находим выбранный размер (тарифная строка) и фактический trim для раскладки
    const allowCustomTrim = simplifiedConfig.allow_custom_trim === true;
    const trimInput =
      normalizedConfig.trim_size &&
      Number.isFinite(Number(normalizedConfig.trim_size.width)) &&
      Number.isFinite(Number(normalizedConfig.trim_size.height))
        ? {
            width: Number(normalizedConfig.trim_size.width),
            height: Number(normalizedConfig.trim_size.height),
          }
        : null;

    let selectedSize: SimplifiedSizeConfig | null = null;

    if (allowCustomTrim && trimInput) {
      const configuredAnchorId = simplifiedConfig.custom_trim_pricing_size_id;
      const configuredAnchorExists =
        configuredAnchorId != null &&
        String(configuredAnchorId).trim() !== '' &&
        sizesToUse.some((s) => String(s.id) === String(configuredAnchorId));
      const requestedSize =
        normalizedConfig.size_id != null
          ? sizesToUse.find((s) => String(s.id) === String(normalizedConfig.size_id)) || null
          : null;
      const trimDiffersFromRequestedSize =
        requestedSize != null &&
        (Math.abs(trimInput.width - Number(requestedSize.width_mm)) > 1 ||
          Math.abs(trimInput.height - Number(requestedSize.height_mm)) > 1);
      const anchorId =
        (normalizedConfig as any).pricing_size_id ??
        (configuredAnchorExists && (normalizedConfig.size_id == null || trimDiffersFromRequestedSize)
          ? configuredAnchorId
          : normalizedConfig.size_id) ??
        configuredAnchorId;
      if (anchorId == null || anchorId === '') {
        const err: any = new Error(
          'При allow_custom_trim укажите pricing_size_id или size_id (якорь тарифов) и trim_size.'
        );
        err.status = 400;
        throw err;
      }
      selectedSize = sizesToUse.find((s) => String(s.id) === String(anchorId)) || null;
    } else if (normalizedConfig.size_id) {
      selectedSize = sizesToUse.find((s) => String(s.id) === String(normalizedConfig.size_id)) || null;
    } else if (trimInput) {
      selectedSize =
        sizesToUse.find(
          (s) =>
            Math.abs(s.width_mm - trimInput.width) <= 1 && Math.abs(s.height_mm - trimInput.height) <= 1
        ) || null;
    }

    if (!selectedSize) {
      const err: any = new Error(
        `Selected size not found in simplified config. size_id=${normalizedConfig.size_id ?? 'не указан'}, trim_size=${normalizedConfig.trim_size ? JSON.stringify(normalizedConfig.trim_size) : 'не указан'}. ` +
          'Проверьте, что size_id соответствует одному из размеров в схеме продукта (typeConfigs[typeId].sizes или simplified.sizes).'
      );
      err.status = 400;
      throw err;
    }

    selectedSize = {
      ...selectedSize,
      finishing: getEffectiveFinishing(typeConfig, selectedSize),
    };

    const layoutTrim =
      trimInput && Number.isFinite(trimInput.width) && Number.isFinite(trimInput.height)
        ? trimInput
        : { width: selectedSize.width_mm, height: selectedSize.height_mm };

    // Дозаливка только из шаблона продукта. Клиентский bleed_mm (public calculate /
    // website specs / reprice) раньше мог обнулить раскладку → больше шт/лист → undercharge.
    const prepressBleed = simplifiedConfig.prepress?.bleedMm;
    let resolvedBleedMm = 0;
    if (simplifiedConfig.default_bleed_mm != null && Number.isFinite(Number(simplifiedConfig.default_bleed_mm))) {
      resolvedBleedMm = Math.max(0, Number(simplifiedConfig.default_bleed_mm));
    } else if (prepressBleed != null && Number.isFinite(Number(prepressBleed))) {
      resolvedBleedMm = Math.max(0, Number(prepressBleed));
    }

    const customMarginMm: number | undefined = (selectedSize as any).cut_margin_mm != null
      ? Number((selectedSize as any).cut_margin_mm)
      : undefined;
    const customGapMm: number | undefined = (selectedSize as any).cut_gap_mm != null
      ? Number((selectedSize as any).cut_gap_mm)
      : undefined;
    const itemsPerSheetOverrideRaw: number | undefined = (selectedSize as any).items_per_sheet_override != null
      ? Number((selectedSize as any).items_per_sheet_override)
      : undefined;
    const anchorWidthMm = Number(selectedSize.width_mm);
    const anchorHeightMm = Number(selectedSize.height_mm);
    // Свой обрез не должен наследовать «шт/лист» якорной строки: иначе 200×200 мм
    // считается как каталожный 100×200 и вместимость на лист не проверяется.
    const customTrimActive =
      allowCustomTrim &&
      trimInput != null &&
      Number.isFinite(anchorWidthMm) &&
      Number.isFinite(anchorHeightMm) &&
      (Math.abs(trimInput.width - anchorWidthMm) > 1 || Math.abs(trimInput.height - anchorHeightMm) > 1);
    const itemsPerSheetOverride: number | undefined =
      !customTrimActive && itemsPerSheetOverrideRaw != null && itemsPerSheetOverrideRaw > 0
        ? itemsPerSheetOverrideRaw
        : undefined;

    const effectiveAllowedMaterialIds = typeConfig
      ? getEffectiveAllowedMaterialIds(typeConfig, selectedSize)
      : (selectedSize.allowed_material_ids ?? []);
    let resolvedMaterialPrint: MaterialPrintResolution | undefined;
    if (simplifiedConfig.material_driven_printing === true && !uvPrintWithoutMaterial) {
      if (!normalizedConfig.material_id) {
        const err: any = new Error('Выберите материал для автоматического определения технологии печати.');
        err.status = 400;
        throw err;
      }
      const plotterPicksRollWidth = typeConfig?.plotter?.enabled === true;
      const rollPickMargins = plotterPicksRollWidth
        ? resolvePlotterMargins('roll', customMarginMm, customGapMm)
        : null;
      resolvedMaterialPrint = await MaterialPrintResolver.resolve({
        requestedMaterialId: Number(normalizedConfig.material_id),
        allowedMaterialIds: effectiveAllowedMaterialIds,
        usageContext: normalizedConfig.usage_context,
        trimMm: layoutTrim,
        quantity,
        bleedMm: resolvedBleedMm,
        edgeMm: rollPickMargins?.edgeMm ?? customMarginMm,
        gapMm: rollPickMargins?.gapMm ?? customGapMm,
        configuredTechnologyCodes: selectedSize.print_prices
          .filter((row) =>
            row.tiers?.some((tier) =>
              Number(tier.unit_price ?? tier.price ?? tier.tier_prices?.[0] ?? 0) > 0,
            ),
          )
          .map((row) => row.technology_code),
      });

      normalizedConfig.material_id = resolvedMaterialPrint.selectedMaterialId;
      normalizedConfig.print_technology = resolvedMaterialPrint.technologyCode;

      const techRows = selectedSize.print_prices.filter(
        (row) =>
          String(row.technology_code || '').trim().toLowerCase()
          === resolvedMaterialPrint!.technologyCode.trim().toLowerCase(),
      );
      const requestedColor = String(normalizedConfig.print_color_mode || '').toLowerCase();
      const requestedSides = String(normalizedConfig.print_sides_mode || '').toLowerCase();
      const selectedPrintRow = pickMaterialDrivenPrintRow(techRows, requestedColor, requestedSides);

      normalizedConfig.print_color_mode =
        selectedPrintRow?.color_mode
        ?? normalizedConfig.print_color_mode
        ?? 'color';
      normalizedConfig.print_sides_mode =
        selectedPrintRow?.sides_mode
        ?? normalizedConfig.print_sides_mode
        ?? 'single';

      if (resolvedMaterialPrint.m2PricingKind === 'uv_flatbed') {
        uvTemplateConfig = uvTemplateConfig ?? {
          mode: 'flatbed_m2',
          layers: ['color'],
          default_passes: { color: 1 },
          dimensions_mode: 'presets_and_custom',
        };
        rollM2TemplateConfig = undefined;
      } else if (resolvedMaterialPrint.m2PricingKind === 'roll_wide' && simplifiedConfig.fixed_unit_prices !== true) {
        rollM2TemplateConfig = { mode: 'roll_wide_m2' };
        uvTemplateConfig = undefined;
      } else {
        uvTemplateConfig = undefined;
        rollM2TemplateConfig = undefined;
      }
      isUvFlatbedMode = uvTemplateConfig?.mode === 'flatbed_m2';
      isRollWideM2TemplateMode = rollM2TemplateConfig?.mode === 'roll_wide_m2';

      logger.info('Автоматически определён маршрут печати по материалу', {
        productId,
        typeId,
        sizeId: selectedSize.id,
        usageContext: resolvedMaterialPrint.usageContext,
        requestedMaterialId: resolvedMaterialPrint.requestedMaterialId,
        selectedMaterialId: resolvedMaterialPrint.selectedMaterialId,
        technologyCode: resolvedMaterialPrint.technologyCode,
        materialKind: resolvedMaterialPrint.materialKind,
      });
    }

    // Сольвент в шаблоне часто остаётся листовой строкой print_prices. Если в центре цен
    // технология — рулон м², считаем по площади и ширине рулона, а не по SRA3.
    // fixed_unit_prices — готовая цена размера (холст с подрамником): ступени шаблона важнее м².
    if (
      simplifiedConfig.fixed_unit_prices !== true &&
      !isUvFlatbedMode &&
      !isRollWideM2TemplateMode &&
      normalizedConfig.print_technology
    ) {
      const detectedRoll = await RollWideM2PricingService.loadRatesByTechnology(
        normalizedConfig.print_technology,
      );
      if (detectedRoll?.m2PricingKind === 'roll_wide') {
        isRollWideM2TemplateMode = true;
        rollM2TemplateConfig = { mode: 'roll_wide_m2' };
      }
    }

    const configuredPlotter = typeConfig?.plotter;
    const configuredPlotterMode = String((configuredPlotter as { mode?: string } | undefined)?.mode || '');
    const effectivePlotterConfig =
      configuredPlotterMode === 'auto'
        ? configuredPlotter?.enabled === true && resolvedMaterialPrint
          ? {
              ...configuredPlotter,
              mode: resolvedMaterialPrint.materialKind === 'roll' ? 'roll' as const : 'sheet' as const,
              roll_allowed_material_ids: effectiveAllowedMaterialIds,
            }
          : undefined
        : configuredPlotter;

    let materialSheetMm: { width: number; height: number } | null = null;
    if (normalizedConfig.material_id) {
      const matDim = await db.get<{ sheet_width: number | null; sheet_height: number | null }>(
        `SELECT sheet_width, sheet_height FROM materials WHERE id = ?`,
        [normalizedConfig.material_id]
      );
      const mw0 = matDim?.sheet_width != null && matDim.sheet_width > 0 ? Number(matDim.sheet_width) : 0;
      const mh0 = matDim?.sheet_height != null && matDim.sheet_height > 0 ? Number(matDim.sheet_height) : 0;
      if (mw0 > 0) {
        materialSheetMm = { width: mw0, height: mh0 > 0 ? mh0 : 0 };
      }
    }

    // Учёт раскладки: use_layout=false → 1 изделие на лист (без оптимизации, для крупноформатных и т.п.)
    // Произвольный размер УФ на выбранном листе — исключение: вместимость по той же формуле,
    // даже если шаблон flatbed_m2 когда-то записал use_layout: false.
    const trimDiffersFromAnchor =
      trimInput != null &&
      Number.isFinite(anchorWidthMm) &&
      Number.isFinite(anchorHeightMm) &&
      (Math.abs(trimInput.width - anchorWidthMm) > 1 || Math.abs(trimInput.height - anchorHeightMm) > 1);
    const uvArbitraryTrim =
      isUvFlatbedMode &&
      trimInput != null &&
      (uvTemplateConfig?.dimensions_mode === 'custom_only' || trimDiffersFromAnchor);
    const useLayout = simplifiedConfig.use_layout !== false;
    const uvArbitraryOnKnownSheet =
      uvArbitraryTrim && (materialSheetMm?.width ?? 0) > 0 && (materialSheetMm?.height ?? 0) > 0;
    let layoutCheck: { fitsOnSheet: boolean; itemsPerSheet: number; wastePercentage: number; recommendedSheetSize: { width: number; height: number }; layout: { rows: number; cols: number; actualItemsPerSheet: number }; cutsPerSheet: number };
    if (itemsPerSheetOverride != null && itemsPerSheetOverride > 0 && !uvArbitraryTrim) {
      // Ручная норма вместимости — обходим расчёт раскладки
      layoutCheck = {
        fitsOnSheet: true,
        itemsPerSheet: itemsPerSheetOverride,
        wastePercentage: 0,
        recommendedSheetSize: { width: layoutTrim.width, height: layoutTrim.height },
        layout: { rows: 1, cols: itemsPerSheetOverride, actualItemsPerSheet: itemsPerSheetOverride },
        cutsPerSheet: itemsPerSheetOverride + 1,
      };
      logger.info('Раскладка: использована ручная норма вместимости', { productId, itemsPerSheetOverride });
    } else if (!useLayout && !uvArbitraryOnKnownSheet) {
      layoutCheck = {
        fitsOnSheet: true,
        itemsPerSheet: 1,
        wastePercentage: 0,
        recommendedSheetSize: { width: layoutTrim.width, height: layoutTrim.height },
        layout: { rows: 1, cols: 1, actualItemsPerSheet: 1 },
        cutsPerSheet: 4,
      };
      logger.info('Раскладка отключена (use_layout=false): 1 изделие на лист', { productId });
    } else if (normalizedConfig.material_id) {
      const mw = materialSheetMm?.width ?? 0;
      const mh = materialSheetMm?.height ?? 0;
      if (mw > 0 && mh > 0) {
        layoutCheck = LayoutCalculationService.calculateLayout(
          layoutTrim,
          { width: mw, height: mh },
          customMarginMm,
          customGapMm,
          resolvedBleedMm
        );
        logger.info('Раскладка по размеру листа выбранного материала', {
          material_id: normalizedConfig.material_id,
          sheet_width: mw,
          sheet_height: mh,
          itemsPerSheet: layoutCheck.itemsPerSheet,
          cut_margin_mm: customMarginMm,
          cut_gap_mm: customGapMm,
          bleed_mm: resolvedBleedMm,
        });
      } else if (simplifiedConfig.allow_optimal_sheet_fallback === false) {
        const err: any = new Error(
          'У материала не заданы sheet_width/sheet_height. Укажите формат листа в карточке материала или включите allow_optimal_sheet_fallback в шаблоне продукта.'
        );
        err.status = 400;
        throw err;
      } else {
        layoutCheck = LayoutCalculationService.findOptimalSheetSize(
          layoutTrim,
          customMarginMm,
          customGapMm,
          resolvedBleedMm
        );
      }
    } else {
      layoutCheck = LayoutCalculationService.findOptimalSheetSize(
        layoutTrim,
        customMarginMm,
        customGapMm,
        resolvedBleedMm
      );
    }
    const itemsPerSheet = Math.max(1, layoutCheck.itemsPerSheet || 1);
    const usePagesMultiplier = usesMultipageSheetPricing({
      productType: product.product_type,
      multiPageStructure,
      simplifiedPages: effectivePagesConfig,
    });

    // Проверяем, рулонная ли печать (counter_unit=meters) — для неё другая логика
    const centralPriceForRoll = normalizedConfig.print_technology
      ? await db.get<{
          id: number;
          counter_unit: string;
          price_bw_per_meter: number | null;
          price_color_per_meter: number | null;
        }>(
          `SELECT id, counter_unit, price_bw_per_meter, price_color_per_meter
           FROM print_prices
           WHERE LOWER(technology_code) = LOWER(?)
             AND is_active = 1
             AND counter_unit = 'meters'
           ORDER BY id DESC LIMIT 1`,
          [normalizedConfig.print_technology],
        )
      : undefined;
    const rollWideM2Rates =
      normalizedConfig.print_technology && isRollWideM2TemplateMode
        ? await RollWideM2PricingService.loadRatesByTechnology(normalizedConfig.print_technology)
        : null;
    const isRollWideM2Mode =
      !isUvFlatbedMode &&
      isRollWideM2TemplateMode &&
      rollWideM2Rates?.m2PricingKind === 'roll_wide';
    // УФ-планшет (flatbed_m2) считает печать по м² отдельно; рулонная логика (пог. м) к материалам не применяется,
    // даже если в центре цен для uv осталась запись counter_unit=meters.
    const isRollPrint =
      !isUvFlatbedMode && centralPriceForRoll?.counter_unit === 'meters';
    const plotterRollMode =
      !isUvFlatbedMode &&
      effectivePlotterConfig?.enabled === true &&
      effectivePlotterConfig?.mode === 'roll';
    const isRollMeterage = isRollPrint || plotterRollMode;

    if (customTrimActive && !isUvFlatbedMode && !isRollWideM2Mode && !isRollMeterage) {
      let fitCheck = layoutCheck;
      if (!useLayout) {
        const mw = materialSheetMm?.width ?? 0;
        const mh = materialSheetMm?.height ?? 0;
        fitCheck =
          mw > 0 && mh > 0
            ? LayoutCalculationService.calculateLayout(
                layoutTrim,
                { width: mw, height: mh },
                customMarginMm,
                customGapMm,
                resolvedBleedMm,
              )
            : LayoutCalculationService.findOptimalSheetSize(
                layoutTrim,
                customMarginMm,
                customGapMm,
                resolvedBleedMm,
              );
      }
      if (!fitCheck.fitsOnSheet) {
        const sheet = fitCheck.recommendedSheetSize;
        const err: any = new Error(
          `Размер ${layoutTrim.width}×${layoutTrim.height} мм не помещается на печатный лист ${sheet.width}×${sheet.height} мм. Проверьте обрез, дозаливку и формат листа материала.`,
        );
        err.status = 400;
        throw err;
      }
    }

    // Цена листа в тарифе = ставка × шт/лист якорного размера.
    // Для произвольного обреза число листов берётся из введённых мм, ставка листа — из тарифа.
    let printTariffItemsPerSheet = itemsPerSheet;
    if (customTrimActive && !isUvFlatbedMode && !isRollWideM2Mode && !isRollMeterage) {
      if (itemsPerSheetOverrideRaw != null && itemsPerSheetOverrideRaw > 0) {
        printTariffItemsPerSheet = itemsPerSheetOverrideRaw;
      } else if (anchorWidthMm > 0 && anchorHeightMm > 0) {
        const anchorTrim = { width: anchorWidthMm, height: anchorHeightMm };
        const mw = materialSheetMm?.width ?? 0;
        const mh = materialSheetMm?.height ?? 0;
        const anchorLayout =
          mw > 0 && mh > 0
            ? LayoutCalculationService.calculateLayout(
                anchorTrim,
                { width: mw, height: mh },
                customMarginMm,
                customGapMm,
                resolvedBleedMm,
              )
            : LayoutCalculationService.findOptimalSheetSize(
                anchorTrim,
                customMarginMm,
                customGapMm,
                resolvedBleedMm,
              );
        if (anchorLayout.fitsOnSheet && anchorLayout.itemsPerSheet > 0) {
          printTariffItemsPerSheet = anchorLayout.itemsPerSheet;
        }
      }
    }

    // Офисный принтер, рулон или ручная норма вместимости (items_per_sheet_override): не привязываем
    // мин. тираж к «шт/лист» — иначе override 128 заставляет minQty=128 и отсекает 100 шт.
    const isOfficePrint = (normalizedConfig.print_technology ?? '').toLowerCase().includes('office');
    const hasManualItemsPerSheet =
      itemsPerSheetOverride != null && itemsPerSheetOverride > 0;
    // multi_page: тираж — число альбомов; листы = quantity × sheetsPerItem, не ceil(qty/itemsPerSheet)
    const minQtyFromLayoutOverride =
      selectedSize.min_qty != null &&
      hasManualItemsPerSheet &&
      Number(selectedSize.min_qty) === Number(itemsPerSheetOverride);
    const minQtyCoupledToItemsPerSheet =
      usePagesMultiplier &&
      selectedSize.min_qty != null &&
      itemsPerSheet > 1 &&
      Number(selectedSize.min_qty) === itemsPerSheet;
    const tierMinQty = selectedSize.print_prices?.[0]?.tiers?.[0]?.min_qty;
    const minQtyLikelyFromLayoutOnly =
      usePagesMultiplier &&
      selectedSize.min_qty != null &&
      selectedSize.min_qty > 1 &&
      itemsPerSheetOverride == null &&
      (tierMinQty == null || tierMinQty <= 1);
    // Свой размер не наследует мин. тираж якорной строки: якорь нужен только для тарифа.
    const pricingSizeId = (normalizedConfig as any).pricing_size_id;
    const customTrimRequested =
      allowCustomTrim &&
      trimInput != null &&
      !isUvFlatbedMode &&
      pricingSizeId != null &&
      String(pricingSizeId) !== '';
    const minQtyLimit = customTrimActive || customTrimRequested
      ? 1
      : usePagesMultiplier
      ? minQtyFromLayoutOverride || minQtyCoupledToItemsPerSheet || minQtyLikelyFromLayoutOnly
        ? 1
        : (selectedSize.min_qty ?? 1)
      : selectedSize.min_qty ?? (
          isOfficePrint || isRollPrint || isRollWideM2Mode || plotterRollMode || hasManualItemsPerSheet || isUvFlatbedMode
            ? 1
            : itemsPerSheet
        );
    const maxQtyLimit = selectedSize.max_qty;
    const qtySizeLabel =
      (customTrimActive || customTrimRequested) && trimInput
        ? `${trimInput.width}×${trimInput.height} мм`
        : selectedSize.label;
    const sheetStepApplies =
      itemsPerSheet > 1 &&
      !usePagesMultiplier &&
      !isRollPrint &&
      !isRollWideM2Mode &&
      !plotterRollMode &&
      !isUvFlatbedMode &&
      !customTrimActive &&
      !customTrimRequested;
    const sheetHint = sheetStepApplies ? sheetQuantityRecommendation(quantity, itemsPerSheet) : null;
    // Минимум «1 лист» не запрещает меньший тираж: цена считается как для полного листа.
    const billAsRecommendedSheet =
      sheetHint?.recommendedQuantity != null && minQtyLimit === itemsPerSheet;
    const aboveMax = maxQtyLimit !== undefined && quantity > maxQtyLimit;
    const belowHardMin = quantity < minQtyLimit && !billAsRecommendedSheet;
    if (quantity < 1 || aboveMax || belowHardMin) {
      const err: any = new Error(
        aboveMax
          ? `Тираж для размера "${qtySizeLabel}" должен быть от ${minQtyLimit} до ${maxQtyLimit}`
          : `Тираж для размера "${qtySizeLabel}" должен быть не меньше ${minQtyLimit}`
      );
      err.status = 400;
      throw err;
    }
    if (billAsRecommendedSheet && sheetHint?.recommendedQuantity != null) {
      const priced = await SimplifiedPricingService.calculatePrice(
        productId,
        configuration,
        sheetHint.recommendedQuantity,
      );
      // Итог — как за полный лист, но quantity/pricePerUnit относятся к введённому тиражу:
      // иначе клиенты (Mini App: price × qty) получают долю листа вместо цены листа.
      const pricedQuantity = sheetHint.recommendedQuantity;
      const pricePerUnit =
        quantity > 0
          ? Math.round((priced.finalPrice / quantity) * 100) / 100
          : priced.pricePerUnit;
      return {
        ...priced,
        quantity,
        pricePerUnit,
        quantityRecommendation: {
          itemsPerSheet,
          pricedQuantity,
          recommendedQuantity: pricedQuantity,
        },
      };
    }

    const rawPagesCount = sheetBlock ? sheetBlock.totalPages : Number((configuration as any).pages);
    const fixedPages = Number(multiPageStructure?.innerBlock?.fixedPages);
    const pagesFromParameter =
      sheetBlock != null ||
      multiPageStructure?.innerBlock?.pagesSource !== 'fixed' ||
      !(Number.isFinite(fixedPages) && fixedPages > 0);
    const pagesCountRaw =
      !pagesFromParameter && Number.isFinite(fixedPages) && fixedPages > 0 ? fixedPages : rawPagesCount;
    const pageSplit = usePagesMultiplier
      ? resolveMultipagePageSplit({
          pagesCount: pagesCountRaw,
          multiPageStructure,
          pagesFromParameter,
        })
      : {
          totalPages: Math.max(1, pagesCountRaw || 1),
          coverPages: 0,
          innerPages: Math.max(1, pagesCountRaw || 1),
          coverMode: 'none' as const,
        };
    const pagesCount = pageSplit.totalPages;
    const blockPagesForPrint = usePagesMultiplier ? resolveBlockPagesForPrint(pageSplit) : pagesCount;
    const effectivePages =
      usePagesMultiplier && Number.isFinite(blockPagesForPrint) && blockPagesForPrint > 0
        ? blockPagesForPrint
        : 1;
    // Границы поля «Страницы» к листам блока не относятся: их проверил resolveSheetBlock.
    if (usePagesMultiplier && !sheetBlock && Number.isFinite(pagesCount) && pagesCount > 0) {
      validateMultiPageCountForTemplate(Math.floor(pagesCount), effectivePagesConfig, {
        isMultiPage: true,
      });
    }
    const sidesMode = normalizedConfig.print_sides_mode || 'single';
    const sheetsPerItem = usePagesMultiplier
      ? computeMultipageSheetsPerItem(effectivePages, itemsPerSheet, sidesMode)
      : sidesMode === 'duplex' || sidesMode === 'duplex_bw_back'
        ? Math.max(1, Math.ceil(effectivePages / 2))
        : Math.max(1, effectivePages);
    // Листов к списанию: многостраничные — quantity * листов_на_экземпляр; листовые — ceil(quantity / вместимость_на_лист)
    // Для рулонной печати: пог. м = (длина_изделия_м) × quantity
    const sheetsNeeded = usePagesMultiplier
      ? Math.max(1, quantity * sheetsPerItem)
      : Math.ceil(quantity / itemsPerSheet);
    // Длина в направлении подачи: меньшая сторона (594×420 → 0.42 м, т.к. 420 мм вдоль рулона)
    const metersPerItem = isRollMeterage ? Math.min(layoutTrim.width, layoutTrim.height) / 1000 : 0;
    const metersNeeded = isRollMeterage ? metersPerItem * quantity : 0;
    const rollMaterialLayout =
      isRollWideM2Mode && (materialSheetMm?.width ?? 0) > 0
        ? computeOptimizedRollFeedMeters({
            rollWidthMm: materialSheetMm!.width,
            trimMm: layoutTrim,
            bleedMm: resolvedBleedMm,
            quantity,
            margins: {
              edgeMm:
                customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
                  ? Number(customMarginMm)
                  : 0,
              gapMm:
                customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
                  ? Number(customGapMm)
                  : 0,
            },
          })
        : null;
    const rollWideMetersNeeded = isRollWideM2Mode ? rollMaterialLayout?.feedMeters ?? 0 : 0;
    const plotterRollActive =
      effectivePlotterConfig?.enabled === true && effectivePlotterConfig.mode === 'roll';
    // Плоттер и плёнка тянут один и тот же прокат: поля и зазор рулона, сколько штук встаёт поперёк.
    const plotterRollRunLayout =
      plotterRollActive && (materialSheetMm?.width ?? 0) > 0
        ? computeOptimizedRollFeedMeters({
            rollWidthMm: materialSheetMm!.width,
            trimMm: layoutTrim,
            bleedMm: resolvedBleedMm,
            quantity,
            margins: resolvePlotterMargins('roll', customMarginMm, customGapMm),
          })
        : null;
    const activeRollLayout = plotterRollRunLayout ?? rollMaterialLayout;
    const fittedRollMeters =
      plotterRollRunLayout?.feedMeters && plotterRollRunLayout.feedMeters > 0
        ? plotterRollRunLayout.feedMeters
        : rollWideMetersNeeded;
    // Раскладка по ширине важнее формулы «короткая сторона × тираж»: иначе 105 мм на рулоне 630 мм
    // списываются как один ряд, хотя поперёк встаёт несколько штук.
    const materialMetersNeeded =
      fittedRollMeters > 0 && (plotterRollActive || isRollWideM2Mode)
        ? fittedRollMeters
        : isRollMeterage
          ? metersNeeded
          : 0;
    const materialMetersPerItem =
      quantity > 0 && materialMetersNeeded > 0 ? materialMetersNeeded / quantity : 0;
    const isMaterialMeterBased = materialMetersNeeded > 0 && (isRollMeterage || isRollWideM2Mode);
    // После e5b5f6e6 печать принимает размер по ширине принтера, а материал — по sheet_width.
    // Если раскладка на рулон не строится, нельзя падать в sheetsNeeded: это 1×sheet_price вместо пог. м
    // (недосписание склада + занижение материала при заказе, который физически не влезает в рулон).
    if (isRollWideM2Mode && normalizedConfig.material_id && !isMaterialMeterBased) {
      const rollW = materialSheetMm?.width ?? 0;
      const err: any = new Error(
        rollW > 0
          ? `Размер ${layoutTrim.width}×${layoutTrim.height} мм не помещается на рулон материала шириной ${rollW} мм. Выберите другой материал или уменьшите обрез.`
          : 'Для ШФП рулона у материала не задана ширина (sheet_width). Укажите ширину рулона на карточке материала.',
      );
      err.status = 400;
      throw err;
    }
    const totalM2Needed = isRollWideM2Mode
      ? (Math.max(0, Number(layoutTrim.width)) * Math.max(0, Number(layoutTrim.height)) / 1_000_000) * quantity
      : 0;
    const effectivePrintQuantity = isRollMeterage ? metersNeeded : sheetsNeeded;
    const effectiveMaterialQuantity = isMaterialMeterBased ? materialMetersNeeded : effectivePrintQuantity;
    if (isRollWideM2Mode && rollMaterialLayout) {
      logger.info('Расход материала ШФП рулон (пог. м)', {
        material_id: normalizedConfig.material_id,
        rollWidthMm: materialSheetMm?.width,
        orientation: rollMaterialLayout.orientation,
        cols: rollMaterialLayout.cols,
        rowsFeed: rollMaterialLayout.rowsFeed,
        feedMeters: rollMaterialLayout.feedMeters,
        metersPerItem: rollMaterialLayout.metersPerItem,
        totalAreaM2: rollMaterialLayout.totalAreaM2,
      });
    }
    /** В шаблоне unit_price — за одно поле раскладки (A4 на SRA3); за физический лист = unit × itemsPerSheet */
    const multipagePrintUnits = usePagesMultiplier
      ? computeMultipagePrintUnits(effectivePrintQuantity, itemsPerSheet)
      : quantity;

    const separateCoverForTier =
      usePagesMultiplier &&
      pageSplit.coverMode === 'separate' &&
      pageSplit.coverPages > 0 &&
      Boolean(multiPageStructure?.cover);
    const coverSidesForTier =
      (normalizedConfig as { cover_print_sides_mode?: string }).cover_print_sides_mode ||
      multiPageStructure?.cover?.print?.sides_mode ||
      sidesMode;
    const coverSheetRule: CoverSheetRule = resolveCoverSheetRule(multiPageStructure);
    const coverPrintUnitsFor = (qty: number, sides: string): number =>
      computeMultipageCoverPrintUnits({
        quantity: qty,
        coverPages: pageSplit.coverPages,
        itemsPerSheet,
        sidesMode: sides,
        rule: coverSheetRule,
      });
    const coverPrintUnits = separateCoverForTier ? coverPrintUnitsFor(quantity, coverSidesForTier) : 0;
    // Блок без печати — только у режима «листы блока». Иначе sticky printed:false после снятия
    // галочки use_sheets обнулял печать обычного multi_page (CRM при этом снова показывает селекторы).
    const blockUnprinted =
      usePagesMultiplier &&
      usesSheetBlock(multiPageStructure) &&
      multiPageStructure?.innerBlock?.printed === false;
    const tierUnitsWithCover = (blockUnits: number, coverUnits: number): number => {
      if (coverUnits <= 0) return blockUnits;
      return blockUnprinted ? coverUnits : blockUnits + coverUnits;
    };
    /** Суммарный объём печати на одном прогоне (блок + обложка) — для выбора tier. */
    const multipageTierPrintUnits = usePagesMultiplier
      ? tierUnitsWithCover(multipagePrintUnits, coverPrintUnits)
      : multipagePrintUnits;

    const isDuplexModeSelected =
      normalizedConfig.print_sides_mode === 'duplex' || normalizedConfig.print_sides_mode === 'duplex_bw_back';
    const duplexAsSingleX2 = simplifiedConfig.duplex_as_single_x2 === true;
    // Для биллинга: если включено правило, оцениваем duplex как (single) ×2.
    // Важно: effectivePrintQuantity/sheetsNeeded не меняем, чтобы списание материалов оставалось фактическим.
    const pricingSidesMode = duplexAsSingleX2 && isDuplexModeSelected ? 'single' : normalizedConfig.print_sides_mode;
    const billingModeMultiplier = duplexAsSingleX2 && isDuplexModeSelected ? 2 : 1;

    // 4. Рассчитываем цену печати
    let printPrice = 0;
    let printDetails: SimplifiedPricingResult['printDetails'] | undefined;
    let uvPrintDetails: UvFlatbedPricingResult | undefined;
    let rollWideM2Details: RollWideM2PricingResult | undefined;

    if (blockUnprinted) {
      logger.info('Блок без печати: цена печати блока не считается', { productId });
    } else if (isUvFlatbedMode) {
      const techCode = String(normalizedConfig.print_technology || 'uv').trim().toLowerCase() || 'uv';
      normalizedConfig.print_technology = techCode;
      const uvInput = (normalizedConfig as { uv_print?: UvPrintConfiguration }).uv_print;
      uvPrintDetails = await UvFlatbedPricingService.calculate({
        technologyCode: techCode,
        trimWidthMm: layoutTrim.width,
        trimHeightMm: layoutTrim.height,
        quantity,
        uvPrint: uvInput ?? {},
      });
      printPrice = uvPrintDetails.printPrice;
      printDetails = {
        tier: {
          min_qty: 1,
          max_qty: undefined,
          price: quantity > 0 ? printPrice / quantity : printPrice,
        },
        priceForQuantity: printPrice,
      };
      logger.info('Цена УФ-печати (м²)', {
        printPrice,
        pieceAreaM2: uvPrintDetails.pieceAreaM2,
        totalM2: uvPrintDetails.totalM2,
        layers: uvPrintDetails.layers.length,
      });
    } else if (isRollWideM2TemplateMode && normalizedConfig.print_technology) {
      if (!isRollWideM2Enabled()) {
        const err: any = new Error(
          'Профиль roll_wide_m2 отключён feature-flag FEATURE_ROLL_WIDE_M2. Обратитесь к администратору.',
        );
        err.status = 403;
        throw err;
      }
      if (!isRollWideM2Mode || !rollWideM2Rates) {
        throw await RollWideM2PricingService.buildMissingRatesError(normalizedConfig.print_technology);
      }
      normalizedConfig.print_color_mode = (normalizedConfig.print_color_mode ?? 'color') as 'color' | 'bw';
      normalizedConfig.print_sides_mode = (normalizedConfig.print_sides_mode ?? 'single') as
        | 'single'
        | 'duplex'
        | 'duplex_bw_back';
      rollWideM2Details = await RollWideM2PricingService.calculate({
        technologyCode: normalizedConfig.print_technology,
        trimWidthMm: layoutTrim.width,
        trimHeightMm: layoutTrim.height,
        quantity,
        colorMode: normalizedConfig.print_color_mode,
      });
      printPrice = rollWideM2Details.printPrice;
      printDetails = {
        tier: {
          min_qty: 1,
          max_qty: undefined,
          price: quantity > 0 ? printPrice / quantity : printPrice,
        },
        priceForQuantity: printPrice,
      };
      logger.info('Цена ШФП рулон (м²)', {
        printPrice,
        technology: normalizedConfig.print_technology,
        totalM2: rollWideM2Details.totalM2,
        ratePerM2: rollWideM2Details.ratePerM2,
        minChargeApplied: rollWideM2Details.minChargeApplied,
      });
    } else if (normalizedConfig.print_technology && normalizedConfig.print_color_mode && normalizedConfig.print_sides_mode) {
      const techNorm = (s: string) => (s ?? '').trim().toLowerCase();
      const printPriceConfig = selectedSize.print_prices.find(p =>
        techNorm(p.technology_code) === techNorm(normalizedConfig.print_technology!) &&
        (p.color_mode ?? '').toLowerCase() === (normalizedConfig.print_color_mode ?? '').toLowerCase() &&
        (p.sides_mode ?? '').toLowerCase() === (pricingSidesMode ?? '').toLowerCase()
      );

      logger.info('Расчет цены печати', {
        print_technology: normalizedConfig.print_technology,
        print_color_mode: normalizedConfig.print_color_mode,
        print_sides_mode: normalizedConfig.print_sides_mode,
        pricing_sides_mode: pricingSidesMode,
        duplex_as_single_x2: duplexAsSingleX2,
        billing_mode_multiplier: billingModeMultiplier,
        foundConfig: !!printPriceConfig,
        tiersCount: printPriceConfig?.tiers?.length || 0,
        isRollPrint,
      });

      // Сначала — цены из шаблона продукта (simplified.print_prices), в том числе для рулонных технологий.
      // Раньше при counter_unit=meters ветка рулона шла раньше и полностью игнорировала шаблон.
      let resolvedFromTemplate = false;
      if (printPriceConfig?.tiers?.length) {
        // Листовые ступени — min_sheets × itemsPerSheet. Ищем по полным листам, иначе
        // 107 шт. при 54 шт/лист остаются на тарифе 1 листа, а 108 шт. проваливают цену.
        const billingItemsPerSheet = customTrimActive ? printTariffItemsPerSheet : itemsPerSheet;
        const sheetTierQuantity = customTrimActive
          ? Math.max(1, sheetsNeeded) * Math.max(1, billingItemsPerSheet)
          : sheetLayoutPrintTierQuantity(quantity, itemsPerSheet);
        const fixedUnitPrices = simplifiedConfig.fixed_unit_prices === true;
        // fixed_unit_prices: ступени — цена готовой штуки по размеру; не брать Σ корзины.
        const tierQuantity = resolveTemplatePrintTierQuantity({
          fixedUnitPrices,
          quantity,
          tierSheetsOverride,
          usePagesMultiplier,
          multipageTierPrintUnits,
          isRollPrint,
          isMaterialMeterBased,
          sheetTierQuantity,
        });
        const tier = this.findTierForQuantity(printPriceConfig.tiers, tierQuantity);
        const priceForTier = tier ? this.getPriceForQuantityTier(tier) : 0;
        if (priceForTier > 0) {
          const pricePerSheet = priceForTier * billingItemsPerSheet;
          const discreteSheetTotal = sheetsNeeded * pricePerSheet;
          // Холст и т.п. на sol_m: isRollPrint/isMaterialMeterBased иначе гасят сглаживание,
          // хотя ступени шаблона — штучные (миграция canvas stretcher).
          const smoothedTotal =
            simplifiedConfig.sheet_print_smoothing !== false &&
            !usePagesMultiplier &&
            (fixedUnitPrices || (!isRollPrint && !isMaterialMeterBased))
              ? smoothedSheetPrintTotal(
                  fixedUnitPrices ? quantity : sheetsNeeded,
                  printPriceConfig.tiers,
                  fixedUnitPrices ? 1 : billingItemsPerSheet,
                )
              : null;
          const basePrintPrice = usePagesMultiplier
            ? priceForTier * multipagePrintUnits
            : fixedUnitPrices
              ? (smoothedTotal ?? quantity * priceForTier)
              : (smoothedTotal ?? discreteSheetTotal);
          printPrice = basePrintPrice * billingModeMultiplier;
          printDetails = {
            tier: { min_qty: 1, max_qty: undefined, price: priceForTier },
            priceForQuantity: printPrice,
          };
          resolvedFromTemplate = true;
          logger.info('Цена печати по шаблону продукта (print_prices)', {
            priceForTier,
            quantity,
            tierQuantity,
            sheetsNeeded,
            pricePerSheet,
            pages: effectivePages,
            sheetsPerItem,
            effectivePrintQuantity,
            multipagePrintUnits,
            coverPrintUnits,
            multipageTierPrintUnits,
            basePrintPrice,
            billingModeMultiplier,
            printPrice,
            isRollPrint,
          });
        } else if (tier) {
          logger.warn('Цена печати в шаблоне равна 0', { quantity });
        } else {
          logger.warn('Не найден диапазон для печати в шаблоне', { quantity, tiers: printPriceConfig.tiers });
        }
      }

      // Fallback: рулон — централизованные ставки за пог. м (если в шаблоне нет применимой цены)
      if (!resolvedFromTemplate && isRollPrint && centralPriceForRoll) {
        const widthMeters = Math.max(layoutTrim.width, layoutTrim.height) / 1000;
        const isColor = normalizedConfig.print_color_mode === 'color';
        const perMeter = isColor ? centralPriceForRoll.price_color_per_meter : centralPriceForRoll.price_bw_per_meter;
        if (perMeter != null && perMeter > 0) {
          const unitPricePerMeter = perMeter * widthMeters;
          printPrice = unitPricePerMeter * metersNeeded;
          const pricePerItem = metersNeeded > 0 ? printPrice / quantity : 0;
          printDetails = {
            tier: { min_qty: 1, max_qty: undefined, price: pricePerItem },
            priceForQuantity: printPrice,
          };
          logger.info('Цена печати (рулонная, пог. м — из централизованных цен принтера)', {
            technology: normalizedConfig.print_technology,
            widthMeters,
            metersNeeded,
            perMeter,
            unitPricePerMeter,
            printPrice,
          });
        } else {
          logger.warn('Цена за пог. м не указана для рулонной технологии', {
            technology: normalizedConfig.print_technology,
            isColor,
          });
        }
      } else if (!resolvedFromTemplate && !isRollPrint) {
        if (!printPriceConfig) {
          logger.warn('Не найдена конфигурация печати', {
            available: selectedSize.print_prices.map(p => ({
              tech: p.technology_code,
              color: p.color_mode,
              sides: p.sides_mode
            }))
          });
        }
      }
    }
    
    // 5. Рассчитываем цену материала (берём со склада — sheet_price_single, без диапазонов)
    // Можно отключить через simplified.include_material_cost = false
    let materialPrice = 0;
    let materialDetails: SimplifiedPricingResult['materialDetails'] | undefined;

    const includeMaterialCost = simplifiedConfig.include_material_cost !== false;
    if (!includeMaterialCost) {
      logger.info('Стоимость материалов отключена в шаблоне (include_material_cost=false)', { productId });
    }

    if (includeMaterialCost && normalizedConfig.material_id) {
      const isAllowed =
        effectiveAllowedMaterialIds.length === 0
          ? true
          : effectiveAllowedMaterialIds.includes(normalizedConfig.material_id);
      if (!isAllowed) {
        logger.warn('Материал не в списке разрешённых для размера', { material_id: normalizedConfig.material_id });
      } else {
        const material = await db.get<{ sheet_price_single: number | null }>(
          `SELECT sheet_price_single FROM materials WHERE id = ? AND is_active = 1`,
          [normalizedConfig.material_id]
        );
        const pricePerMaterialUnit = material?.sheet_price_single ?? 0;
        const baseMaterialPrice = effectiveMaterialQuantity * pricePerMaterialUnit;
        materialPrice = baseMaterialPrice * billingModeMultiplier;
        materialDetails = {
          tier: { min_qty: 1, max_qty: undefined, price: pricePerMaterialUnit },
          priceForQuantity: materialPrice,
        };
        logger.info('Цена материала со склада', {
          material_id: normalizedConfig.material_id,
          unit: isMaterialMeterBased ? 'meter' : 'sheet',
          pricePerMaterialUnit,
          effectiveMaterialQuantity,
          baseMaterialPrice,
          billingModeMultiplier,
          materialPrice,
        });
      }
    }

    // Материал-основа (заготовка): футболка, кружка — 1 шт на изделие, цена за штуку.
    // Список заготовок у размера делает выбор обязательным: пустой запрос не обнуляет стойку.
    let baseMaterialPrice = 0;
    let selectedBaseMaterialName: string | undefined;
    let baseMaterialDetails: SimplifiedPricingResult['baseMaterialDetails'];
    if (includeMaterialCost) {
      const requiredBaseId = resolveRequiredBaseMaterialId(
        selectedSize.allowed_base_material_ids,
        normalizedConfig.base_material_id,
        (typeConfig as { initial?: { base_material_id?: number } } | null)?.initial?.base_material_id
          ?? (simplifiedConfig as { initial?: { base_material_id?: number } }).initial?.base_material_id,
      );
      if (requiredBaseId != null) normalizedConfig.base_material_id = requiredBaseId;
    }
    if (includeMaterialCost && normalizedConfig.base_material_id) {
      const allowedBase = (selectedSize.allowed_base_material_ids ?? []).map((id) => Number(id));
      const isAllowed = allowedBase.length === 0 || allowedBase.includes(Number(normalizedConfig.base_material_id));
      if (!isAllowed) {
        logger.warn('Материал-основа не в списке разрешённых для размера', { base_material_id: normalizedConfig.base_material_id });
      } else {
        const baseMat = await db.get<{ name: string; sheet_price_single: number | null; unit?: string | null }>(
          `SELECT name, sheet_price_single, unit FROM materials WHERE id = ? AND is_active = 1`,
          [normalizedConfig.base_material_id]
        );
        if (baseMat) {
          selectedBaseMaterialName = baseMat.name;
          const pricePerItem = baseMat.sheet_price_single ?? 0;
          baseMaterialPrice = pricePerItem * quantity;
          materialPrice += baseMaterialPrice;
          baseMaterialDetails = {
            tier: { min_qty: 1, max_qty: undefined, price: pricePerItem },
            priceForQuantity: baseMaterialPrice,
          };
          logger.info('Цена материала-основы (заготовка)', {
            base_material_id: normalizedConfig.base_material_id,
            material_name: baseMat.name,
            pricePerItem,
            quantity,
            baseMaterialPrice,
          });
        } else {
          logger.warn('Материал-основа не найден', { base_material_id: normalizedConfig.base_material_id });
        }
      }
    }
    
    // 6. Рассчитываем цену отделки
    //  Раньше брали цены из selectedSize.finishing[].tiers (локальные цены в шаблоне продукта)
    //  Теперь всегда берём цены из централизованной системы услуг (service_volume_prices / post_processing_services),
    //    а в simplified-конфиге используем только ссылки на service_id и конфиг units_per_item/price_unit.
    const pricingWarnings: string[] = [];
    if (resolvedMaterialPrint?.warnings.length) {
      pricingWarnings.push(...resolvedMaterialPrint.warnings);
    }
    let finishingPrice = 0;
    const finishingDetails: SimplifiedPricingResult['finishingDetails'] = [];
    let serviceTiersMap: Map<string, SimplifiedQtyTier[]> = new Map();
    let serviceTypesMap: Map<number, string> = new Map();
    let servicePriceUnitMap: Map<number, string> = new Map();
    let serviceLimitsMap: Map<number, { min?: number; max?: number }> = new Map();
    let serviceMeterBasisMap: Map<number, 'knife_path' | 'feed'> = new Map();
    let serviceConsumptionModeMap: Map<number, 'fixed' | 'roll_feed'> = new Map();
    let variantConsumptionModeMap: Map<number, 'fixed' | 'roll_feed'> = new Map();
    const variantParamsById = new Map<number, Record<string, unknown>>();
    const variantNamesById = new Map<number, string>();
    let variantMeterBasisMap: Map<number, 'knife_path' | 'feed'> = new Map();
    let variantPriceUnitMap: Map<number, string> = new Map();
    /** finKey → ширина рулона мм (для per_m2) */
    const finishingRollWidthMmMap = new Map<string, number>();

    // Источник finishing: приоритет у configuration.finishing (выбор пользователя), иначе — selectedSize.finishing (из шаблона размера)
    // При fallback берём услуги с is_required в шаблоне размера и связи «обязательная / по умолчанию».
    let finishingToUse: Array<{
      service_id: number;
      variant_id?: number;
      price_unit?: string;
      units_per_item?: number;
      quantity_scope?: FinishingQuantityScope;
    }>;
    const hasExplicitFinishing = Array.isArray(normalizedConfig.finishing);
    if (hasExplicitFinishing) {
      finishingToUse = normalizedConfig.finishing;
    } else if (Array.isArray(selectedSize.finishing) && selectedSize.finishing.length > 0) {
      const sizeFinishing = selectedSize.finishing;
      const cols = await getTableColumns('product_operations_link');
      const hasIsDefault = cols.has('is_default');
      if (hasIsDefault) {
        const serviceIds = sizeFinishing.map((f: any) => Number(f?.service_id)).filter((id: number) => Number.isFinite(id));
        if (serviceIds.length > 0) {
          const allowed = (await db.all(
            `SELECT operation_id FROM product_operations_link 
             WHERE product_id = ? AND operation_id IN (${serviceIds.map(() => '?').join(',')}) 
             AND (is_required = 1 OR is_default = 1)`,
            [productId, ...serviceIds]
          )) as Array<{ operation_id: number }>;
          const allowedIds = new Set(allowed.map((r) => Number(r.operation_id)));
          finishingToUse = sizeFinishing.filter(
            (f: any) => isTemplateFinishingRequired(f) || allowedIds.has(Number(f?.service_id)),
          );
        } else {
          finishingToUse = [];
        }
      } else {
        finishingToUse = sizeFinishing;
      }
    } else {
      finishingToUse = [];
    }

    // Клиент (CRM/сайт) часто шлёт finishing: [{ service_id, variant_id }] без units_per_item —
    // тогда берём норму «на изделие» из шаблона размера (как в админке продукта).
    if (
      normalizedConfig.finishing &&
      normalizedConfig.finishing.length > 0 &&
      finishingToUse.length > 0 &&
      Array.isArray(selectedSize.finishing) &&
      selectedSize.finishing.length > 0
    ) {
      const tmplByKey = new Map<string, { units_per_item?: number; quantity_scope?: unknown }>();
      for (const t of selectedSize.finishing) {
        const sid = Number((t as any).service_id);
        if (!Number.isFinite(sid)) continue;
        const rawVid = (t as any).variant_id;
        const vid =
          rawVid != null && rawVid !== '' && Number.isFinite(Number(rawVid)) ? Number(rawVid) : undefined;
        const row = t as { units_per_item?: number; quantity_scope?: unknown };
        if (vid != null) tmplByKey.set(`${sid}:${vid}`, row);
        if (!tmplByKey.has(String(sid))) tmplByKey.set(String(sid), row);
      }
      finishingToUse = finishingToUse.map((f) => {
        const sid = Number(f.service_id);
        const rawVid = (f as any).variant_id;
        const vid =
          rawVid != null && rawVid !== '' && Number.isFinite(Number(rawVid)) ? Number(rawVid) : undefined;
        const k = vid != null ? `${sid}:${vid}` : String(sid);
        const tmpl = tmplByKey.get(k) ?? tmplByKey.get(String(sid));
        let next: {
          service_id: number;
          variant_id?: number;
          price_unit?: string;
          units_per_item?: number;
          quantity_scope?: FinishingQuantityScope;
        } = {
          ...f,
        };
        const raw = f.units_per_item;
        const missingUnits =
          raw === undefined || raw === null || (typeof raw === 'string' && String(raw).trim() === '');
        if (missingUnits && tmpl?.units_per_item != null) {
          const u = Number(tmpl.units_per_item);
          if (Number.isFinite(u) && u > 0) next.units_per_item = u;
        }
        const quantityScope = readFinishingQuantityScope(tmpl?.quantity_scope);
        if (quantityScope) next.quantity_scope = quantityScope;
        // price_unit не подмешиваем из шаблона: источник истины — карточка услуги (БД), иначе старый per_item в шаблоне ломает per_sheet.
        return next;
      });
    }

    // Обязательная услуга размера всегда в расчёте, с количеством из шаблона, даже если клиент её снял или прислал другое число.
    finishingToUse = enforceRequiredFinishing(
      finishingToUse,
      Array.isArray(selectedSize.finishing) ? selectedSize.finishing : [],
    );

    // binding_service_id с клиента на листовом продукте раньше вырезал ту же услугу из finishing
    // без вызова BindingPricingService → обязательная отделка становилась бесплатной.
    const resolvedBinding = resolveConfiguredBindingInput({
      usePagesMultiplier,
      templateBinding: multiPageStructure?.binding ?? null,
      clientBindingServiceId: (configuration as any).binding_service_id,
      clientBindingVariantId: (configuration as any).binding_variant_id,
      clientBindingUnitsPerItem: (configuration as any).binding_units_per_item,
    });
    let configuredBindingServiceId = resolvedBinding.serviceId ?? 0;
    const configuredBindingVariantId = resolvedBinding.variantId;
    const configuredBindingUnits = resolvedBinding.unitsPerItem;
    let hasConfiguredBinding = configuredBindingServiceId > 0;

    if (hasConfiguredBinding) {
      const bindService = await db.get<{
        id: number;
        operation_type?: string | null;
        is_active?: number | null;
      }>(
        `SELECT id, operation_type, is_active FROM post_processing_services WHERE id = ?`,
        [configuredBindingServiceId],
      );
      if (!bindService) {
        const err: any = new Error('Переплёт не найден');
        err.status = 400;
        throw err;
      }
      if (String(bindService.operation_type || '').toLowerCase() !== 'bind') {
        logger.warn('binding_service_id проигнорирован: услуга не является переплётом', {
          productId,
          serviceId: configuredBindingServiceId,
          operation_type: bindService.operation_type ?? null,
        });
        configuredBindingServiceId = 0;
        hasConfiguredBinding = false;
      } else if (Number(bindService.is_active) === 0) {
        const err: any = new Error('Переплёт выключен');
        err.status = 400;
        throw err;
      }
    }

    const coverAcceptsLamination =
      usePagesMultiplier &&
      multiPageStructure?.cover?.mode === 'separate' &&
      multiPageStructure?.coverChoice !== 'ready';
    const templateCoverLamination = coverAcceptsLamination
      ? multiPageStructure?.cover?.lamination
      : undefined;
    const requestedCoverLamRaw = (configuration as { cover_lamination_service_id?: unknown }).cover_lamination_service_id;
    const requestChoosesCoverLamination =
      requestedCoverLamRaw !== undefined &&
      requestedCoverLamRaw !== null &&
      String(requestedCoverLamRaw).trim() !== '';
    const requestedCoverLamId = Number(requestedCoverLamRaw);
    const templateCoverLamId = Number(templateCoverLamination?.service_id);
    // Калькулятор присылает 0, когда плёнка не выбрана: шаблон тогда цену не добавляет.
    // Поле не пришло — старые клиенты по-прежнему берут услугу из шаблона.
    const coverLaminationServiceId = !coverAcceptsLamination
      ? 0
      : requestChoosesCoverLamination
        ? (Number.isFinite(requestedCoverLamId) && requestedCoverLamId > 0 ? requestedCoverLamId : 0)
        : (Number.isFinite(templateCoverLamId) && templateCoverLamId > 0 ? templateCoverLamId : 0);
    const requestedCoverLamVariant = Number(
      (configuration as { cover_lamination_variant_id?: unknown }).cover_lamination_variant_id,
    );
    const templateCoverLamVariant = Number(templateCoverLamination?.variant_id);
    const coverLaminationVariantId = requestChoosesCoverLamination
      ? requestedCoverLamVariant
      : templateCoverLamVariant;
    const hasCoverLamination = coverLaminationServiceId > 0;
    const coverLamIdsToDrop = new Set<number>();
    if (hasCoverLamination) coverLamIdsToDrop.add(coverLaminationServiceId);
    if (coverAcceptsLamination && Number.isFinite(templateCoverLamId) && templateCoverLamId > 0) {
      coverLamIdsToDrop.add(templateCoverLamId);
    }

    let effectiveFinishingToUse = [...finishingToUse];
    if (hasConfiguredBinding || coverLamIdsToDrop.size > 0) {
      // Переплёт — BindingPricingService. Плёнка обложки не считается на листы блока.
      effectiveFinishingToUse = effectiveFinishingToUse.filter((item) => {
        const sid = Number(item.service_id);
        if (hasConfiguredBinding && sid === configuredBindingServiceId) return false;
        if (coverLamIdsToDrop.has(sid)) return false;
        return true;
      });
    }

    const quoteConfiguredCoverLamination = async (qty: number): Promise<CoverLaminationQuote | null> => {
      if (!hasCoverLamination || pageSplit.coverPages < 1) return null;
      const coverSides =
        (normalizedConfig as { cover_print_sides_mode?: string }).cover_print_sides_mode ||
        multiPageStructure?.cover?.print?.sides_mode ||
        'single';
      const coverSheetsTotal = computeCoverSheetsTotal({
        rule: coverSheetRule,
        quantity: qty,
        coverPages: pageSplit.coverPages,
        itemsPerSheet,
        sidesMode: coverSides,
      });
      return quoteCoverLamination(db, {
        serviceId: coverLaminationServiceId,
        ...(Number.isFinite(coverLaminationVariantId) && coverLaminationVariantId > 0
          ? { variantId: coverLaminationVariantId }
          : {}),
        orderQuantity: qty,
        coverSheetsTotal,
        trimMm: {
          width: Number(selectedSize.width_mm) || 0,
          height: Number(selectedSize.height_mm) || 0,
        },
        bleedMm: resolvedBleedMm,
        margins: {
          edgeMm:
            customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
              ? Number(customMarginMm)
              : 0,
          gapMm:
            customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
              ? Number(customGapMm)
              : 0,
        },
      });
    };

    if (
      usePagesMultiplier &&
      hasConfiguredBinding &&
      Number.isFinite(pagesCount) &&
      pagesCount > 0
    ) {
      let bindingLabel: string | undefined;
      let variantParams: unknown = null;
      if (configuredBindingVariantId != null) {
        const variantRow = await db.get<{ variant_name: string; parameters: string | null }>(
          `SELECT variant_name, parameters FROM service_variants WHERE id = ? AND service_id = ? AND is_active = 1`,
          [configuredBindingVariantId, configuredBindingServiceId],
        );
        if (variantRow) {
          bindingLabel = variantRow.variant_name;
          if (variantRow.parameters) {
            try {
              variantParams = JSON.parse(variantRow.parameters);
            } catch {
              variantParams = null;
            }
          }
        }
      } else {
        const serviceRow = await db.get<{ name: string }>(
          `SELECT name FROM post_processing_services WHERE id = ?`,
          [configuredBindingServiceId],
        );
        bindingLabel = serviceRow?.name;
      }
      validateBindingPagesLimit(Math.floor(pagesCount), variantParams, bindingLabel);
    }

    // При fallback: исключаем операции с min_quantity > quantity (пользователь не выбирал их явно)
    const isFallbackFinishing = !(normalizedConfig.finishing && normalizedConfig.finishing.length > 0) && effectiveFinishingToUse.length > 0;
    if (isFallbackFinishing && effectiveFinishingToUse.length > 0) {
      const ids = [...new Set(effectiveFinishingToUse.map((f: any) => Number(f?.service_id)).filter((id: number) => Number.isFinite(id)))];
      if (ids.length > 0) {
        const limits = (await db.all(
          `SELECT id, min_quantity FROM post_processing_services WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids
        )) as Array<{ id: number; min_quantity?: number | null }>;
        const minByService = new Map(limits.map((r) => [Number(r.id), Number(r.min_quantity ?? 1)]));
        effectiveFinishingToUse = effectiveFinishingToUse.filter((f: any) => {
          const minQ = minByService.get(Number(f?.service_id)) ?? 1;
          return quantity >= minQ;
        });
      }
    }

    let knifePathMetersTotal = 0;
    let sheetPlotterSheetsNeeded = 0;
    let plotterTariffsBundle: PlotterCuttingTariffsBundleDTO | null = null;
    const plotterCfg = effectivePlotterConfig;
    if (plotterCfg?.enabled === true && plotterCfg.mode) {
      const rollAllow = plotterCfg.roll_allowed_material_ids;
      if (plotterCfg.mode === 'roll' && Array.isArray(rollAllow) && rollAllow.length > 0) {
        const mid = normalizedConfig.material_id;
        if (!mid || !rollAllow.includes(mid)) {
          const err: any = new Error(
            'Для рулонного плоттера выберите материал из списка, разрешённого для этого подтипа.'
          );
          err.status = 400;
          throw err;
        }
      }
      const margins = resolvePlotterMargins(plotterCfg.mode, customMarginMm, customGapMm);
      if (plotterCfg.mode === 'sheet') {
        let sw = materialSheetMm?.width ?? 0;
        let sh = materialSheetMm?.height ?? 0;
        if (sw <= 0 || sh <= 0) {
          sw = SHEET_PLOTTER_SRA3_MM.width;
          sh = SHEET_PLOTTER_SRA3_MM.height;
          pricingWarnings.push(
            'Плоттер (лист): у материала не задан формат листа — для раскладки принят SRA3 (320×450 мм).'
          );
        }
        const sheetLayout = computeKnifePathMetersSheet({
          sheetMm: { width: sw, height: sh },
          trimMm: layoutTrim,
          bleedMm: resolvedBleedMm,
          quantity,
          margins,
        });
        knifePathMetersTotal = sheetLayout.knifePathM;
        sheetPlotterSheetsNeeded = sheetLayout.sheetsNeeded ?? quantity;
        if (sheetLayout.fitsOnSheet === false) {
          pricingWarnings.push(
            'Плоттер (лист): изделие не помещается на лист. Листов к оплате столько же, сколько штук.'
          );
        }
      }

      plotterTariffsBundle = await PlotterCuttingTariffRepository.getBundle();

      const pushPlotterFin = (sid?: number) => {
        if (sid == null || !Number.isFinite(Number(sid))) return;
        const n = Number(sid);
        if (n <= 0 && !isPlotterCuttingSyntheticServiceId(n)) return;
        if (effectiveFinishingToUse.some((f) => Number(f.service_id) === n)) return;
        effectiveFinishingToUse.push({ service_id: n });
      };
      // Продукт берёт ставку резки и вместимость. Выборка и накатка остаются в отдельном калькуляторе.
      if (plotterCfg.mode === 'roll') pushPlotterFin(PLOTTER_FIN_ROLL);
      else pushPlotterFin(PLOTTER_FIN_SHEET);
    }

    // Рулонный тариф «за подачу» считает, сколько штук влезает на ширину выбранного материала.
    // У синтетической услуги резки своего рулона нет — без этого fallback берёт длинную сторону × тираж.
    const plotterRollFeedMetersFor = (q: number): number | null =>
      productPlotterRollFeedMeters({
        rollWidthMm: materialSheetMm?.width,
        trimMm: layoutTrim,
        bleedMm: resolvedBleedMm,
        quantity: q,
        cutMarginMm: customMarginMm,
        cutGapMm: customGapMm,
      });

    effectiveFinishingToUse = effectiveFinishingToUse.filter((f) => {
      const n = Number(f?.service_id);
      return n !== PLOTTER_FIN_WEEDING && n !== PLOTTER_FIN_MOUNTING;
    });

    const pieceCutAreaTrimM2 =
      layoutTrim.width > 0 && layoutTrim.height > 0
        ? (layoutTrim.width * layoutTrim.height) / 1_000_000
        : 0;
    const plotterTierVolumeCtx =
      plotterTariffsBundle != null
        ? {
            roll: {
              volumeTierBasis: plotterTariffsBundle.roll.volume_tier_basis ?? null,
              meterBasis: plotterTariffsBundle.roll.meter_basis,
            },
            sheet: {
              volumeTierBasis: plotterTariffsBundle.sheet.volume_tier_basis ?? null,
              meterBasis: plotterTariffsBundle.sheet.meter_basis,
            },
            pieceCutAreaTrimM2,
          }
        : undefined;

    if (effectiveFinishingToUse.length > 0) {
      logger.info('[SimplifiedPricingService] Используем finishing', {
        productId,
        quantity,
        finishing: effectiveFinishingToUse,
        source: normalizedConfig.finishing?.length ? 'configuration' : 'selectedSize',
      });
      const uniqueServiceIds = Array.from(
        new Set(
          effectiveFinishingToUse
            .map(f => f.service_id)
            .filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
        )
      );
      
      logger.info('[SimplifiedPricingService] Уникальные service_id для finishing', {
        productId,
        uniqueServiceIds,
      });

      if (uniqueServiceIds.length > 0) {
        const synthPlotterIds = uniqueServiceIds.filter((id) => isPlotterCuttingSyntheticServiceId(id));
        const normalServiceIds = uniqueServiceIds.filter((id) => !isPlotterCuttingSyntheticServiceId(id));
        const serviceCols = await getTableColumns('post_processing_services');
        const hasServiceConsumptionMode = serviceCols.has('consumption_mode');
        const hasServiceMeterBasis = serviceCols.has('meter_basis');
        const serviceConsumptionSel = hasServiceConsumptionMode ? ', consumption_mode' : '';
        const serviceMeterBasisSel = hasServiceMeterBasis ? ', meter_basis' : '';

        const services =
          normalServiceIds.length > 0
            ? await db.all<
                Array<{
                  id: number;
                  name: string;
                  operation_type: string | null;
                  price_unit: string | null;
                  min_quantity?: number | null;
                  max_quantity?: number | null;
                  parameters?: string | null;
                  consumption_mode?: string | null;
                  meter_basis?: string | null;
                }>
              >(
                `SELECT id, name, operation_type, price_unit, min_quantity, max_quantity, parameters${serviceConsumptionSel}${serviceMeterBasisSel}
                 FROM post_processing_services
                 WHERE id IN (${normalServiceIds.map(() => '?').join(',')})`,
                normalServiceIds
              )
            : [];

        const serviceNamesMap = new Map<number, string>(services.map((s) => [s.id, s.name]));
        serviceTypesMap = new Map(services.map((s) => [s.id, s.operation_type || '']));
        servicePriceUnitMap = new Map(services.map((s) => [s.id, (s.price_unit || 'per_item').toLowerCase()]));
        serviceLimitsMap = new Map(
          services.map((s) => [s.id, { min: s.min_quantity ?? 1, max: s.max_quantity ?? undefined }])
        );
        serviceMeterBasisMap = new Map<number, 'knife_path' | 'feed'>(
          services.map((s): [number, 'knife_path' | 'feed'] => [
            s.id,
            hasServiceMeterBasis
              ? normalizeMeterBasis(s.meter_basis, parseServiceMeterBasis(s.parameters ?? null))
              : parseServiceMeterBasis(s.parameters ?? null),
          ])
        );
        serviceConsumptionModeMap = new Map<number, 'fixed' | 'roll_feed'>(
          services.map((s): [number, 'fixed' | 'roll_feed'] => {
            const fallback = defaultRollFeedForPriceUnit(s.price_unit, s.operation_type)
              ? 'roll_feed'
              : 'fixed';
            return [s.id, normalizeConsumptionMode(s.consumption_mode, fallback)];
          })
        );

        // Загружаем тарифы из service_volume_prices / service_variant_prices через репозиторий
        serviceTiersMap = new Map<string, SimplifiedQtyTier[]>();

        if (synthPlotterIds.length > 0) {
          const bundle = plotterTariffsBundle ?? (await PlotterCuttingTariffRepository.getBundle());
          for (const sid of synthPlotterIds) {
            if (sid === PLOTTER_FIN_ROLL || sid === PLOTTER_FIN_SHEET) {
              const mode = sid === PLOTTER_FIN_ROLL ? 'roll' : 'sheet';
              const t = mode === 'roll' ? bundle.roll : bundle.sheet;
              serviceNamesMap.set(sid, t.label);
              serviceTypesMap.set(sid, 'plotter_cut');
              servicePriceUnitMap.set(sid, 'per_meter');
              serviceMeterBasisMap.set(sid, t.meter_basis === 'feed' ? 'feed' : 'knife_path');
              serviceConsumptionModeMap.set(sid, 'fixed');
              serviceLimitsMap.set(sid, {
                min: t.min_quantity ?? 1,
                max: t.max_quantity ?? undefined,
              });
              serviceTiersMap.set(String(sid), buildPlotterTiersFromDto(t));
              continue;
            }

            if (sid === PLOTTER_FIN_WEEDING || sid === PLOTTER_FIN_MOUNTING) {
              const roll = bundle.roll;
              const rawRows = sid === PLOTTER_FIN_WEEDING ? roll.weeding_tiers : roll.mounting_tiers;
              const legacy =
                sid === PLOTTER_FIN_WEEDING ? roll.weeding_price_per_item : roll.mounting_price_per_item;
              const title = sid === PLOTTER_FIN_WEEDING ? 'Выборка' : 'Накатка монтажной плёнки';
              serviceNamesMap.set(sid, title);
              serviceTypesMap.set(sid, 'plotter_cut');
              servicePriceUnitMap.set(sid, 'per_meter');
              serviceMeterBasisMap.set(sid, 'knife_path');
              serviceConsumptionModeMap.set(sid, 'fixed');
              serviceLimitsMap.set(sid, { min: 0, max: undefined });
              serviceTiersMap.set(
                String(sid),
                plotterRollFinItemTiersToSimplifiedQty(rawRows, legacy),
              );
            }
          }
        }

        for (const finConfig of effectiveFinishingToUse) {
          const serviceId = Number(finConfig.service_id);
          const rawVid = (finConfig as any).variant_id;
          const variantId =
            rawVid != null && rawVid !== '' && Number.isFinite(Number(rawVid)) ? Number(rawVid) : undefined;
          const mapKey = variantId ? `${serviceId}:${variantId}` : String(serviceId);

          // Пропускаем, если уже загрузили для этого ключа
          if (serviceTiersMap.has(mapKey)) continue;

          if (isPlotterCuttingSyntheticServiceId(serviceId)) continue;

          try {
            //  Если есть variantId, загружаем тарифы варианта, иначе базовые тарифы услуги
            let tiers =
              variantId != null
                ? await PricingServiceRepository.listServiceTiers(serviceId, variantId)
                : await PricingServiceRepository.listServiceTiers(serviceId);
            
            if (tiers && tiers.length > 0) {
              // Конвертируем ServiceVolumeTierDTO -> SimplifiedQtyTier с расчётом max_qty по следующему minQuantity
              const sorted = [...tiers].sort((a, b) => a.minQuantity - b.minQuantity);
              const simplifiedTiers: SimplifiedQtyTier[] = sorted.map((t, idx) => ({
                min_qty: t.minQuantity,
                max_qty: idx < sorted.length - 1 ? sorted[idx + 1].minQuantity - 1 : undefined,
                unit_price: t.rate,
              }));
              serviceTiersMap.set(mapKey, simplifiedTiers);
              logger.info('[SimplifiedPricingService] Загружены объёмные тарифы для услуги', {
                productId,
                serviceId,
                variantId,
                tiersCount: simplifiedTiers.length,
                tiers: simplifiedTiers,
              });
            } else {
              // Если нет объёмных тарифов, пробуем взять базовую цену услуги и сделать один бесконечный диапазон
              const baseService = await PricingServiceRepository.getServiceById(serviceId);
              if (baseService && baseService.rate > 0) {
                serviceTiersMap.set(mapKey, [{
                  min_qty: 1,
                  max_qty: undefined,
                  unit_price: baseService.rate,
                }]);
                logger.info('[SimplifiedPricingService] Используем базовую ставку услуги как единый диапазон', {
                  productId,
                  serviceId,
                  variantId,
                  rate: baseService.rate,
                });
              } else {
                logger.warn('[SimplifiedPricingService] Не найдены ни объёмные тарифы, ни базовая ставка для услуги', {
                  productId,
                  serviceId,
                  variantId,
                });
              }
            }
          } catch (error) {
            logger.warn('Не удалось загрузить тарифы услуги для упрощённого калькулятора', {
              productId,
              serviceId,
              variantId,
              error: (error as Error).message,
            });
          }
        }

        const selectedVariantIds = Array.from(
          new Set(
            effectiveFinishingToUse
              .map((item) => Number((item as any).variant_id))
              .filter((id) => Number.isFinite(id) && id > 0)
          )
        );
        if (selectedVariantIds.length > 0) {
          const variantCols = await getTableColumns('service_variants');
          const hasVariantConsumptionMode = variantCols.has('consumption_mode');
          const hasVariantMeterBasis = variantCols.has('meter_basis');
          const rows = await db.all<
            Array<{
              id: number;
              variant_name?: string | null;
              parameters?: string | null;
              consumption_mode?: string | null;
              meter_basis?: string | null;
            }>
          >(
            `SELECT id, variant_name, parameters${hasVariantConsumptionMode ? ', consumption_mode' : ''}${
              hasVariantMeterBasis ? ', meter_basis' : ''
            }
             FROM service_variants
             WHERE id IN (${selectedVariantIds.map(() => '?').join(',')})`,
            selectedVariantIds
          );
          for (const row of rows) {
            let params: Record<string, unknown> = {};
            if (row.parameters) {
              try {
                const parsed = JSON.parse(row.parameters);
                if (parsed && typeof parsed === 'object') params = parsed as Record<string, unknown>;
              } catch {
                params = {};
              }
            }
            const paramsConsumption = typeof params.consumption_mode === 'string' ? params.consumption_mode : undefined;
            const paramsMeterBasis = typeof params.meter_basis === 'string' ? params.meter_basis : undefined;
            const paramsPriceUnit = typeof params.price_unit === 'string' ? params.price_unit : undefined;
            variantParamsById.set(Number(row.id), params);
            if (row.variant_name?.trim()) variantNamesById.set(Number(row.id), row.variant_name.trim());
            const fallbackMeterBasis = parseServiceMeterBasis(row.parameters ?? null);
            variantConsumptionModeMap.set(
              row.id,
              normalizeConsumptionMode(row.consumption_mode ?? paramsConsumption ?? 'fixed', 'fixed')
            );
            variantMeterBasisMap.set(
              row.id,
              normalizeMeterBasis(row.meter_basis ?? paramsMeterBasis, fallbackMeterBasis)
            );
            if (paramsPriceUnit) {
              variantPriceUnitMap.set(row.id, normalizeFinishingPriceUnit(paramsPriceUnit));
            }
          }
          const missingParentIds = new Set<number>();
          for (const params of variantParamsById.values()) {
            const parentId = Number(params.parentVariantId);
            if (Number.isFinite(parentId) && parentId > 0 && !variantParamsById.has(parentId)) {
              missingParentIds.add(parentId);
            }
          }
          if (missingParentIds.size > 0) {
            const parentRows = await db.all<Array<{ id: number; parameters?: string | null }>>(
              `SELECT id, parameters FROM service_variants WHERE id IN (${[...missingParentIds].map(() => '?').join(',')})`,
              [...missingParentIds],
            );
            for (const row of parentRows) {
              let params: Record<string, unknown> = {};
              if (row.parameters) {
                try {
                  const parsed = JSON.parse(row.parameters);
                  if (parsed && typeof parsed === 'object') params = parsed as Record<string, unknown>;
                } catch {
                  params = {};
                }
              }
              variantParamsById.set(Number(row.id), params);
            }
          }
        }

        {
          const widthMap = await loadFinishingRollWidthMmMap(
            db,
            effectiveFinishingToUse,
            normalServiceIds
          );
          for (const [k, w] of widthMap) finishingRollWidthMmMap.set(k, w);
        }

        logger.info('[SimplifiedPricingService] Итоговая карта тарифов услуг для finishing', {
          productId,
          serviceIds: Array.from(serviceTiersMap.keys()),
        });

        for (const finConfig of effectiveFinishingToUse) {
          const rawVid = (finConfig as any).variant_id;
          const variantId =
            rawVid != null && rawVid !== '' && Number.isFinite(Number(rawVid)) ? Number(rawVid) : undefined;
          const mapKey = variantId ? `${finConfig.service_id}:${variantId}` : String(finConfig.service_id);
          const operationType = serviceTypesMap.get(finConfig.service_id) || '';
          const limits = serviceLimitsMap.get(finConfig.service_id);
          let priceUnitFromDb = this.resolveFinishingPriceUnit(
            finConfig.service_id,
            finConfig as { price_unit?: string },
            servicePriceUnitMap
          );
          if (variantId != null) {
            const variantPriceUnit = variantPriceUnitMap.get(variantId);
            if (variantPriceUnit) {
              priceUnitFromDb = normalizeFinishingPriceUnit(variantPriceUnit, priceUnitFromDb);
            }
          }
          const effectiveConsumptionMode =
            variantId != null
              ? variantConsumptionModeMap.get(variantId) ?? serviceConsumptionModeMap.get(finConfig.service_id) ?? 'fixed'
              : serviceConsumptionModeMap.get(finConfig.service_id) ?? 'fixed';

          // Операции с price_unit=per_sheet: считаем по листам печати (или пог. м для рулонной). До резки обрабатываем целые листы.
          const isPerSheetOp = priceUnitFromDb === 'per_sheet';
          const isPerMeterOp = priceUnitFromDb === 'per_meter';
          const meterBasis =
            variantId != null
              ? variantMeterBasisMap.get(variantId) ?? serviceMeterBasisMap.get(finConfig.service_id) ?? 'knife_path'
              : serviceMeterBasisMap.get(finConfig.service_id) ?? 'knife_path';
          // per_meter + feed: подача по ширине плёнки варианта. Резка рулона — по ширине материала печати.
          const sidEarly = Number(finConfig.service_id);
          const sheetBilledByCount = sidEarly === PLOTTER_FIN_SHEET && meterBasis === 'feed';
          let meterUnits = 0;
          if (isPerMeterOp) {
            if (sheetBilledByCount) {
              meterUnits = sheetPlotterSheetsNeeded;
            } else if (sidEarly === PLOTTER_FIN_ROLL && meterBasis === 'feed') {
              const laidFeed = plotterRollFeedMetersFor(quantity);
              if (laidFeed != null) {
                meterUnits = laidFeed;
              } else {
                const filmFeed = resolveWarehouseFeedMeters({
                  rollWidthMm: finishingRollWidthMmMap.get(mapKey) ?? null,
                  layout: {
                    trimMm: layoutTrim,
                    bleedMm: resolvedBleedMm,
                    quantity,
                    margins: {
                      edgeMm:
                        customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
                          ? Number(customMarginMm)
                          : 0,
                      gapMm:
                        customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
                          ? Number(customGapMm)
                          : 0,
                    },
                  },
                  fallbackMeters: materialMetersNeeded,
                  materialId: undefined,
                });
                meterUnits = filmFeed.feedMeters;
                pricingWarnings.push(
                  'Плоттер (рулон): не удалось разложить изделия по ширине рулона. Подача посчитана по длине изделия.'
                );
              }
            } else if (meterBasis === 'feed') {
              const filmFeed = resolveWarehouseFeedMeters({
                rollWidthMm: finishingRollWidthMmMap.get(mapKey) ?? null,
                layout: {
                  trimMm: layoutTrim,
                  bleedMm: resolvedBleedMm,
                  quantity,
                  margins: {
                    edgeMm:
                      customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
                        ? Number(customMarginMm)
                        : 0,
                    gapMm:
                      customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
                        ? Number(customGapMm)
                        : 0,
                  },
                },
                fallbackMeters: materialMetersNeeded,
                materialId: undefined,
              });
              meterUnits = filmFeed.feedMeters;
              if (filmFeed.warning) pricingWarnings.push(filmFeed.warning);
            } else {
              meterUnits = pieceCutAreaTrimM2 * quantity;
            }
          }
          const perSheetUnits = isPerSheetOp
            ? (isMaterialMeterBased ? materialMetersNeeded : sheetsNeeded)
            : 0;

          if (limits) {
            const minLimit = limits.min ?? 1;
            const maxLimit = limits.max;
            const checkQty = isPerSheetOp
              ? perSheetUnits
              : isPerMeterOp
                ? meterUnits
                : quantity;
            if (maxLimit !== undefined && checkQty > maxLimit) {
              const serviceName = serviceNamesMap.get(finConfig.service_id) || `Service #${finConfig.service_id}`;
              const unitLabel = isPerSheetOp
                ? (isMaterialMeterBased ? 'пог. м' : 'листов')
                : isPerMeterOp
                  ? (sheetBilledByCount ? 'листов' : meterBasis === 'feed' ? 'п.м.' : 'м²')
                  : 'шт';
              const err: any = new Error(
                `Тираж для операции "${serviceName}" должен быть от ${minLimit} до ${maxLimit} ${unitLabel}`
              );
              err.status = 400;
              throw err;
            }
            // Ниже минимума: per_sheet / per_cut / per_meter — считаем по минимуму услуги и предупреждаем (ламинатор 3 л мин при 1 л печати).
            if (checkQty < minLimit) {
              const canBumpByMin =
                isPerSheetOp ||
                isPerMeterOp ||
                String(priceUnitFromDb).toLowerCase() === 'per_cut';
              if (!canBumpByMin) {
                const serviceName = serviceNamesMap.get(finConfig.service_id) || `Service #${finConfig.service_id}`;
                const unitLabel = 'шт';
                const err: any = new Error(
                  `Тираж для операции "${serviceName}" должен быть не меньше ${minLimit} ${unitLabel}`
                );
                err.status = 400;
                throw err;
              }
              const serviceName = serviceNamesMap.get(finConfig.service_id) || `Услуга #${finConfig.service_id}`;
              const unitLabel = isPerSheetOp
                ? isMaterialMeterBased
                  ? 'пог. м'
                  : 'листов печати'
                : isPerMeterOp
                  ? (sheetBilledByCount ? 'листов' : meterBasis === 'feed' ? 'п.м.' : 'м²')
                  : 'единиц';
              const billed = minLimit;
              pricingWarnings.push(
                `${serviceName}: по раскладке и тиражу ${quantity} шт. требуется ${checkQty} ${unitLabel}, минимальный объём услуги ${minLimit} ${unitLabel}. В стоимость заложено ${billed} ${unitLabel}.`
              );
            }
          }
          const tiers = serviceTiersMap.get(mapKey);
          if (!tiers || tiers.length === 0) {
            logger.warn('Не найдены тарифы для услуги отделки в упрощённом калькуляторе', {
              productId,
              serviceId: finConfig.service_id,
            });
            continue;
          }

          const priceUnit = priceUnitFromDb;
          const unitsPerItem = finConfig.units_per_item ?? 1;
          const quantityScope = readFinishingQuantityScope(finConfig.quantity_scope);
          const flatUnits = flatFinishingUnits(priceUnit, unitsPerItem);
          // per_cut (обычная резка): тупо сколько внёс резов — столько и считаем. Цена × кол-во внесённых. Раскладку не подставляем.
          // quantity_scope=item возвращает старый режим «за изделие»: норма × тираж.
          const totalCutsForOrder = Math.max(unitsPerItem, 0);
          const billedPerSheetForTier =
            isPerSheetOp && limits ? Math.max(perSheetUnits, limits.min ?? 1) : perSheetUnits;
          const billedMeterForTier =
            isPerMeterOp && limits ? Math.max(meterUnits, limits.min ?? 1) : meterUnits;
          const billedCutsForTier =
            priceUnit === 'per_cut' && limits ? Math.max(totalCutsForOrder, limits.min ?? 1) : totalCutsForOrder;
          const tierQty = isPerSheetOp
            ? billedPerSheetForTier
            : isPerMeterOp
              ? billedMeterForTier
              : priceUnit === 'per_cut' && quantityScope !== 'item'
                ? billedCutsForTier
                : quantity;
          const sidNum = Number(finConfig.service_id);
          const isPlotterMainCutSynthetic = sidNum === PLOTTER_FIN_ROLL || sidNum === PLOTTER_FIN_SHEET;
          const tierBracketQty =
            isPlotterMainCutSynthetic && plotterTierVolumeCtx
              ? resolvePlotterTierVolumeQty({
                  basis:
                    sidNum === PLOTTER_FIN_ROLL
                      ? plotterTierVolumeCtx.roll.volumeTierBasis
                      : plotterTierVolumeCtx.sheet.volumeTierBasis,
                  tariffMeterBasis:
                    sidNum === PLOTTER_FIN_ROLL
                      ? plotterTierVolumeCtx.roll.meterBasis
                      : plotterTierVolumeCtx.sheet.meterBasis,
                  knifePathM: knifePathMetersTotal,
                  feedM:
                    sidNum === PLOTTER_FIN_SHEET
                      ? sheetPlotterSheetsNeeded
                      : sidNum === PLOTTER_FIN_ROLL
                        ? (plotterRollFeedMetersFor(quantity) ?? metersNeeded)
                        : metersNeeded,
                  cutAreaM2: plotterTierVolumeCtx.pieceCutAreaTrimM2 * quantity,
                })
              : tierQty;
          const tier = isPlotterMainCutSynthetic
            ? findPlotterVolumeTier(tiers, tierBracketQty) ?? this.findTierForQuantity(tiers, tierQty)
            : this.findTierForQuantity(tiers, tierQty);
          if (!tier) {
            logger.warn('Не найден диапазон для услуги отделки', {
              productId,
              serviceId: finConfig.service_id,
              quantity: tierQty,
              tiers,
            });
            continue;
          }

          const priceForTier = this.getPriceForQuantityTier(tier);
          const effectivePriceForTier = priceForTier;
          const serviceMinQty = limits?.min ?? 0;
          // per_sheet: листы/пог. м; per_meter: пробег ножа или подача; per_cut: резы на заказ;
          // fixed / per_order / per_hour: units_per_item один раз; иначе — тираж × units_per_item (per_item).
          // quantity_scope на услуге продукта: run — один раз на тираж, item — × тираж. Раскладку не трогает.

          let servicePrice = 0;
          let totalUnits: number;
          let rawUnits: number;
          if (isPerSheetOp) {
            rawUnits = perSheetUnits;
            totalUnits = Math.max(perSheetUnits, serviceMinQty);
            servicePrice = effectivePriceForTier * totalUnits;
          } else if (priceUnit === 'per_meter') {
            rawUnits = meterUnits;
            totalUnits = Math.max(meterUnits, serviceMinQty);
            servicePrice = effectivePriceForTier * totalUnits;
          } else if (priceUnit === 'per_cut' && quantityScope !== 'item') {
            rawUnits = totalCutsForOrder;
            totalUnits = totalCutsForOrder === 0 ? 0 : Math.max(totalCutsForOrder, serviceMinQty);
            servicePrice = effectivePriceForTier * totalUnits;
          } else if (priceUnit === 'per_m2') {
            const quoted = quotePerM2Finishing({
              rollWidthMm: finishingRollWidthMmMap.get(mapKey),
              layout: {
                trimMm: layoutTrim,
                bleedMm: resolvedBleedMm,
                quantity,
                margins: {
                  edgeMm:
                    customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
                      ? Number(customMarginMm)
                      : 0,
                  gapMm:
                    customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
                      ? Number(customGapMm)
                      : 0,
                },
              },
              rate: effectivePriceForTier,
              serviceMinQty,
              serviceLabel:
                serviceNamesMap.get(finConfig.service_id) || `Услуга #${finConfig.service_id}`,
            });
            if (quoted.warning) pricingWarnings.push(quoted.warning);
            rawUnits = quoted.rawUnits;
            totalUnits = quoted.totalUnits;
            servicePrice = quoted.servicePrice;
            finishingDetails.push({
              service_id: finConfig.service_id,
              variant_id: variantId,
              service_name: finishingServiceDisplayName(
                serviceNamesMap.get(finConfig.service_id) || `Service #${finConfig.service_id}`,
                variantId,
                variantParamsById,
                variantNamesById.get(variantId),
              ),
              tier: { ...tier, price: effectivePriceForTier },
              units_needed: totalUnits,
              raw_units_needed: rawUnits,
              feed_meters: quoted.feedMeters,
              priceForQuantity: servicePrice,
              price_unit: priceUnit,
              operation_type: operationType,
              consumption_mode: effectiveConsumptionMode,
              meter_basis: meterBasis,
            });
            finishingPrice += servicePrice;
            logger.info('[SimplifiedPricingService] Рассчитана цена услуги отделки', {
              productId,
              service_id: finConfig.service_id,
              operationType,
              priceUnit,
              unitsPerItem,
              quantity,
              totalUnits,
              feedMeters: quoted.feedMeters,
              priceForTier: effectivePriceForTier,
              servicePrice,
            });
            continue;
          } else if (quantityScope !== 'item' && flatUnits != null) {
            rawUnits = flatUnits;
            totalUnits = flatUnits;
            servicePrice = effectivePriceForTier * totalUnits;
          } else {
            rawUnits = resolveCountableFinishingUnits(priceUnit, quantity, unitsPerItem ?? 1, quantityScope);
            totalUnits = rawUnits;
            servicePrice = effectivePriceForTier * totalUnits;
          }
          
          finishingPrice += servicePrice;
          logger.info('[SimplifiedPricingService] Рассчитана цена услуги отделки', {
            productId,
            service_id: finConfig.service_id,
            operationType,
            isPerSheetOp,
            perSheetUnits: isPerSheetOp ? perSheetUnits : undefined,
            sheetsNeeded: isPerSheetOp && !isMaterialMeterBased ? sheetsNeeded : undefined,
            metersNeeded: isPerSheetOp && isMaterialMeterBased ? materialMetersNeeded : undefined,
            priceUnit,
            unitsPerItem,
            quantity,
            totalUnits,
            priceForTier: effectivePriceForTier,
            servicePrice,
          });
          
          finishingDetails.push({
            service_id: finConfig.service_id,
            variant_id: variantId,
            service_name: finishingServiceDisplayName(
              serviceNamesMap.get(finConfig.service_id) || `Service #${finConfig.service_id}`,
              variantId,
              variantParamsById,
              variantNamesById.get(variantId),
            ),
            tier: { ...tier, price: effectivePriceForTier },
            units_needed: totalUnits,
            raw_units_needed: rawUnits,
            ...(isPerMeterOp && meterBasis === 'feed' ? { feed_meters: totalUnits } : {}),
            priceForQuantity: servicePrice,
            price_unit: priceUnit,
            operation_type: operationType,
            consumption_mode: effectiveConsumptionMode,
            meter_basis: meterBasis,
          });
        }
      }
    }

    //  Резка по раскладке (стопой): если configuration.cutting === true, считаем резы как cutsPerSheet
    // (режем стопу листов одним проходом — количество резов = число линий раскладки на лист, не × на кол-во листов)
    // Цена: сначала из markup_settings.auto_cutting_price (если > 0), иначе из услуги резки
    // Пропускаем, если резка уже учтена в finishing (selectedOperations)
    const cuttingAlreadyInFinishing = finishingDetails.some(d => serviceTypesMap.get(d.service_id) === 'cut');
    const plotterEnabled = typeConfig?.plotter?.enabled === true;
    const configCutting = (configuration as any).cutting === true && !cuttingAlreadyInFinishing && !plotterEnabled;
    if (configCutting) {
      const cuttingService = await db.get<{ id: number; name: string }>(
        `SELECT id, name FROM post_processing_services WHERE operation_type = 'cut' AND price_unit = 'per_cut' AND is_active = 1 LIMIT 1`
      );
      if (cuttingService) {
        const totalCuts = layoutCheck.cutsPerSheet ?? 0;
        if (totalCuts > 0) {
          let pricePerCut = 0;
          const centralPriceRow = await db.get<{ setting_value: number }>(
            `SELECT setting_value FROM markup_settings WHERE setting_name = 'auto_cutting_price' AND is_active = 1`
          );
          const centralPrice = centralPriceRow?.setting_value != null ? Number(centralPriceRow.setting_value) : 0;
          if (centralPrice > 0) {
            pricePerCut = centralPrice;
            logger.info('[SimplifiedPricingService] Используем централизованную цену резки', { auto_cutting_price: centralPrice });
          } else {
            const tiers = await PricingServiceRepository.listServiceTiers(cuttingService.id);
            if (tiers && tiers.length > 0) {
              const sorted = [...tiers].sort((a, b) => a.minQuantity - b.minQuantity);
              const tier = this.findTierForQuantity(
                sorted.map((t, idx) => ({
                  min_qty: t.minQuantity,
                  max_qty: idx < sorted.length - 1 ? sorted[idx + 1].minQuantity - 1 : undefined,
                  unit_price: t.rate,
                })),
                totalCuts
              );
              pricePerCut = tier ? this.getPriceForQuantityTier(tier) : 0;
            } else {
              const baseService = await PricingServiceRepository.getServiceById(cuttingService.id);
              pricePerCut = baseService?.rate ?? 0;
            }
          }
          const cuttingPrice = pricePerCut * totalCuts;
          finishingPrice += cuttingPrice;
          finishingDetails.push({
            service_id: cuttingService.id,
            service_name: cuttingService.name,
            tier: { min_qty: 1, max_qty: undefined, price: pricePerCut },
            units_needed: totalCuts,
            priceForQuantity: cuttingPrice,
          });
          serviceTypesMap.set(cuttingService.id, 'cut');
          logger.info('[SimplifiedPricingService] Резка стопой (по раскладке)', {
            productId,
            cutsPerSheet: layoutCheck.cutsPerSheet,
            totalCuts,
            pricePerCut,
            cuttingPrice,
          });
        }
      } else {
        logger.warn('[SimplifiedPricingService] Резка включена, но не найдена услуга operation_type=cut, price_unit=per_cut');
      }
    }

    // После d5a5e602 продукт не считает накатку (PLOTTER_FIN_MOUNTING отфильтрован выше).
    // Нельзя оставлять списание mounting_film_material_id по устаревшему plotter_mounting:
    // калькулятор/редактирование старых specs и публичный /pricing/calculate иначе кладут
    // плёнку в operationMaterials → components без строки накатки в цене.

    let coverPrice = 0;
    let coverPrintPrice = 0;
    let coverLaminationQuote: CoverLaminationQuote | null = null;
    if (usePagesMultiplier && pageSplit.coverMode === 'separate' && pageSplit.coverPages > 0) {
      coverPrice = await this.calculateMultiPageCoverCost({
        db,
        quantity,
        selectedSize,
        includeMaterialCost,
        configuration: normalizedConfig as any,
        multiPageStructure,
        selectedTypeConfig: typeConfig ?? undefined,
        coverPages: pageSplit.coverPages,
        itemsPerSheet,
        sidesMode: normalizedConfig.print_sides_mode || 'single',
        tierPrintUnits: tierSheetsOverride ?? multipageTierPrintUnits,
        warnings: pricingWarnings,
      });
      coverPrintPrice = await this.calculateMultiPageCoverCost({
        db,
        quantity,
        selectedSize,
        includeMaterialCost: false,
        configuration: normalizedConfig as any,
        multiPageStructure,
        selectedTypeConfig: typeConfig ?? undefined,
        coverPages: pageSplit.coverPages,
        itemsPerSheet,
        sidesMode: normalizedConfig.print_sides_mode || 'single',
        tierPrintUnits: tierSheetsOverride ?? multipageTierPrintUnits,
      });
      coverLaminationQuote = await quoteConfiguredCoverLamination(quantity);
      if (coverLaminationQuote && coverLaminationQuote.total > 0) {
        finishingDetails.push({
          service_id: coverLaminationQuote.serviceId,
          variant_id: coverLaminationQuote.variantId,
          service_name: coverLaminationQuote.serviceName,
          tier: { min_qty: 1, max_qty: undefined, price: coverLaminationQuote.unitPrice },
          units_needed: coverLaminationQuote.units,
          raw_units_needed: coverLaminationQuote.units,
          ...(coverLaminationQuote.feedMeters != null ? { feed_meters: coverLaminationQuote.feedMeters } : {}),
          priceForQuantity: coverLaminationQuote.total,
          price_unit: coverLaminationQuote.priceUnit,
          operation_type: 'laminate',
        });
        finishingPrice += coverLaminationQuote.total;
      }
    }

    let configuredBindingQuote: BindingQuoteResult | null = null;
    const bindAlreadyInFinishing = finishingDetails
      .filter((d) => String(d.operation_type || '').toLowerCase() === 'bind')
      .reduce((sum, d) => sum + Number(d.priceForQuantity || 0), 0);
    if (usePagesMultiplier && hasConfiguredBinding) {
      configuredBindingQuote = await BindingPricingService.quoteBinding({
        serviceId: configuredBindingServiceId,
        variantId: configuredBindingVariantId,
        quantity,
        unitsPerItem: configuredBindingUnits,
      });
      if (configuredBindingQuote) {
        const bindName = configuredBindingQuote.variantName
          ? `${configuredBindingQuote.serviceName} — ${configuredBindingQuote.variantName}`
          : configuredBindingQuote.serviceName;
        finishingDetails.push({
          service_id: configuredBindingQuote.serviceId,
          variant_id: configuredBindingQuote.variantId,
          service_name: bindName,
          tier: { min_qty: 1, max_qty: undefined, price: configuredBindingQuote.unitPrice },
          units_needed: configuredBindingQuote.units,
          priceForQuantity: configuredBindingQuote.total,
          price_unit: configuredBindingQuote.priceUnit,
          operation_type: 'bind',
        });
      }
    }

    // Сбор материалов по операциям отделки (для списания со склада)
    const operationMaterials: Array<{ material_id: number; material_name: string; quantity: number }> = [];
    if (finishingDetails.length > 0) {
      const svCols = await getTableColumns('service_variants');
      const ppsCols = await getTableColumns('post_processing_services');
      const hasVariantMaterial = svCols.has('material_id') && svCols.has('qty_per_item');
      const hasServiceMaterial = ppsCols.has('material_id') && ppsCols.has('qty_per_item');
      const hasVariantConsumptionMode = svCols.has('consumption_mode');
      const hasVariantMeterBasis = svCols.has('meter_basis');
      const hasServiceConsumptionMode = ppsCols.has('consumption_mode');
      const hasServiceMeterBasis = ppsCols.has('meter_basis');
      const variantIds = [...new Set(finishingDetails.map((d) => d.variant_id).filter((id): id is number => typeof id === 'number' && Number.isFinite(id)))];
      const serviceIds = [...new Set(finishingDetails.map((d) => d.service_id))];
      type OperationMaterialSource = {
        material_id: number;
        qty_per_item: number;
        consumption_mode: 'fixed' | 'roll_feed';
        meter_basis: 'knife_path' | 'feed';
      };
      let variantMaterialMap: Map<number, OperationMaterialSource> = new Map();
      let serviceMaterialMap: Map<number, OperationMaterialSource> = new Map();
      if (hasVariantMaterial && variantIds.length > 0) {
        const rows = await db.all<
          Array<{
            id: number;
            material_id: number | null;
            qty_per_item: number;
            consumption_mode?: string | null;
            meter_basis?: string | null;
          }>
        >(
          `SELECT id, material_id, qty_per_item${
            hasVariantConsumptionMode ? ', consumption_mode' : ''
          }${hasVariantMeterBasis ? ', meter_basis' : ''}
           FROM service_variants
           WHERE id IN (${variantIds.map(() => '?').join(',')})`,
          variantIds
        );
        rows.forEach((r) => {
          if (r.material_id != null) {
            variantMaterialMap.set(r.id, {
              material_id: r.material_id,
              qty_per_item: Number(r.qty_per_item ?? 1),
              consumption_mode: normalizeConsumptionMode(r.consumption_mode, 'fixed'),
              meter_basis: normalizeMeterBasis(r.meter_basis, 'knife_path'),
            });
          }
        });
      }
      if (hasServiceMaterial && serviceIds.length > 0) {
        const rows = await db.all<
          Array<{
            id: number;
            material_id: number | null;
            qty_per_item: number;
            consumption_mode?: string | null;
            meter_basis?: string | null;
          }>
        >(
          `SELECT id, material_id, qty_per_item${
            hasServiceConsumptionMode ? ', consumption_mode' : ''
          }${hasServiceMeterBasis ? ', meter_basis' : ''}
           FROM post_processing_services
           WHERE id IN (${serviceIds.map(() => '?').join(',')})`,
          serviceIds
        );
        rows.forEach((r) => {
          if (r.material_id != null) {
            const fallbackMode = serviceConsumptionModeMap.get(r.id) ?? 'fixed';
            const fallbackBasis = serviceMeterBasisMap.get(r.id) ?? 'knife_path';
            serviceMaterialMap.set(r.id, {
              material_id: r.material_id,
              qty_per_item: Number(r.qty_per_item ?? 1),
              consumption_mode: normalizeConsumptionMode(r.consumption_mode, fallbackMode),
              meter_basis: normalizeMeterBasis(r.meter_basis, fallbackBasis),
            });
          }
        });
      }
      const materialIdsToFetch = new Set<number>();
      for (const d of finishingDetails) {
        const src =
          d.variant_id != null
            ? variantMaterialMap.get(d.variant_id) ?? serviceMaterialMap.get(d.service_id)
            : serviceMaterialMap.get(d.service_id);
        if (src) materialIdsToFetch.add(src.material_id);
      }
      let materialInfoMap: Map<number, { name: string; sheet_width?: number | null; printable_width?: number | null }> = new Map();
      if (materialIdsToFetch.size > 0) {
        const names = await db.all<Array<{ id: number; name: string; sheet_width?: number | null; printable_width?: number | null }>>(
          `SELECT id, name, sheet_width, printable_width
           FROM materials
           WHERE id IN (${[...materialIdsToFetch].map(() => '?').join(',')})`,
          [...materialIdsToFetch]
        );
        names.forEach((r) => materialInfoMap.set(r.id, r));
      }
      const warnedRollFeedMaterials = new Set<number>();
      for (const d of finishingDetails) {
        const src =
          d.variant_id != null
            ? variantMaterialMap.get(d.variant_id) ?? serviceMaterialMap.get(d.service_id)
            : serviceMaterialMap.get(d.service_id);
        if (!src) continue;
        const qtyPerItem = Math.max(0, Number(src.qty_per_item ?? 1));
        const detailPriceUnit = String(d.price_unit || '').toLowerCase();
        const detailMeterBasis = d.meter_basis ?? serviceMeterBasisMap.get(d.service_id) ?? 'knife_path';
        const effectiveMeterBasis = normalizeMeterBasis(src.meter_basis, normalizeMeterBasis(detailMeterBasis, 'knife_path'));
        const rawUnits = Math.max(0, Number(d.raw_units_needed ?? d.units_needed ?? 0));
        const effectiveConsumptionMode = normalizeConsumptionMode(
          src.consumption_mode,
          d.consumption_mode ?? serviceConsumptionModeMap.get(d.service_id) ?? 'fixed'
        );

        let baseUnitsForConsumption = rawUnits;
        const isBindDetail = String(d.operation_type || '').toLowerCase() === 'bind';
        const useRollFeedUnits =
          !isBindDetail &&
          (effectiveConsumptionMode === 'roll_feed' || detailPriceUnit === 'per_m2');
        if (useRollFeedUnits) {
          const matInfo = materialInfoMap.get(src.material_id);
          const rollWidthMm = Number(matInfo?.sheet_width ?? matInfo?.printable_width ?? 0);
          const feed = resolveWarehouseFeedMeters({
            rollWidthMm: Number.isFinite(rollWidthMm) && rollWidthMm > 0 ? rollWidthMm : null,
            layout: {
              trimMm: layoutTrim,
              bleedMm: resolvedBleedMm,
              quantity,
              margins: {
                edgeMm:
                  customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
                    ? Number(customMarginMm)
                    : 0,
                gapMm:
                  customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
                    ? Number(customGapMm)
                    : 0,
              },
            },
            fallbackMeters: Math.max(materialMetersNeeded, rawUnits),
            materialId: src.material_id,
          });
          baseUnitsForConsumption = feed.feedMeters;
          if (feed.warning && !warnedRollFeedMaterials.has(src.material_id)) {
            warnedRollFeedMaterials.add(src.material_id);
            pricingWarnings.push(feed.warning);
          }
        } else if (!isBindDetail && detailPriceUnit === 'per_meter' && effectiveMeterBasis === 'feed') {
          baseUnitsForConsumption = Math.max(rawUnits, materialMetersNeeded);
        }

        const totalQty = qtyPerItem * baseUnitsForConsumption;
        if (!(totalQty > 0)) continue;
        const name = materialInfoMap.get(src.material_id)?.name ?? `Material #${src.material_id}`;
        const existing = operationMaterials.find((m) => m.material_id === src.material_id);
        if (existing) existing.quantity += totalQty;
        else operationMaterials.push({ material_id: src.material_id, material_name: name, quantity: totalQty });
      }
    }

    // Configured multipage bind is billed only via BindingPricingService (same service_id
    // already filtered out of finishing). Distinct bind rows still in finishingPrice are
    // real extra work — must not be stripped when a configured quote exists, or the quote
    // silently undercharges (and warehouse may still spend their materials).
    let bindingPrice = configuredBindingQuote ? configuredBindingQuote.total : bindAlreadyInFinishing;
    let otherFinishingPrice = configuredBindingQuote
      ? finishingPrice
      : Math.max(0, finishingPrice - bindAlreadyInFinishing);

    let readyLidPrice = 0;
    let readyLidPerItem = 0;
    const readyLidChoice = multiPageStructure?.coverChoice === 'ready';
    if (usePagesMultiplier && readyLidChoice && includeMaterialCost) {
      const requestedLid = Number((normalizedConfig as { lid_material_id?: number }).lid_material_id);
      const coverIds = (multiPageStructure?.readyLid?.cover_material_ids ?? [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0);
      const channelIds = (multiPageStructure?.readyLid?.channel_material_ids ?? [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0);
      const lidListed = (id: number) => coverIds.length === 0 || coverIds.includes(id);
      let lidId = 0;
      if (requestedLid > 0 && lidListed(requestedLid)) lidId = requestedLid;
      else if (coverIds.length === 1) lidId = coverIds[0];
      const templateSides = multiPageStructure?.innerBlock?.print?.sides_mode;
      const pagesPerSheet = templateSides
        ? (templateSides === 'single' ? 1 : 2)
        : (normalizedConfig.print_sides_mode === 'duplex' || normalizedConfig.print_sides_mode === 'duplex_bw_back' ? 2 : 1);
      // У готовой крышки блок листами не задаётся: толщина считается из страниц.
      const sheetCount = blockSheetCount(pageSplit.innerPages, pagesPerSheet);
      const thicknessCols = await getTableColumns('materials');
      const hasThickness = thicknessCols.has('sheet_thickness_mm') && thicknessCols.has('spine_thickness_mm');
      const hasChannelRange = thicknessCols.has('channel_min_mm') && thicknessCols.has('channel_max_mm');
      if (!hasThickness) {
        pricingWarnings.push('На складе нет поля эталонной толщины листа.');
      } else if (!(lidId > 0)) {
        // Public calculate / website reprice раньше оставляли readyLidPrice=0 с warning → undercharge.
        const err: any = new Error('Выберите крышку');
        err.status = 400;
        throw err;
      } else {
        const paperId = Number(normalizedConfig.material_id);
        const paper = paperId > 0
          ? await db.get<{ sheet_thickness_mm?: number | null }>(
            'SELECT sheet_thickness_mm FROM materials WHERE id = ? AND is_active = 1',
            [paperId],
          )
          : undefined;
        const lid = await db.get<{ name: string; sheet_price_single?: number | null; spine_thickness_mm?: number | null }>(
          'SELECT name, sheet_price_single, spine_thickness_mm FROM materials WHERE id = ? AND is_active = 1',
          [lidId],
        );
        if (!lid) {
          const err: any = new Error('Крышка не найдена на складе');
          err.status = 400;
          throw err;
        }
        const caliper = Number(paper?.sheet_thickness_mm ?? 0);
        const spine = Number(lid.spine_thickness_mm ?? 0);
        const totalMm = readyLidThicknessMm(sheetCount, caliper > 0 ? caliper : 0, spine > 0 ? spine : 0);
        if (!(caliper > 0)) {
          pricingWarnings.push('У бумаги блока нет эталонной толщины листа, канал не подобран. Цена крышки на месте.');
        }
        let channel: { id: number; name: string; sheet_price_single?: number | null; channel_min_mm: number; channel_max_mm: number } | null = null;
        if (hasChannelRange && channelIds.length > 0 && totalMm > 0) {
          const rows = await db.all<Array<{
            id: number;
            name: string;
            sheet_price_single?: number | null;
            channel_min_mm?: number | null;
            channel_max_mm?: number | null;
          }>>(
            `SELECT id, name, sheet_price_single, channel_min_mm, channel_max_mm
             FROM materials
             WHERE is_active = 1 AND id IN (${channelIds.map(() => '?').join(',')})`,
            channelIds,
          );
          channel = pickChannel(
            rows.map((row) => ({
              id: row.id,
              name: row.name,
              sheet_price_single: row.sheet_price_single,
              channel_min_mm: Number(row.channel_min_mm),
              channel_max_mm: Number(row.channel_max_mm),
            })),
            totalMm,
          );
        }
        if (!channel && totalMm > 0) {
          pricingWarnings.push(`Нет канала на ${formatMm(totalMm)} мм.`);
        }
        const coverUnit = Number(lid.sheet_price_single ?? 0);
        const channelUnit = Number(channel?.sheet_price_single ?? 0);
        readyLidPerItem = coverUnit * READY_LID_COVERS_PER_ITEM + (channel ? channelUnit * READY_LID_CHANNELS_PER_ITEM : 0);
        readyLidPrice = readyLidPerItem * quantity;
        if (coverUnit >= 0) {
          const coverQty = READY_LID_COVERS_PER_ITEM * quantity;
          const existingCover = operationMaterials.find((row) => row.material_id === lidId);
          if (existingCover) existingCover.quantity += coverQty;
          else operationMaterials.push({ material_id: lidId, material_name: lid.name, quantity: coverQty });
        }
        if (channel) {
          const channelQty = READY_LID_CHANNELS_PER_ITEM * quantity;
          const existingChannel = operationMaterials.find((row) => row.material_id === channel.id);
          if (existingChannel) existingChannel.quantity += channelQty;
          else operationMaterials.push({
            material_id: channel.id,
            material_name: channel.name,
            quantity: channelQty,
          });
        }
      }
    }

    // Кашировка: бумага печатается и ламинируется как обложка, картон списывается отдельно.
    let boardPerItem = 0;
    const wrapOntoBoard =
      usePagesMultiplier &&
      !readyLidChoice &&
      multiPageStructure?.cover?.mode === 'separate' &&
      multiPageStructure.cover.wrap === true;
    if (wrapOntoBoard) {
      const boardIds = (multiPageStructure.cover?.board_material_ids ?? [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0);
      const requested = Number((normalizedConfig as { board_material_id?: number }).board_material_id);
      const templateDefault = Number(multiPageStructure.cover?.board_material_id);
      const listed = (id: number) => boardIds.length === 0 || boardIds.includes(id);
      let boardId = 0;
      if (requested > 0 && listed(requested)) boardId = requested;
      else if (templateDefault > 0 && listed(templateDefault)) boardId = templateDefault;
      else if (boardIds.length === 1) boardId = boardIds[0];
      if (!(boardId > 0)) {
        // Public calculate иначе оставлял картон $0 с warning при wrap и нескольких board ids.
        const err: any = new Error('Выберите переплётный картон');
        err.status = 400;
        throw err;
      }
      const board = await db.get<{ name: string; sheet_price_single?: number | null }>(
        'SELECT name, sheet_price_single FROM materials WHERE id = ? AND is_active = 1',
        [boardId],
      );
      if (!board) {
        const err: any = new Error('Переплётный картон не найден на складе');
        err.status = 400;
        throw err;
      }
      const unit = includeMaterialCost ? Number(board.sheet_price_single ?? 0) : 0;
      const safeUnit = Number.isFinite(unit) && unit > 0 ? unit : 0;
      boardPerItem = safeUnit * WRAP_BOARDS_PER_ITEM;
      const boardQty = WRAP_BOARDS_PER_ITEM * quantity;
      coverPrice += boardPerItem * quantity;
      const existingBoard = operationMaterials.find((row) => row.material_id === boardId);
      if (existingBoard) existingBoard.quantity += boardQty;
      else operationMaterials.push({
        material_id: boardId,
        material_name: board.name,
        quantity: boardQty,
      });
    }

    // 7. Рассчитываем итоги (округление до 2 знаков — как в buildTierPricesForConfig, чтобы финальная цена совпадала с «Цена» в диапазонах)
    let subtotal = printPrice + materialPrice + otherFinishingPrice + bindingPrice + coverPrice + readyLidPrice;
    let finalPrice = Math.round(subtotal * 100) / 100;
    let pricePerUnit = quantity > 0 ? Math.round((finalPrice / quantity) * 100) / 100 : 0;
    
    logger.info('Итоговый расчет упрощенного калькулятора', {
      productId,
      quantity,
      printPrice,
      materialPrice,
      finishingPrice: otherFinishingPrice + bindingPrice,
      bindingPrice,
      coverPrice,
      subtotal,
      finalPrice,
      pricePerUnit,
      hasPrintConfig: !!(normalizedConfig.print_technology && normalizedConfig.print_color_mode && normalizedConfig.print_sides_mode),
      hasMaterialConfig: !!normalizedConfig.material_id,
      hasFinishingConfig: effectiveFinishingToUse.length > 0 || hasConfiguredBinding
    });
    
    if (finalPrice === 0) {
      logger.error('Итоговая цена равна нулю!', {
        printPrice,
        materialPrice,
        finishingPrice,
        originalConfiguration: configuration,
        normalizedConfig,
        selectedSize: {
          id: selectedSize.id,
          print_prices_count: selectedSize.print_prices.length,
          material_prices_count: selectedSize.material_prices.length,
          finishing_count: selectedSize.finishing.length
        }
      });
    }

    // 7.5. Цены по диапазонам тиража для выбранной конфигурации
    const tnTier = (s: string) => (s ?? '').trim().toLowerCase();
    const printPriceConfigForTiers =
      !blockUnprinted &&
      normalizedConfig.print_technology && normalizedConfig.print_color_mode && normalizedConfig.print_sides_mode
        ? selectedSize.print_prices.find(
            (p: any) =>
              tnTier(p.technology_code) === tnTier(normalizedConfig.print_technology!) &&
              (p.color_mode ?? '').toLowerCase() === (normalizedConfig.print_color_mode ?? '').toLowerCase() &&
              (p.sides_mode ?? '').toLowerCase() === (pricingSidesMode ?? '').toLowerCase()
          )
        : undefined;
    const materialPricePerSheet = includeMaterialCost && normalizedConfig.material_id
      ? ((await db.get<{ sheet_price_single: number }>('SELECT sheet_price_single FROM materials WHERE id = ?', [normalizedConfig.material_id]))?.sheet_price_single ?? 0)
      : 0;
    const baseMaterialPricePerItem = normalizedConfig.base_material_id
      ? ((await db.get<{ sheet_price_single: number }>('SELECT sheet_price_single FROM materials WHERE id = ?', [normalizedConfig.base_material_id]))?.sheet_price_single ?? 0)
      : 0;
    const cuttingPricePerCut = configCutting && (layoutCheck.cutsPerSheet ?? 0) > 0
      ? (finishingDetails.find((d: any) => (serviceTypesMap.get(d.service_id) || '').toLowerCase() === 'cut')?.tier?.price ?? 0)
      : 0;
    const sheetLayoutByQty = (q: number) => {
      const margins = resolvePlotterMargins('sheet', customMarginMm, customGapMm);
      const qq = Math.max(1, Math.floor(Number(q) || 0));
      let sw = materialSheetMm?.width ?? 0;
      let sh = materialSheetMm?.height ?? 0;
      if (sw <= 0 || sh <= 0) {
        sw = SHEET_PLOTTER_SRA3_MM.width;
        sh = SHEET_PLOTTER_SRA3_MM.height;
      }
      return computeKnifePathMetersSheet({
        sheetMm: { width: sw, height: sh },
        trimMm: layoutTrim,
        bleedMm: resolvedBleedMm,
        quantity: qq,
        margins,
      });
    };
    const knifePathByQty = (q: number): number => pieceCutAreaTrimM2 * Math.max(0, Number(q) || 0);
    const sheetCountByQty = (q: number): number => sheetLayoutByQty(q).sheetsNeeded ?? Math.max(1, Math.floor(q));
    const tierPricesResult = this.buildTierPricesForConfig({
      printPriceConfig: printPriceConfigForTiers,
      materialPricePerSheet,
      baseMaterialPricePerItem,
      serviceTiersMap: serviceTiersMap ?? new Map(),
      serviceLimitsMap: serviceLimitsMap ?? new Map(),
      finishingConfig: effectiveFinishingToUse,
      selectedSize,
      layoutCheck,
      itemsPerSheet,
      printTariffItemsPerSheet: customTrimActive ? printTariffItemsPerSheet : undefined,
      usePagesMultiplier,
      effectivePages,
      sheetsPerItem,
      billingModeMultiplier,
      configCutting,
      cuttingPricePerCut,
      cutsPerSheet: layoutCheck.cutsPerSheet ?? 0,
      serviceTypesMap: serviceTypesMap ?? new Map(),
      servicePriceUnitMap: servicePriceUnitMap ?? new Map(),
      serviceMeterBasisMap: serviceMeterBasisMap ?? new Map(),
      variantMeterBasisMap: variantMeterBasisMap ?? new Map(),
      currentQuantity: quantity,
      sheetPrintSmoothing: simplifiedConfig.sheet_print_smoothing !== false,
      isRollPrint,
      isRollMeterage: isMaterialMeterBased,
      metersPerItem: materialMetersPerItem,
      knifePathByQty,
      sheetCountByQty,
      plotterRollFeedByQty: plotterRollFeedMetersFor,
      plotterTierVolumeCtx,
      coverPrintUnitsByQty: separateCoverForTier
        ? (q: number) => coverPrintUnitsFor(q, coverSidesForTier)
        : undefined,
      rollConsumedAreaCtx: {
        trimMm: layoutTrim,
        bleedMm: resolvedBleedMm,
        margins: {
          edgeMm:
            customMarginMm != null && Number.isFinite(Number(customMarginMm)) && Number(customMarginMm) > 0
              ? Number(customMarginMm)
              : 0,
          gapMm:
            customGapMm != null && Number.isFinite(Number(customGapMm)) && Number(customGapMm) >= 0
              ? Number(customGapMm)
              : 0,
        },
        rollWidthByFinKey: finishingRollWidthMmMap,
      },
    });
    if (usePagesMultiplier && multiPageStructure && tierPricesResult.length > 0) {
      for (const tierRow of tierPricesResult) {
        const qtyForTier = Math.max(1, Number(tierRow.min_qty));
        let tierCoverPrice = 0;
        let tierCoverPrintPrice = 0;
        if (pageSplit.coverMode === 'separate' && pageSplit.coverPages > 0) {
          const tierCoverSides =
            (normalizedConfig as { cover_print_sides_mode?: string }).cover_print_sides_mode ||
            multiPageStructure?.cover?.print?.sides_mode ||
            normalizedConfig.print_sides_mode ||
            'single';
          const tierBlockUnits = computeMultipagePrintUnits(
            Math.max(1, qtyForTier * sheetsPerItem),
            itemsPerSheet,
          );
          const tierCoverUnitsOnly = coverPrintUnitsFor(qtyForTier, tierCoverSides);
          tierCoverPrice = await this.calculateMultiPageCoverCost({
            db,
            quantity: qtyForTier,
            selectedSize,
            includeMaterialCost,
            configuration: normalizedConfig as any,
            multiPageStructure,
            selectedTypeConfig: typeConfig ?? undefined,
            coverPages: pageSplit.coverPages,
            itemsPerSheet,
            sidesMode: normalizedConfig.print_sides_mode || 'single',
            tierPrintUnits: tierUnitsWithCover(tierBlockUnits, tierCoverUnitsOnly),
          });
          tierCoverPrintPrice = await this.calculateMultiPageCoverCost({
            db,
            quantity: qtyForTier,
            selectedSize,
            includeMaterialCost: false,
            configuration: normalizedConfig as any,
            multiPageStructure,
            selectedTypeConfig: typeConfig ?? undefined,
            coverPages: pageSplit.coverPages,
            itemsPerSheet,
            sidesMode: normalizedConfig.print_sides_mode || 'single',
            tierPrintUnits: tierUnitsWithCover(tierBlockUnits, tierCoverUnitsOnly),
          });
        }

        let tierBindingPrice = 0;
        if (hasConfiguredBinding) {
          const tierBindingQuote = await BindingPricingService.quoteBinding({
            serviceId: configuredBindingServiceId,
            variantId: configuredBindingVariantId,
            quantity: qtyForTier,
            unitsPerItem: configuredBindingUnits,
          });
          tierBindingPrice = tierBindingQuote.total;
        }
        let tierCoverLamination = 0;
        if (hasCoverLamination) {
          const tierLam = await quoteConfiguredCoverLamination(qtyForTier);
          tierCoverLamination = tierLam?.total ?? 0;
        }
        const tierReadyLid = readyLidPerItem * qtyForTier;
        const tierBoard = boardPerItem * qtyForTier;
        tierRow.print_price += tierCoverPrintPrice;
        tierRow.total_price = Math.round(((tierRow.total_price ?? 0) + tierCoverPrice + tierBindingPrice + tierCoverLamination + tierReadyLid + tierBoard) * 100) / 100;
        tierRow.unit_price = qtyForTier > 0 ? Math.round((tierRow.total_price / qtyForTier) * 10000) / 10000 : tierRow.unit_price;
      }
    }
    
    // 8. Загружаем названия, плотность и тип бумаги материалов
    let materialName = `Material #${normalizedConfig.material_id}`;
    let materialDensity: number | undefined = undefined;
    let materialPaperTypeName: string | undefined = undefined;
    if (normalizedConfig.material_id) {
      //  Загружаем также paper_type_name для установки materialType на фронтенде
      const material = await db.get<{ name: string; density?: number; paper_type_id?: number }>(
        `SELECT m.name, m.density, m.paper_type_id 
         FROM materials m 
         WHERE m.id = ?`,
        [normalizedConfig.material_id]
      );
      if (material) {
        materialName = material.name;
        materialDensity = material.density || undefined;
        
        //  Получаем display_name типа бумаги для материала
        if (material.paper_type_id) {
          const paperType = await db.get<{ display_name: string }>(
            `SELECT display_name FROM paper_types WHERE id = ? AND is_active = 1`,
            [material.paper_type_id]
          );
          if (paperType) {
            materialPaperTypeName = paperType.display_name;
          }
        }
      }
    }

    const useRollNest = Boolean(activeRollLayout && activeRollLayout.feedMeters > 0 && (plotterRollActive || isRollWideM2Mode));
    const pieceAreaM2 =
      (Math.max(0, layoutTrim.width) * Math.max(0, layoutTrim.height) * Math.max(0, quantity)) / 1_000_000;
    const rollWastePercentage =
      useRollNest && activeRollLayout && activeRollLayout.totalAreaM2 > 0
        ? Math.max(0, ((activeRollLayout.totalAreaM2 - pieceAreaM2) / activeRollLayout.totalAreaM2) * 100)
        : layoutCheck.wastePercentage;
    const layoutResult: SimplifiedPricingResult['layout'] = {
      fitsOnSheet: useRollNest ? true : layoutCheck.fitsOnSheet,
      // На рулоне «шт/лист» листовой раскладки не показываем: иначе в заказ попадает SRA3.
      itemsPerSheet: useRollNest ? 1 : layoutCheck.itemsPerSheet,
      sheetsNeeded: useRollNest || isMaterialMeterBased ? 0 : sheetsNeeded,
      ...(isMaterialMeterBased && { metersNeeded: materialMetersNeeded }),
      ...(isRollWideM2Mode && totalM2Needed > 0 ? { totalM2Needed } : {}),
      wastePercentage: rollWastePercentage,
      ...(useRollNest ? {} : { recommendedSheetSize: layoutCheck.recommendedSheetSize }),
      cutsPerSheet: useRollNest ? 0 : (layoutCheck.cutsPerSheet ?? 0),
      bleedMm: resolvedBleedMm,
    };
    const warnings: string[] = [...pricingWarnings];
    if (uvPrintDetails?.minChargeApplied) {
      warnings.push(
        `Применён минимальный заказ на печать УФ: ${uvPrintDetails.printPrice.toFixed(2)} BYN`,
      );
    }
    if (rollWideM2Details?.minChargeApplied) {
      warnings.push(
        `Применён минимальный заказ на печать ШФП (м²): ${rollWideM2Details.printPrice.toFixed(2)} BYN`,
      );
    }
    if (!isUvFlatbedMode && !isRollMeterage && !isRollWideM2Mode && !layoutCheck.fitsOnSheet) {
      warnings.push(
        `Формат ${layoutTrim.width}×${layoutTrim.height} мм (обрез) не помещается на печатный лист. Проверьте размер, материал или дозаливку.`
      );
    }
    if (
      isUvFlatbedMode &&
      useLayout &&
      normalizedConfig.material_id &&
      itemsPerSheet > 1
    ) {
      warnings.push(
        `Материал считается по раскладке на лист склада (${itemsPerSheet} шт/лист), а не по числу изделий. ` +
          'Для заготовок «1 изделие = 1 лист» отключите раскладку в шаблоне (флаг «Раскладка на лист» / use_layout: false).'
      );
    }

    const purchasePriceById = new Map<number, number | null>();
    if (includeMaterialCost) {
      const materialIds = new Set<number>();
      const addMaterialId = (value: unknown) => {
        const id = Number(value);
        if (Number.isFinite(id) && id > 0) materialIds.add(id);
      };
      addMaterialId(normalizedConfig.material_id);
      addMaterialId(normalizedConfig.base_material_id);
      for (const row of operationMaterials) addMaterialId(row.material_id);
      if (usePagesMultiplier && pageSplit.coverMode === 'separate' && pageSplit.coverPages > 0) {
        addMaterialId(resolveCoverMaterialIdForPricing(multiPageStructure.cover, normalizedConfig as any));
      }
      if (materialIds.size > 0) {
        const ids = [...materialIds];
        const rows = await db.all<Array<{ id: number; sheet_price_single?: number | null; purchase_price?: number | null }>>(
          `SELECT id, sheet_price_single, purchase_price FROM materials WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids,
        );
        for (const row of rows) {
          purchasePriceById.set(Number(row.id), resolveMaterialPurchasePrice(row));
        }
      }
    }

    const printCostRows = await db.all<Array<Record<string, unknown>>>(
      `SELECT technology_code, counter_unit, m2_pricing_kind, sheet_width_mm, sheet_height_mm,
              cost_per_impression, cost_bw_per_meter, cost_color_per_meter,
              cost_color_per_m2, cost_white_per_m2, cost_varnish_per_m2
         FROM print_prices
        WHERE COALESCE(is_active, 1) = 1`,
    );
    const printRates: PrintCostRates[] = (printCostRows ?? []).map((row) => ({
      technologyCode: String(row.technology_code ?? ''),
      counterUnit: String(row.counter_unit ?? ''),
      m2PricingKind: row.m2_pricing_kind != null ? String(row.m2_pricing_kind) : null,
      sheetWidthMm: Number(row.sheet_width_mm) || null,
      sheetHeightMm: Number(row.sheet_height_mm) || null,
      costPerImpression: row.cost_per_impression == null ? null : Number(row.cost_per_impression),
      costBwPerMeter: row.cost_bw_per_meter == null ? null : Number(row.cost_bw_per_meter),
      costColorPerMeter: row.cost_color_per_meter == null ? null : Number(row.cost_color_per_meter),
      costColorPerM2: row.cost_color_per_m2 == null ? null : Number(row.cost_color_per_m2),
      costWhitePerM2: row.cost_white_per_m2 == null ? null : Number(row.cost_white_per_m2),
      costVarnishPerM2: row.cost_varnish_per_m2 == null ? null : Number(row.cost_varnish_per_m2),
    }));

    const directCostFloorFor = (requestedQuantity: number): number => {
      const q = Math.max(1, Math.floor(Number(requestedQuantity) || 1));
      const scale = q / Math.max(1, quantity);
      const uses: MaterialUse[] = [];
      if (includeMaterialCost) {
        if (normalizedConfig.material_id) {
          const materialQuantity = isMaterialMeterBased
            ? (materialMetersPerItem ?? 0) * q
            : usePagesMultiplier
              ? Math.max(1, q * sheetsPerItem)
              : Math.ceil(q / itemsPerSheet);
          uses.push({ materialId: Number(normalizedConfig.material_id), quantity: materialQuantity });
        }
        if (normalizedConfig.base_material_id) {
          uses.push({ materialId: Number(normalizedConfig.base_material_id), quantity: q });
        }
        for (const row of operationMaterials) {
          uses.push({ materialId: Number(row.material_id), quantity: row.quantity * scale });
        }
      }

      const mainSheets = usePagesMultiplier
        ? Math.max(1, q * sheetsPerItem)
        : Math.ceil(q / itemsPerSheet);
      const mainUsage = blockUnprinted
        ? { kind: 'none' as const }
        : printUsageFromParams({
            ...normalizedConfig,
            sheetsNeeded: isMaterialMeterBased ? 0 : mainSheets,
            sides: pricingSidesMode,
            layout: {
              ...layoutResult,
              sheetsNeeded: isMaterialMeterBased ? 0 : mainSheets,
              metersNeeded: (materialMetersPerItem ?? 0) * q,
              totalM2Needed: totalM2Needed > 0 ? totalM2Needed * scale : 0,
            },
          }, q, mainSheets, pricingSidesMode === 'duplex' ? 2 : 1);
      let total = materialDirectCost(uses, purchasePriceById) + printDirectCost(mainUsage, printRates);

      if (usePagesMultiplier && pageSplit.coverMode === 'separate' && pageSplit.coverPages > 0) {
        const coverSides =
          (normalizedConfig as { cover_print_sides_mode?: string }).cover_print_sides_mode ||
          multiPageStructure.cover?.print?.sides_mode ||
          normalizedConfig.print_sides_mode ||
          'single';
        const coverSheets = computeCoverSheetsTotal({
          rule: resolveCoverSheetRule(multiPageStructure),
          quantity: q,
          coverPages: pageSplit.coverPages,
          itemsPerSheet,
          sidesMode: coverSides,
        });
        if (includeMaterialCost) {
          const coverMaterialId = resolveCoverMaterialIdForPricing(multiPageStructure.cover, normalizedConfig as any);
          if (coverMaterialId > 0) uses.push({ materialId: coverMaterialId, quantity: coverSheets });
        }
        const coverUsage = printUsageFromParams({
          ...normalizedConfig,
          print_technology:
            (normalizedConfig as { cover_print_technology?: string }).cover_print_technology ||
            multiPageStructure.cover?.print?.technology_code ||
            normalizedConfig.print_technology,
          print_sides_mode: coverSides,
          uv_print: undefined,
          sheetsNeeded: coverSheets,
          sides: coverSides,
          layout: { sheetsNeeded: coverSheets },
        }, q, coverSheets, coverSides === 'duplex' ? 2 : 1);
        total = materialDirectCost(uses, purchasePriceById) + printDirectCost(mainUsage, printRates) + printDirectCost(coverUsage, printRates);
      }
      return Math.round(total * 100) / 100;
    };

    // 9. Множитель типа цены (priceType): standard, online, urgent, promo, special
    const priceTypeKey = String(
      (configuration as any).priceType ??
      (configuration as any).price_type ??
      (configuration as any).urgency ??
      'standard'
    ).trim().toLowerCase() || 'standard';
    const productMultiplier = simplifiedConfig.price_type_multipliers?.[priceTypeKey];
    const configuredMultiplier =
      productMultiplier != null && Number.isFinite(Number(productMultiplier))
        ? Number(productMultiplier)
        : undefined;
    const sheetMultiplier = sheetBlock
      ? sheetBlockPriceTypeMultiplier(priceTypeKey, simplifiedConfig.price_type_multipliers)
      : undefined;
    const pricingPolicy = await PriceTypeService.getPricingPolicy(priceTypeKey);
    const priceTypeMult =
      configuredMultiplier ??
      sheetMultiplier ??
      pricingPolicy.multiplier;
    if (priceTypeMult !== 1) {
      if (pricingPolicy.applyTarget === 'full_item') {
        logger.info('Применяем множитель типа цены ко всей позиции', { priceTypeKey, multiplier: priceTypeMult });
        printPrice *= priceTypeMult;
        materialPrice *= priceTypeMult;
        otherFinishingPrice *= priceTypeMult;
        bindingPrice *= priceTypeMult;
        coverPrice *= priceTypeMult;
        readyLidPrice *= priceTypeMult;
        subtotal = printPrice + materialPrice + otherFinishingPrice + bindingPrice + coverPrice + readyLidPrice;
        finalPrice = Math.round(subtotal * 100) / 100;
        pricePerUnit = quantity > 0 ? Math.round((finalPrice / quantity) * 100) / 100 : 0;
        if (printDetails) {
          printDetails.tier = { ...printDetails.tier, price: printDetails.tier.price * priceTypeMult };
          printDetails.priceForQuantity *= priceTypeMult;
        }
        tierPricesResult.forEach((t) => {
          t.total_price = Math.round(t.total_price * priceTypeMult * 100) / 100;
          t.unit_price = t.min_qty > 0
            ? Math.round((t.total_price / t.min_qty) * 10000) / 10000
            : t.unit_price;
        });
      } else {
        logger.info('Применяем множитель типа цены только к печати', { priceTypeKey, multiplier: priceTypeMult });
        printPrice *= priceTypeMult;
        coverPrice += coverPrintPrice * (priceTypeMult - 1);
        subtotal = printPrice + materialPrice + otherFinishingPrice + bindingPrice + coverPrice + readyLidPrice;
        finalPrice = Math.round(subtotal * 100) / 100;
        pricePerUnit = quantity > 0 ? Math.round((finalPrice / quantity) * 100) / 100 : 0;
        if (printDetails) {
          printDetails.tier = { ...printDetails.tier, price: printDetails.tier.price * priceTypeMult };
          printDetails.priceForQuantity *= priceTypeMult;
        }
        tierPricesResult.forEach((t) => {
          t.total_price = Math.round((t.total_price + t.print_price * (priceTypeMult - 1)) * 100) / 100;
          t.unit_price = t.min_qty > 0
            ? Math.round((t.total_price / t.min_qty) * 10000) / 10000
            : t.unit_price;
        });
      }
    }
    const directCostFloor = directCostFloorFor(quantity);
    if (directCostFloor > finalPrice) {
      const floorAdjustment = directCostFloor - finalPrice;
      printPrice += floorAdjustment;
      subtotal += floorAdjustment;
      finalPrice = directCostFloor;
      pricePerUnit = quantity > 0 ? Math.round((finalPrice / quantity) * 100) / 100 : 0;
      if (printDetails) printDetails.priceForQuantity += floorAdjustment;
      logger.warn('Итоговая цена поднята до полной себестоимости', {
        productId,
        quantity,
        directCostFloor,
        priceBeforeFloor: finalPrice - floorAdjustment,
      });
    }
    tierPricesResult.forEach((t) => {
      const tierFloor = directCostFloorFor(t.min_qty);
      if (tierFloor > t.total_price) t.total_price = tierFloor;
      t.unit_price = t.min_qty > 0
        ? Math.round((t.total_price / t.min_qty) * 10000) / 10000
        : t.unit_price;
      delete t.print_price;
    });

    return {
      productId,
      productName: product.name,
      quantity,
      selectedSize: {
        id: selectedSize.id,
        label: customTrimActive
          ? `${layoutTrim.width}×${layoutTrim.height} мм`
          : selectedSize.label,
        width_mm: customTrimActive ? layoutTrim.width : selectedSize.width_mm,
        height_mm: customTrimActive ? layoutTrim.height : selectedSize.height_mm,
      },
      actualTrimMm: { width: layoutTrim.width, height: layoutTrim.height },
      layoutBleedMm: resolvedBleedMm,
      selectedPrint: isUvFlatbedMode && normalizedConfig.print_technology
        ? {
            technology_code: normalizedConfig.print_technology,
            color_mode: 'color' as const,
            sides_mode: 'single' as const,
          }
        : normalizedConfig.print_technology && normalizedConfig.print_color_mode && normalizedConfig.print_sides_mode
          ? {
              technology_code: normalizedConfig.print_technology,
              color_mode: normalizedConfig.print_color_mode,
              sides_mode: normalizedConfig.print_sides_mode,
            }
          : undefined,
      selectedMaterial: normalizedConfig.material_id ? {
        material_id: normalizedConfig.material_id,
        material_name: materialName,
        density: materialDensity, //  Добавляем плотность материала
        paper_type_name: materialPaperTypeName, //  Добавляем display_name типа бумаги для установки materialType
      } : undefined,
      ...(resolvedMaterialPrint ? { resolvedMaterialPrint } : {}),
      selectedBaseMaterial: normalizedConfig.base_material_id && selectedBaseMaterialName ? {
        material_id: normalizedConfig.base_material_id,
        material_name: selectedBaseMaterialName,
      } : undefined,
      selectedFinishing: finishingDetails.map(d => ({
        service_id: d.service_id,
        service_name: d.service_name,
        price_unit: d.price_unit || 'per_item',
        units_per_item: quantity > 0 ? d.units_needed / quantity : 0,
      })),
      printPrice,
      materialPrice,
      finishingPrice: otherFinishingPrice + bindingPrice,
      subtotal,
      finalPrice,
      pricePerUnit,
      printDetails,
      ...(uvPrintDetails ? { uvPrintDetails } : {}),
      ...(rollWideM2Details ? { rollWideM2Details } : {}),
      materialDetails,
      baseMaterialDetails,
      finishingDetails: finishingDetails.length > 0 ? finishingDetails : undefined,
      ...(tierPricesResult.length > 0 ? { tier_prices: tierPricesResult } : {}),
      calculatedAt: new Date().toISOString(),
      calculationMethod: 'simplified',
      layout: layoutResult,
      warnings: warnings.length > 0 ? warnings : undefined,
      ...(usePagesMultiplier && multiPageStructure
        ? {
            breakdown: {
              coverPrice: Math.round(coverPrice * 100) / 100,
              readyLidPrice: Math.round(readyLidPrice * 100) / 100,
              innerBlockPrice: Math.round((printPrice + materialPrice) * 100) / 100,
              bindingPrice: Math.round(bindingPrice * 100) / 100,
              otherFinishingPrice: Math.round(otherFinishingPrice * 100) / 100,
            },
          }
        : {}),
      ...(operationMaterials.length > 0 ? { operationMaterials } : {}),
      ...(sheetHint?.lowerQuantity != null && sheetHint.higherQuantity != null
        ? {
            quantityRecommendation: {
              itemsPerSheet,
              pricedQuantity: quantity,
              lowerQuantity: sheetHint.lowerQuantity,
              higherQuantity: sheetHint.higherQuantity,
            },
          }
        : {}),
      tierVolumeForGrouping: usePagesMultiplier
        ? multipageTierPrintUnits
        : (plotterRollActive || isRollWideM2Mode) && materialMetersNeeded > 0
          ? Math.max(1, Math.floor(materialMetersNeeded))
          : isRollMeterage
            ? Math.max(1, Math.floor(metersNeeded))
            : isRollWideM2Mode
              ? Math.max(0.001, Math.round(totalM2Needed * 1000) / 1000)
              : quantity,
      ...(simplifiedConfig.fixed_unit_prices === true
        ? { suppressCartTierGrouping: true as const }
        : {}),
    };
  }
  
  /**
   * Строит цены за единицу по диапазонам тиража для выбранной конфигурации
   */
  private static buildTierPricesForConfig(ctx: {
    printPriceConfig: any;
    materialPricePerSheet: number;
    baseMaterialPricePerItem: number;
    serviceTiersMap: Map<string, SimplifiedQtyTier[]>;
    serviceLimitsMap?: Map<number, { min?: number; max?: number }>;
    finishingConfig: Array<{
      service_id: number;
      variant_id?: number;
      price_unit?: string;
      units_per_item?: number;
      quantity_scope?: FinishingQuantityScope;
    }>;
    selectedSize: SimplifiedSizeConfig;
    layoutCheck: any;
    itemsPerSheet: number;
    /** Шт/лист, на которых собран тариф. Для произвольного обреза не совпадает с раскладкой. */
    printTariffItemsPerSheet?: number;
    usePagesMultiplier: boolean;
    effectivePages: number;
    sheetsPerItem: number;
    billingModeMultiplier: number;
    configCutting: boolean;
    cuttingPricePerCut: number;
    cutsPerSheet: number;
    serviceTypesMap: Map<number, string>;
    servicePriceUnitMap?: Map<number, string>;
    serviceMeterBasisMap?: Map<number, 'knife_path' | 'feed'>;
    variantMeterBasisMap?: Map<number, 'knife_path' | 'feed'>;
    /** Текущее количество — добавляем в boundaries, чтобы «Цена» для выбранного тиража совпадала с итогом */
    currentQuantity?: number;
    /** false — таблица тиражей повторяет ступени шаблона, без интерполяции между порогами */
    sheetPrintSmoothing?: boolean;
    isRollPrint?: boolean;
    /** Рулонный метраж материала: roll printers / plotter roll / roll_wide_m2 */
    isRollMeterage?: boolean;
    metersPerItem?: number;
    knifePathByQty?: (q: number) => number;
    /** Лист: число листов на тираж q. Для тарифа «по числу листов». */
    sheetCountByQty?: (q: number) => number;
    /** Рулон: погонные метры подачи с раскладкой по ширине материала. null — разложить нельзя. */
    plotterRollFeedByQty?: (q: number) => number | null;
    /** Оси объёма для тиражных ступеней плоттера (synthetic PLOTTER_FIN_*) */
    plotterTierVolumeCtx?: {
      roll: { volumeTierBasis: PlotterVolumeTierBasis | null; meterBasis: 'knife_path' | 'feed' };
      sheet: { volumeTierBasis: PlotterVolumeTierBasis | null; meterBasis: 'knife_path' | 'feed' };
      pieceCutAreaTrimM2: number;
    };
    /** Отдельная обложка: страниц обложки на изделие (tier печати = блок + обложка). */
    /** Позиции печати обложки на тираж: ступень печати выбирается по блоку вместе с обложкой. */
    coverPrintUnitsByQty?: (quantity: number) => number;
    /** Контекст для finishing per_m2 (ширина рулона × подача). */
    rollConsumedAreaCtx?: {
      trimMm: { width: number; height: number };
      bleedMm: number;
      margins: { edgeMm: number; gapMm: number };
      rollWidthByFinKey: Map<string, number>;
    };
  }): Array<{ min_qty: number; max_qty?: number; unit_price: number; total_price: number; print_price: number }> {
    // Диапазоны ТОЛЬКО по раскладке листа: 1 лист, 2 листа, 3 листа... (itemsPerSheet, 2*itemsPerSheet, ...)
    const ips = Math.max(1, ctx.itemsPerSheet || 1);
    const boundaries = new Set<number>();

    if (ctx.isRollPrint || ctx.isRollMeterage) {
      // Рулонная печать: используем текущее кол-во + разумный шаг
      if (ctx.currentQuantity != null && ctx.currentQuantity > 0) {
        boundaries.add(ctx.currentQuantity);
      }
      boundaries.add(1);
    } else if (ctx.usePagesMultiplier) {
      // Многостраничные: границы по количеству изделий 1, 2, 3, ..., 10, 20, ...
      [1, 2, 3, 4, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].forEach((b) => boundaries.add(b));
      if (ctx.currentQuantity != null && ctx.currentQuantity > 0) {
        boundaries.add(ctx.currentQuantity);
      }
    } else {
      // Листовая печать: фиксированные границы по sheetsNeeded
      // print_prices.tiers — из центральных цен (min_sheets × itemsPerSheet), уже sheet-based
      if (ctx.printPriceConfig?.tiers?.length) {
        ctx.printPriceConfig.tiers.forEach((t: SimplifiedQtyTier) => {
          if (t.min_qty != null && Number.isFinite(t.min_qty)) boundaries.add(t.min_qty);
        });
      }
      boundaries.add(1); // от 1 шт
      // Fallback: генерируем по раскладке (1л, 2л, 3л...) до 150 листов
      if (boundaries.size <= 1) {
        const maxSheets = 150;
        for (let s = 1; s <= maxSheets; s++) {
          boundaries.add(s * ips);
        }
      }
      // Текущее количество — всегда добавляем, чтобы в таблице была строка с ценой для выбранного тиража
      if (ctx.currentQuantity != null && ctx.currentQuantity > 0) {
        boundaries.add(ctx.currentQuantity);
      }
    }

    const sorted = Array.from(boundaries).sort((a, b) => a - b);
    const result: Array<{ min_qty: number; max_qty?: number; unit_price: number; total_price: number; print_price: number }> = [];

    for (let i = 0; i < sorted.length; i++) {
      const q = sorted[i];
      const nextQ = sorted[i + 1];
      const maxQty = nextQ != null ? nextQ - 1 : undefined;

      let printPrice = 0;
      if (ctx.printPriceConfig?.tiers?.length) {
        const physicalSheets = ctx.usePagesMultiplier
          ? Math.max(1, q * ctx.sheetsPerItem)
          : Math.ceil(q / ctx.itemsPerSheet);
        const tariffItemsPerSheet = Math.max(1, ctx.printTariffItemsPerSheet || ctx.itemsPerSheet);
        const printTierQty =
          ctx.usePagesMultiplier || ctx.isRollPrint || ctx.isRollMeterage
            ? q
            : ctx.printTariffItemsPerSheet
              ? physicalSheets * tariffItemsPerSheet
              : sheetLayoutPrintTierQuantity(q, ctx.itemsPerSheet);
        const tier = this.findTierForQuantity(ctx.printPriceConfig.tiers, printTierQty);
        const priceForTier = tier ? this.getPriceForQuantityTier(tier) : 0;
        if (priceForTier > 0) {
          const printUnits = ctx.usePagesMultiplier
            ? computeMultipagePrintUnits(physicalSheets, ctx.itemsPerSheet)
            : q;
          let tierPrintUnits = printUnits;
          if (ctx.usePagesMultiplier && ctx.coverPrintUnitsByQty) {
            tierPrintUnits += ctx.coverPrintUnitsByQty(q);
          }
          const tierForPrint = ctx.usePagesMultiplier
            ? this.findTierForQuantity(ctx.printPriceConfig.tiers, tierPrintUnits)
            : tier;
          const unitPrice = tierForPrint ? this.getPriceForQuantityTier(tierForPrint) : priceForTier;
          const pricePerSheet = unitPrice * tariffItemsPerSheet;
          const discreteSheetTotal = physicalSheets * pricePerSheet;
          const smoothedTotal =
            ctx.sheetPrintSmoothing !== false &&
            !ctx.usePagesMultiplier &&
            !ctx.isRollPrint &&
            !ctx.isRollMeterage
              ? smoothedSheetPrintTotal(physicalSheets, ctx.printPriceConfig.tiers, tariffItemsPerSheet)
              : null;
          const basePrintPrice = ctx.usePagesMultiplier
            ? unitPrice * printUnits
            : (smoothedTotal ?? discreteSheetTotal);
          printPrice = basePrintPrice * ctx.billingModeMultiplier;
        }
      }

      let materialPrice = 0;
      if (ctx.materialPricePerSheet > 0) {
        if (ctx.isRollMeterage && (ctx.metersPerItem ?? 0) > 0) {
          const metersForQ = ctx.metersPerItem! * q;
          materialPrice = metersForQ * ctx.materialPricePerSheet * ctx.billingModeMultiplier;
        } else {
          const sheetsNeeded = ctx.usePagesMultiplier
            ? Math.max(1, q * ctx.sheetsPerItem)
            : Math.ceil(q / ctx.itemsPerSheet);
          materialPrice = sheetsNeeded * ctx.materialPricePerSheet * ctx.billingModeMultiplier;
        }
      }
      if (ctx.baseMaterialPricePerItem > 0) {
        materialPrice += ctx.baseMaterialPricePerItem * q;
      }

      let finishingPrice = 0;
      const sheetsForQ = ctx.usePagesMultiplier ? Math.max(1, q * ctx.sheetsPerItem) : Math.ceil(q / ctx.itemsPerSheet);
      const metersForQ = ctx.isRollMeterage && (ctx.metersPerItem ?? 0) > 0 ? ctx.metersPerItem! * q : 0;
      for (const finConfig of ctx.finishingConfig) {
        const mapKey = finConfig.variant_id ? `${finConfig.service_id}:${finConfig.variant_id}` : String(finConfig.service_id);
        const tiers = ctx.serviceTiersMap.get(mapKey);
        if (!tiers?.length) continue;
        const priceUnitFromDb = this.resolveFinishingPriceUnit(
          finConfig.service_id,
          finConfig,
          ctx.servicePriceUnitMap ?? new Map()
        );
        const isPerSheetOp = priceUnitFromDb === 'per_sheet';
        const isPerMeterOp = priceUnitFromDb === 'per_meter';
        const isPerM2Op = priceUnitFromDb === 'per_m2';
        const meterBasis =
          (finConfig.variant_id != null
            ? ctx.variantMeterBasisMap?.get(finConfig.variant_id)
            : undefined) ??
          ctx.serviceMeterBasisMap?.get(finConfig.service_id) ??
          'knife_path';
        const finKey = finishingFinKey(finConfig.service_id, finConfig.variant_id);
        const rca = ctx.rollConsumedAreaCtx;
        const trimForFin = rca?.trimMm ?? {
          width: Number(ctx.selectedSize?.width_mm) || 0,
          height: Number(ctx.selectedSize?.height_mm) || 0,
        };
        const bleedForFin = rca?.bleedMm ?? 0;
        const marginsForFin = rca?.margins ?? { edgeMm: 0, gapMm: 0 };
        const sidForMeters = Number(finConfig.service_id);
        const sheetBilledByCount =
          isPerMeterOp && sidForMeters === PLOTTER_FIN_SHEET && meterBasis === 'feed';
        const plotterRollFeed =
          isPerMeterOp && sidForMeters === PLOTTER_FIN_ROLL && meterBasis === 'feed'
            ? ctx.plotterRollFeedByQty?.(q)
            : undefined;
        const rawMeterUnits = sheetBilledByCount
          ? (ctx.sheetCountByQty?.(q) ?? 0)
          : plotterRollFeed != null
            ? plotterRollFeed
          : isPerMeterOp && meterBasis === 'feed'
            ? resolveWarehouseFeedMeters({
                rollWidthMm: rca?.rollWidthByFinKey.get(finKey) ?? null,
                layout: {
                  trimMm: trimForFin,
                  bleedMm: bleedForFin,
                  quantity: q,
                  margins: marginsForFin,
                },
                fallbackMeters: metersForQ,
              }).feedMeters
            : isPerMeterOp
              ? ctx.knifePathByQty?.(q) ?? 0
              : 0;
        const meterUnits = rawMeterUnits;
        const perSheetUnits = isPerSheetOp ? (ctx.isRollMeterage ? metersForQ : sheetsForQ) : 0;
        const unitsPerItem = finConfig.units_per_item ?? 1;
        const quantityScope = readFinishingQuantityScope(finConfig.quantity_scope);
        const totalCutsForOrder = Math.max(unitsPerItem, 0);
        let m2Units = 0;
        if (isPerM2Op) {
          m2Units = billedM2ForQuantity({
            rollWidthMm: rca?.rollWidthByFinKey.get(finKey),
            trimMm: trimForFin,
            bleedMm: bleedForFin,
            quantity: q,
            margins: marginsForFin,
          });
        }
        const limitsFin = ctx.serviceLimitsMap?.get(finConfig.service_id);
        const billedPerSheetTier =
          isPerSheetOp && limitsFin ? Math.max(perSheetUnits, limitsFin.min ?? 1) : perSheetUnits;
        const billedMeterTier =
          isPerMeterOp && limitsFin ? Math.max(meterUnits, limitsFin.min ?? 1) : meterUnits;
        const billedCutsTier =
          priceUnitFromDb === 'per_cut' && limitsFin
            ? Math.max(totalCutsForOrder, limitsFin.min ?? 1)
            : totalCutsForOrder;
        const billedM2Tier =
          isPerM2Op && limitsFin ? Math.max(m2Units, limitsFin.min ?? 0) : m2Units;
        const tierQty = isPerSheetOp
          ? billedPerSheetTier
          : isPerMeterOp
            ? billedMeterTier
            : priceUnitFromDb === 'per_cut' && quantityScope !== 'item'
              ? billedCutsTier
              : isPerM2Op
                ? billedM2Tier
                : q;
        const sidFin = Number(finConfig.service_id);
        const ptv = ctx.plotterTierVolumeCtx;
        const isPlotterMainCut = sidFin === PLOTTER_FIN_ROLL || sidFin === PLOTTER_FIN_SHEET;
        const tierBracketQty =
          isPlotterMainCut && ptv
            ? resolvePlotterTierVolumeQty({
                basis:
                  sidFin === PLOTTER_FIN_ROLL ? ptv.roll.volumeTierBasis : ptv.sheet.volumeTierBasis,
                tariffMeterBasis:
                  sidFin === PLOTTER_FIN_ROLL ? ptv.roll.meterBasis : ptv.sheet.meterBasis,
                knifePathM: ctx.knifePathByQty?.(q) ?? 0,
                feedM:
                  sidFin === PLOTTER_FIN_SHEET
                    ? (ctx.sheetCountByQty?.(q) ?? 0)
                    : sidFin === PLOTTER_FIN_ROLL
                      ? (ctx.plotterRollFeedByQty?.(q) ??
                        (ctx.isRollMeterage && (ctx.metersPerItem ?? 0) > 0
                          ? ctx.metersPerItem! * q
                          : 0))
                      : ctx.isRollMeterage && (ctx.metersPerItem ?? 0) > 0
                        ? ctx.metersPerItem! * q
                        : 0,
                cutAreaM2: ptv.pieceCutAreaTrimM2 * q,
              })
            : tierQty;
        const tier = isPlotterMainCut
          ? findPlotterVolumeTier(tiers, tierBracketQty) ?? this.findTierForQuantity(tiers, tierQty)
          : this.findTierForQuantity(tiers, tierQty);
        if (!tier) continue;
        const priceForTier = this.getPriceForQuantityTier(tier);
        const effectiveTierPrice = priceForTier;
        const priceUnit = priceUnitFromDb;
        const serviceMinQty = ctx.serviceLimitsMap?.get(finConfig.service_id)?.min ?? 0;
        if (isPerSheetOp) {
          finishingPrice += effectiveTierPrice * Math.max(perSheetUnits, serviceMinQty);
        } else if (priceUnit === 'per_meter') {
          finishingPrice += effectiveTierPrice * Math.max(meterUnits, serviceMinQty);
        } else if (priceUnit === 'per_cut' && quantityScope !== 'item') {
          const cuts = totalCutsForOrder === 0 ? 0 : Math.max(totalCutsForOrder, serviceMinQty);
          finishingPrice += effectiveTierPrice * cuts;
        } else if (priceUnit === 'per_m2') {
          finishingPrice += effectiveTierPrice * Math.max(m2Units, serviceMinQty);
        } else {
          finishingPrice +=
            effectiveTierPrice *
            resolveCountableFinishingUnits(priceUnit, q, unitsPerItem ?? 1, quantityScope);
        }
      }

      let cuttingPrice = 0;
      if (ctx.configCutting && ctx.cutsPerSheet > 0 && ctx.cuttingPricePerCut > 0) {
        cuttingPrice = ctx.cutsPerSheet * ctx.cuttingPricePerCut;
      }

      const total = printPrice + materialPrice + finishingPrice + cuttingPrice;
      const totalRounded = Math.round(total * 100) / 100;
      const unitPrice = q > 0 ? totalRounded / q : 0;
      // unit_price с 4 знаками: 646.47/1000=0.64647→0.6465, чтобы 1000×0.6465≈646.47 (не 0.65×1000=650)
      result.push({
        min_qty: q,
        max_qty: maxQty,
        unit_price: Math.round(unitPrice * 10000) / 10000,
        total_price: totalRounded,
        print_price: printPrice,
      });
    }
    return result;
  }

  /**
   * Единица учёта отделки: приоритет у справочника услуг (post_processing_services),
   * иначе из finishing в запросе (редкий fallback, если услуга не попала в выборку).
   * Шаблон продукта не должен переопределять БД — иначе устаревший per_item ломает per_sheet.
   */
  private static resolveFinishingPriceUnit(
    serviceId: number,
    finConfig: { price_unit?: string | null },
    servicePriceUnitMap: Map<number, string>
  ): string {
    const fromDb = servicePriceUnitMap.get(serviceId);
    if (fromDb != null && String(fromDb).trim() !== '') {
      return String(fromDb).trim().toLowerCase();
    }
    const cfg = finConfig?.price_unit;
    if (cfg != null && String(cfg).trim() !== '') {
      return String(cfg).trim().toLowerCase();
    }
    return 'per_item';
  }

  private static async calculateMultiPageCoverCost(ctx: {
    db: any;
    quantity: number;
    selectedSize: SimplifiedSizeConfig;
    includeMaterialCost: boolean;
    configuration: {
      material_id?: number;
      print_technology?: string;
      print_color_mode?: 'color' | 'bw';
      print_sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
      cover_material_id?: number;
      cover_print_technology?: string;
      cover_print_color_mode?: 'color' | 'bw';
      cover_print_sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
    };
    multiPageStructure: NonNullable<SimplifiedConfig['multiPageStructure']>;
    selectedTypeConfig?: SimplifiedTypeConfig;
    coverPages: number;
    itemsPerSheet: number;
    sidesMode: string;
    /** Объём для tier (блок + обложка); биллинг — по coverPrintUnits. */
    tierPrintUnits?: number;
    /** Куда писать, что у печати обложки нет цены. Таблица тиражей его не передаёт. */
    warnings?: string[];
  }): Promise<number> {
    const cover = ctx.multiPageStructure.cover;
    if (!cover || cover.mode !== 'separate' || ctx.coverPages < 1) return 0;

    const sidesMode =
      ctx.configuration.cover_print_sides_mode ||
      cover.print?.sides_mode ||
      ctx.sidesMode ||
      'duplex';
    const technologyCode =
      ctx.configuration.cover_print_technology ||
      cover.print?.technology_code ||
      ctx.configuration.print_technology;
    const colorMode =
      ctx.configuration.cover_print_color_mode ||
      cover.print?.color_mode ||
      ctx.configuration.print_color_mode ||
      'color';
    const coverMaterialId = resolveCoverMaterialIdForPricing(cover, ctx.configuration);
    const sheetRule = resolveCoverSheetRule(ctx.multiPageStructure);
    const coverSheetsTotal = computeCoverSheetsTotal({
      rule: sheetRule,
      quantity: ctx.quantity,
      coverPages: ctx.coverPages,
      itemsPerSheet: ctx.itemsPerSheet,
      sidesMode,
    });
    const coverPrintUnits = computeMultipagePrintUnits(
      coverSheetsTotal,
      coverLayoutPerSheet(sheetRule, ctx.itemsPerSheet),
    );

    let printPrice = 0;
    if (technologyCode) {
      const printPriceConfig = ctx.selectedSize.print_prices.find((p) =>
        String(p.technology_code || '').toLowerCase() === String(technologyCode).toLowerCase() &&
        String(p.color_mode || '').toLowerCase() === String(colorMode).toLowerCase() &&
        String(p.sides_mode || '').toLowerCase() === String(sidesMode).toLowerCase()
      );
      if (printPriceConfig?.tiers?.length) {
        const tierQty =
          ctx.tierPrintUnits != null && ctx.tierPrintUnits > 0
            ? ctx.tierPrintUnits
            : coverPrintUnits;
        const tier = this.findTierForQuantity(printPriceConfig.tiers, tierQty);
        const tierPrice = tier ? this.getPriceForQuantityTier(tier) : 0;
        if (tierPrice > 0) {
          printPrice = tierPrice * coverPrintUnits;
        }
      }
      if (!(printPrice > 0)) {
        const sidesLabel = sidesMode === 'single' ? 'односторонняя' : 'двухсторонняя';
        ctx.warnings?.push(
          `Печать обложки посчитана как 0: в печати размера нет цены в строке «${technologyCode}, ${colorMode === 'bw' ? 'ч/б' : 'цвет'}, ${sidesLabel}».`,
        );
      }
    }

    let materialPrice = 0;
    if (ctx.includeMaterialCost && coverMaterialId > 0) {
      const coverAllowed = getCoverAllowedMaterialIds(cover);
      const blockAllowed = ctx.selectedTypeConfig
        ? getEffectiveAllowedMaterialIds(ctx.selectedTypeConfig, ctx.selectedSize)
        : (ctx.selectedSize.allowed_material_ids ?? []);
      const allowed =
        coverAllowed.length > 0 ? coverAllowed : blockAllowed;
      const materialAllowed = allowed.length === 0 || allowed.includes(coverMaterialId);
      if (materialAllowed) {
        const material = await ctx.db.get(
          `SELECT sheet_price_single FROM materials WHERE id = ? AND is_active = 1`,
          [coverMaterialId]
        ) as { sheet_price_single?: number | null } | undefined;
        const sheetPrice = Number(material?.sheet_price_single ?? 0);
        materialPrice = sheetPrice * coverSheetsTotal;
      }
    }

    return Math.round((printPrice + materialPrice) * 100) / 100;
  }

  /**
   * Находит подходящий диапазон тиража для заданного количества
   */
  private static findTierForQuantity(
    tiers: SimplifiedQtyTier[],
    quantity: number
  ): SimplifiedQtyTier | null {
    if (!tiers || tiers.length === 0) {
      logger.warn('findTierForQuantity: tiers пустой', { quantity });
      return null;
    }
    
    // Сортируем по min_qty (от большего к меньшему)
    const sortedTiers = [...tiers].sort((a, b) => {
      if (b.min_qty !== a.min_qty) {
        return b.min_qty - a.min_qty;
      }
      // Если min_qty одинаковые, приоритет тем, у кого меньше max_qty
      if (a.max_qty === undefined && b.max_qty === undefined) return 0;
      if (a.max_qty === undefined) return 1;
      if (b.max_qty === undefined) return -1;
      return a.max_qty - b.max_qty;
    });
    
    logger.debug('findTierForQuantity: поиск диапазона', {
      quantity,
      tiersCount: sortedTiers.length,
      tiers: sortedTiers.map(t => ({ min_qty: t.min_qty, max_qty: t.max_qty, unit_price: t.unit_price }))
    });
    
    for (const tier of sortedTiers) {
      if (quantity >= tier.min_qty) {
        if (tier.max_qty === undefined || quantity <= tier.max_qty) {
          logger.debug('findTierForQuantity: найден диапазон', {
            quantity,
            tier: { min_qty: tier.min_qty, max_qty: tier.max_qty, unit_price: tier.unit_price }
          });
          return tier;
        }
      }
    }
    
    // Если не нашли, возвращаем первый (самый дешёвый)
    if (tiers.length > 0) {
      logger.warn('findTierForQuantity: не найден подходящий диапазон, возвращаем первый', {
        quantity,
        firstTier: { min_qty: tiers[0].min_qty, max_qty: tiers[0].max_qty, unit_price: tiers[0].unit_price }
      });
      return tiers[0];
    }
    
    return null;
  }
  
  /**
   * Определяет цену за единицу из диапазона
   * Использует unit_price, если доступен, иначе использует price или tier_prices для обратной совместимости
   */
  private static getPriceForQuantityTier(tier: SimplifiedQtyTier): number {
    // Приоритет: unit_price > price > tier_prices (для обратной совместимости)
    if (tier.unit_price !== undefined && tier.unit_price !== null) {
      return tier.unit_price;
    }
    
    // Обратная совместимость: используем price если unit_price нет
    if (tier.price !== undefined && tier.price !== null) {
      return tier.price;
    }
    
    // Обратная совместимость: используем первую цену из tier_prices, если доступна
    if (tier.tier_prices && tier.tier_prices.length > 0) {
      return tier.tier_prices[0] ?? 0;
    }
    
    return 0;
  }
}

