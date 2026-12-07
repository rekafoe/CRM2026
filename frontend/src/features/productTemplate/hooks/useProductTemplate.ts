import { useReducer } from 'react'

export type PriceRule = { min_qty: number; max_qty?: number; unit_price?: number; discount_percent?: number }

// Диапазон тиража с ценой за 1 ед.
export type SimplifiedQtyTier = { 
  min_qty: number; 
  max_qty?: number; 
  unit_price: number; // цена за 1 ед. для этого диапазона
}
export type SimplifiedPrintKey = { technology_code: string; color_mode: 'color' | 'bw'; sides_mode: 'single' | 'duplex' | 'duplex_bw_back' }
export type SimplifiedPrintPrice = SimplifiedPrintKey & { tiers: SimplifiedQtyTier[] }
export type SimplifiedMaterialPrice = { material_id: number; tiers: SimplifiedQtyTier[] }
export type SimplifiedFinishingPrice = {
  service_id: number;
  price_unit: 'per_sheet' | 'per_cut' | 'per_item' | 'fixed' | 'per_order' | 'per_meter' | 'per_m2' | 'per_hour';
  /**
   * per_item — на каждое изделие (тираж × units).
   * per_cut / fixed / per_order / per_hour — количество на заказ, без умножения на тираж.
   * per_sheet / per_meter / per_m2 считает раскладка.
   */
  units_per_item: number;
  /**
   * Как применять норму. Раньше это был price_unit шаблона: per_item = «за изделие».
   * run — один раз на весь тираж; item — на каждое изделие (тираж × норма).
   * Пусто — как у price_unit услуги, без смены раскладки.
   */
  quantity_scope?: 'run' | 'item';
  /** Всегда входит в расчёт с количеством из шаблона. */
  is_required?: boolean;
  /** Показывать обязательную услугу на сайте и давать выбрать вариант. Без флага она скрыта. */
  show_on_site?: boolean;
  //  tiers больше не храним в шаблоне - цены берутся из централизованной системы услуг
  // tiers оставлен только для обратной совместимости со старыми данными
  tiers?: SimplifiedQtyTier[]; // Опционально, только для чтения старых данных
  //  Поля для сложных операций с подтипами (например, ламинация)
  variant_id?: number; // ID варианта услуги (типа, например "Рулонная" или "Пакетная")
  subtype?: string; // Название подтипа (например, "глянец 32 мк")
  variant_name?: string; // Название варианта (типа, например "Рулонная")
  density?: string; // Плотность подтипа (например, "32 мк")
}
export type SimplifiedPagesConfig = {
  options: number[];
  default?: number;
  /** Разрешить ввод количества страниц вручную (не только из options). По умолчанию в калькуляторе — да, если не задано явно false */
  allowCustom?: boolean;
  min?: number;
  max?: number;
  /** Шаг для произвольного ввода (например 4 для брошюр) */
  step?: number;
}

export type MultiPageCoverMode = 'none' | 'self' | 'separate'

export type MultiPageBlockPrintConfig = {
  technology_code?: string;
  color_mode?: 'color' | 'bw';
  sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
}

export type UvPrintLayerKey = 'color' | 'white' | 'varnish'

export type SimplifiedUvPrintConfig = {
  mode: 'flatbed_m2'
  layers?: UvPrintLayerKey[]
  default_passes?: Partial<Record<UvPrintLayerKey, number>>
  dimensions_mode?: 'custom_only' | 'presets_and_custom'
}

export type SimplifiedRollM2Config = {
  mode: 'roll_wide_m2'
}

export type MultiPageStructureConfig = {
  /** Печатная обложка или готовая крышка. Переплёт — отдельная услуга bind. */
  coverChoice?: 'printed' | 'ready';
  notebook?: {
    /** Оператор вводит листы блока, а не итог страниц. */
    use_sheets?: boolean;
    /** Физические листы блока. 50 листов duplex = 100 страниц. */
    sheets?: number;
    white_material_id?: number;
    grid_material_id?: number;
    dot_material_id?: number;
  };
  readyLid?: {
    cover_material_ids?: number[];
    channel_material_ids?: number[];
  };
  innerBlock?: {
    pagesSource?: 'parameter' | 'fixed';
    fixedPages?: number;
    /** false — блок не печатается: бумага белая или с линовкой. Цена печати блока не считается. */
    printed?: boolean;
    print?: MultiPageBlockPrintConfig;
    material_id?: number;
  };
  cover?: {
    mode?: MultiPageCoverMode;
    /** Сколько страниц входит в общий тираж альбома (калькулятор «Страницы»). По умолчанию 4. */
    page_count?: number;
    /** Бумага кашируется на картон: лист обложки не режется раскладкой блока. */
    wrap?: boolean;
    /** Переплётный картон. Списание: 2 шт на изделие, перед и зад. */
    board_material_ids?: number[];
    board_material_id?: number;
    print?: MultiPageBlockPrintConfig;
    /** Разрешённые материалы обложки (отдельная обложка) */
    allowed_material_ids?: number[];
    material_id?: number;
    /** @deprecated для ценообразования — используйте page_count; листов на изделие (legacy) */
    qty_per_item?: number;
    /** Ламинация только листов обложки. Та же услуга в списке размера на блок не считается. */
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
}
export type DesignEditorMode = 'none' | 'single' | 'multipage' | 'photo_batch' | 'souvenir_3d'

/** Зона печати сувенирки (мм + GLB mesh). См. features/souvenir3d. */
export type ProductPrintAreaConfig = {
  id: string;
  label: string;
  widthMm: number;
  heightMm: number;
  modelUrl?: string;
  meshName: string;
  uvRect?: { u0: number; v0: number; u1: number; v1: number };
  procedural?: 'tshirt' | 'mug';
}

export type ProductPrepressConfig = {
  /** Дозаливка наружу от trim-формата, мм. */
  bleedMm?: number;
  /** Безопасная зона внутрь от trim-формата, мм. */
  safeZoneMm?: number;
  showBleed?: boolean;
  showTrim?: boolean;
  showSafeZone?: boolean;
  cutMarks?: boolean;
}

export type SimplifiedSizeConfig = {
  id: number | string;
  label: string;
  width_mm: number;
  height_mm: number;
  min_qty?: number;
  max_qty?: number;
  /** Отступ под резку (мм) с каждой стороны. По умолчанию 5 мм. Для плоттерной резки — 15 мм. */
  cut_margin_mm?: number;
  /** Зазор между стикерами при раскладке (мм). По умолчанию 2 мм. */
  cut_gap_mm?: number;
  /** Ручная норма вместимости (шт/лист). Если задана — перекрывает автоматический расчёт через cut_margin_mm / cut_gap_mm. */
  items_per_sheet_override?: number;
  default_print?: Partial<SimplifiedPrintKey>;
  print_prices: SimplifiedPrintPrice[];
  allowed_material_ids: number[];
  /** Если true — размер использует свой список материалов; иначе — общие материалы типа (common_allowed_material_ids) */
  use_own_materials?: boolean;
  /** Если true — размер использует свой список услуг; иначе — общие услуги типа (common_finishing) */
  use_own_finishing?: boolean;
  /** Материалы-основы (заготовки): футболки, кружки и т.п. — расход 1 шт на изделие */
  allowed_base_material_ids?: number[];
  material_prices: SimplifiedMaterialPrice[];
  finishing: SimplifiedFinishingPrice[];
}

export type ProductTypeId = number;

/** Тип продукта внутри одного продукта (например «Односторонние», «Дизайнерские») — свой набор полей и цен */
export type ProductTypeVariant = {
  id: ProductTypeId;
  name: string;
  /** Сегмент URL для подтипа на сайте (латиница, цифры, дефис); глобально не должен совпадать с route_key других продуктов и key других подтипов */
  key?: string;
  /** Имена полей калькулятора для этого типа (опционально; если пусто — все поля из схемы) */
  fieldNames?: string[];
  default?: boolean;
  /** Краткое описание для сайта (одна строка) */
  briefDescription?: string;
  /** Полное описание для страницы продукта на сайте */
  fullDescription?: string;
  /** Характеристики (список) */
  characteristics?: string[];
  /** Преимущества (список) */
  advantages?: string[];
  /** URL изображения подтипа для сайта */
  image_url?: string;
}

/** Предвыбранная операция для подтипа */
export type InitialOperation = {
  operation_id: number;
  variant_id?: number;
  subtype?: string;
}

/** Начальные значения калькулятора для подтипа (опционально; если поле не задано — авто-определение) */
export type SubtypeInitialDefaults = {
  size_id?: number | string;
  quantity?: number;
  material_id?: number;
  /** Материал-основа (заготовка): футболка, кружка — 1 шт на изделие */
  base_material_id?: number;
  sides_mode?: 'single' | 'duplex' | 'duplex_bw_back';
  /** Код технологии печати (digital_toner, offset и т.д.) */
  print_technology?: string;
  /** Режим цвета */
  color_mode?: 'color' | 'bw';
  /** Предвыбранные операции (ламинация, скругление и т.д. — берутся из finishing) */
  operations?: InitialOperation[];
  /** Резка стопой включена по умолчанию */
  cutting?: boolean;
  /** Резка обязательна (всегда включена, чекбокс недоступен) */
  cutting_required?: boolean;
  /** Фальцовка включена по умолчанию */
  folding?: boolean;
  /** Скругление углов включено по умолчанию */
  roundCorners?: boolean;
}

/** Конфиг одного типа: размеры и цены (печать, материалы, отделка) */
export type SimplifiedTypeConfig = {
  sizes: SimplifiedSizeConfig[];
  /** Общие материалы типа: используются всеми размерами, у которых use_own_materials !== true */
  common_allowed_material_ids?: number[];
  /** Общие услуги типа: используются размерами, у которых use_own_finishing !== true */
  common_finishing?: SimplifiedFinishingPrice[];
  /** Плоттерная резка — один блок подтипа */
  plotter?: {
    enabled?: boolean;
    mode?: 'sheet' | 'roll' | 'auto';
    roll_allowed_material_ids?: number[];
    mounting_film_material_id?: number;
  };
  pages?: SimplifiedPagesConfig;
  initial?: SubtypeInitialDefaults;
  /**
   * Подмножество типов цен для этого подтипа (ключи из справочника price_types).
   * Не задано или пусто — для подтипа действуют все типы цен, разрешённые для продукта.
   */
  allowed_price_types?: string[];
  /** УФ-планшет: расчёт по м², слои и дефолты проходов */
  uv_print?: SimplifiedUvPrintConfig;
  /** ШФП рулон: расчёт по total_m² с центральными ставками */
  roll_m2?: SimplifiedRollM2Config;
}

/**
 * Упрощённый конфиг продукта.
 * — Legacy: только sizes (и pages) — один «виртуальный» тип.
 * — С типами: types[] + typeConfigs[typeId] — у каждого типа свои размеры и цены.
 */
export type SimplifiedConfig = {
  sizes: SimplifiedSizeConfig[];
  /** Технология печати и конкретный SKU определяются по типу выбранного материала. */
  material_driven_printing?: boolean;
  pages?: SimplifiedPagesConfig;
  multiPageStructure?: MultiPageStructureConfig;
  /** Какой сценарий макетов открывать для продукта на сайте/в CRM. */
  design_editor_mode?: DesignEditorMode;
  /**
   * Многостраничный редактор: клиент не видит переключатель разворотов
   * и не может включить разворот. Макет открывается отдельными страницами.
   */
  lock_client_spreads?: boolean;
  /**
   * Зоны печати для souvenir_3d: мм + modelUrl/meshName.
   * designState.pageWidth/Height берутся из активной зоны.
   */
  printAreas?: ProductPrintAreaConfig[];
  /** ID автосозданного пустого design_template под printArea (souvenir_3d). */
  souvenirBlankTemplateId?: number;
  /** Общие настройки допечатной подготовки для редактора, preflight и production export. */
  prepress?: ProductPrepressConfig;
  /** Типы продукта (варианты): если заданы, у каждого типа свой конфиг в typeConfigs */
  types?: ProductTypeVariant[];
  /** Конфиг по типам: typeId -> размеры и цены */
  typeConfigs?: Record<string, SimplifiedTypeConfig>;
  /** Включить опцию «Резка» в калькуляторе: считает резы по раскладке (sheetsNeeded × cutsPerSheet), а не по тиражу */
  cutting?: boolean;
  /** Для двухсторонней печати считать как (односторонняя + материал) ×2, но списание материала не удваивать */
  duplex_as_single_x2?: boolean;
  /** Учитывать раскладку на лист: при false — 1 изделие на лист, без оптимизации (для крупноформатных и т.п.) */
  use_layout?: boolean;
  /** Учитывать стоимость материалов в итоговой цене: false = materialPrice не добавляется */
  include_material_cost?: boolean;
  /** Произвольный trim_size с тарифами по якорю (pricing_size_id / size_id) */
  allow_custom_trim?: boolean;
  /** Якорь тарифов по умолчанию, если сайт не передаёт pricing_size_id */
  custom_trim_pricing_size_id?: number | string;
  /** Дефолт дозаливки (мм) для расчёта раскладки, если не передан bleed_mm */
  default_bleed_mm?: number;
  /**
   * Если false и у материала нет sheet_width/height — ошибка вместо подбора SRA3/A3/A4.
   */
  allow_optimal_sheet_fallback?: boolean;
  /** Печать необязательна — только материал / плоттер без технологии печати */
  print_optional?: boolean;
  /** УФ-планшет (legacy без типов продукта) */
  uv_print?: SimplifiedUvPrintConfig;
  /** ШФП рулон (legacy без типов продукта) */
  roll_m2?: SimplifiedRollM2Config;
  /**
   * Множитель типа цены только этого продукта. Справочник price_types не меняется.
   * У блокнота листами пустые «срочная» и «стандартная» значат ×1 и ×0.5.
   */
  price_type_multipliers?: Record<string, number>;
}

function toTypeConfigKey(id: ProductTypeId): string {
  return String(id);
}

function parseLegacyTypeId(id: unknown, fallbackIndex: number): ProductTypeId {
  if (typeof id === 'number' && Number.isFinite(id)) return Math.trunc(id);
  if (typeof id === 'string') {
    const numeric = Number(id);
    if (Number.isFinite(numeric)) return Math.trunc(numeric);
  }
  // Стабильный fallback (не Date.now) — иначе каждый setSimplified плодит новый typeId.
  return fallbackIndex;
}

/** Копия allowed_price_types на каждый подтип — иначе один массив в памяти у всех typeConfigs ломает переключение чипов. */
function typeConfigWithOwnPriceTypes(cfg: SimplifiedTypeConfig): SimplifiedTypeConfig {
  if (!Array.isArray(cfg.allowed_price_types)) return { ...cfg };
  return { ...cfg, allowed_price_types: cfg.allowed_price_types.slice() };
}

function normalizeSimplifiedTypeIds(value: SimplifiedConfig): SimplifiedConfig {
  if (!Array.isArray(value.types) || value.types.length === 0) {
    if (value.typeConfigs && typeof value.typeConfigs === 'object') {
      return {
        ...value,
        typeConfigs: Object.fromEntries(
          Object.entries(value.typeConfigs).map(([k, cfg]) => [k, typeConfigWithOwnPriceTypes(cfg)])
        ),
      }
    }
    return value
  }

  const sourceTypeConfigs: Record<string, SimplifiedTypeConfig> =
    value.typeConfigs && typeof value.typeConfigs === 'object' ? value.typeConfigs : {}

  const usedNewIds = new Set<ProductTypeId>()
  const desiredIds = value.types.map((t, index) => parseLegacyTypeId((t as any).id, index + 1))
  const uniqueNewIds: ProductTypeId[] = desiredIds.map((id) => {
    let candidate = id
    let guard = 0
    while (usedNewIds.has(candidate) && guard < 100000) {
      candidate += 1
      guard += 1
    }
    usedNewIds.add(candidate)
    return candidate
  })

  const normalizedTypes = value.types.map((t, index) => ({ ...t, id: uniqueNewIds[index] }))

  const firstIndexByOldKey = new Map<string, number>()
  value.types.forEach((t, index) => {
    const ok = String((t as any).id)
    if (!firstIndexByOldKey.has(ok)) firstIndexByOldKey.set(ok, index)
  })

  const rowOldKeys = new Set(value.types.map((t) => String((t as any).id)))
  const normalizedTypeConfigs: Record<string, SimplifiedTypeConfig> = {}

  for (let i = 0; i < value.types.length; i++) {
    const oldKey = String((value.types[i] as any).id)
    const newKey = toTypeConfigKey(uniqueNewIds[i])
    const rawCfg = sourceTypeConfigs[oldKey]
    const isDuplicateRow = firstIndexByOldKey.get(oldKey) !== i
    let base: SimplifiedTypeConfig
    if (rawCfg != null) {
      base = isDuplicateRow ? (JSON.parse(JSON.stringify(rawCfg)) as SimplifiedTypeConfig) : { ...rawCfg }
    } else {
      base = { sizes: [] }
    }
    normalizedTypeConfigs[newKey] = typeConfigWithOwnPriceTypes(base)
  }

  for (const [oldKey, cfg] of Object.entries(sourceTypeConfigs)) {
    if (rowOldKeys.has(oldKey)) continue
    if (Object.prototype.hasOwnProperty.call(normalizedTypeConfigs, oldKey)) continue
    normalizedTypeConfigs[oldKey] = typeConfigWithOwnPriceTypes(cfg as SimplifiedTypeConfig)
  }

  return {
    ...value,
    types: normalizedTypes,
    typeConfigs: normalizedTypeConfigs,
  };
}

export interface TemplateState {
  meta: {
    name: string
    description: string
    icon: string
    operator_percent: string
    category_id?: number
    /** ЧПУ продукта; сохраняется через updateProduct вместе с основными полями */
    route_key?: string
  }
  trim_size: { width: string; height: string }
  print_sheet: { preset: 'SRA3' | 'A3' | 'А4' | '' ; width: string; height: string }
  constraints: {
    materials: {
      allowedCategoriesCsv: string
      densityMin: string
      densityMax: string
      finishesCsv: string
      onlyPaper: boolean
    }
    overrides: {
      includeIds: number[] // Старое поле для обратной совместимости
      allowedPaperTypes: string[] // Новое поле для типов бумаги из склада
      allowedPriceTypes: string[] // Ключи из справочника price_types; пусто — без ограничения на уровне продукта
    }
  }
  finishing: Array<{ name: string }>
  packaging: Array<{ name: string }>
  print_run: { enabled: boolean; min: number | ''; max: number | '' }
  price_rules: PriceRule[]
  simplified: SimplifiedConfig
  test: { qty: number; params: Record<string, any>; paramsJson: string }
}

type Action =
  | { type: 'setTrim'; field: 'width' | 'height'; value: string }
  | { type: 'reset' }
  | { type: 'setMeta'; patch: Partial<TemplateState['meta']> }
  | { type: 'setFinishing'; value: Array<{ name: string }> }
  | { type: 'setPackaging'; value: Array<{ name: string }> }
  | { type: 'setRun'; patch: Partial<TemplateState['print_run']> }
  | { type: 'setPrintSheet'; patch: Partial<TemplateState['print_sheet']> }
  | { type: 'setMaterialsConstraints'; patch: Partial<TemplateState['constraints']['materials']> }
  | { type: 'setOverrides'; patch: Partial<TemplateState['constraints']['overrides']> }
  | { type: 'setRules'; value: PriceRule[] }
  | { type: 'setSimplified'; value: SimplifiedConfig }
  | { type: 'addRule'; rule: PriceRule }
  | { type: 'updateRule'; index: number; patch: Partial<PriceRule> }
  | { type: 'removeRule'; index: number }
  | { type: 'setTestQty'; value: number }
  | { type: 'setTestParams'; value: Record<string, any> }
  | { type: 'setTestJson'; value: string }

function reducer(state: TemplateState, action: Action): TemplateState {
  switch (action.type) {
    case 'reset':
      return useProductTemplateInitial()
    case 'setTrim':
      return { ...state, trim_size: { ...state.trim_size, [action.field]: action.value } }
    case 'setMeta':
      return { ...state, meta: { ...state.meta, ...action.patch } }
    case 'setFinishing':
      return { ...state, finishing: action.value }
    case 'setPrintSheet':
      return { ...state, print_sheet: { ...state.print_sheet, ...action.patch } }
    case 'setMaterialsConstraints':
      return { ...state, constraints: { ...state.constraints, materials: { ...state.constraints.materials, ...action.patch } } }
    case 'setOverrides':
      return { ...state, constraints: { ...state.constraints, overrides: { ...state.constraints.overrides, ...action.patch } } }
    case 'setPackaging':
      return { ...state, packaging: action.value }
    case 'setRun':
      return { ...state, print_run: { ...state.print_run, ...action.patch } }
    case 'setRules':
      return { ...state, price_rules: action.value }
    case 'setSimplified':
      return { ...state, simplified: normalizeSimplifiedTypeIds(action.value) }
    case 'addRule':
      return { ...state, price_rules: [...state.price_rules, action.rule] }
    case 'updateRule':
      return { ...state, price_rules: state.price_rules.map((r, i) => (i === action.index ? { ...r, ...action.patch } : r)) }
    case 'removeRule':
      return { ...state, price_rules: state.price_rules.filter((_, i) => i !== action.index) }
    case 'setTestQty':
      return { ...state, test: { ...state.test, qty: action.value } }
    case 'setTestParams':
      return { ...state, test: { ...state.test, params: action.value, paramsJson: JSON.stringify(action.value) } }
    case 'setTestJson':
      return { ...state, test: { ...state.test, paramsJson: action.value } }
    default:
      return state
  }
}

export function useProductTemplateInitial(): TemplateState {
  return {
    meta: { name: '', description: '', icon: '', operator_percent: '', route_key: '' },
    trim_size: { width: '', height: '' },
    print_sheet: { preset: '', width: '', height: '' },
    constraints: {
      materials: { allowedCategoriesCsv: '', densityMin: '', densityMax: '', finishesCsv: '', onlyPaper: true },
      overrides: { includeIds: [], allowedPaperTypes: [], allowedPriceTypes: [] }
    },
    finishing: [],
    packaging: [],
    print_run: { enabled: false, min: '', max: '' },
    price_rules: [],
    simplified: {
      sizes: buildDefaultSizes(),
      pages: { options: [] },
      design_editor_mode: 'none',
      prepress: {
        bleedMm: 2,
        safeZoneMm: 5,
        showBleed: true,
        showTrim: true,
        showSafeZone: true,
        cutMarks: true,
      },
      duplex_as_single_x2: false,
      include_material_cost: true,
    },
    test: { qty: 100, params: {}, paramsJson: '{}' }
  }
}

/** Сортировка размеров от меньшего к большему по площади (ширина×высота), затем по ширине, затем по высоте */
export function sortSizesByArea(sizes: SimplifiedSizeConfig[]): SimplifiedSizeConfig[] {
  return [...sizes].sort((a, b) => {
    if ((a.width_mm ?? 0) !== (b.width_mm ?? 0)) return (a.width_mm ?? 0) - (b.width_mm ?? 0)
    return (a.height_mm ?? 0) - (b.height_mm ?? 0)
  })
}

/** Конфиг текущего типа или legacy (sizes/pages из корня) */
export function getEffectiveConfig(value: SimplifiedConfig, selectedTypeId: ProductTypeId | null): SimplifiedTypeConfig {
  if (value.types?.length && value.typeConfigs && selectedTypeId) {
    return value.typeConfigs[toTypeConfigKey(selectedTypeId)] ?? { sizes: [], pages: value.pages }
  }
  return { sizes: value.sizes, pages: value.pages }
}

/** Эффективный список разрешённых материалов для размера: свои или общие типа (по флагу use_own_materials) */
export function getEffectiveAllowedMaterialIds(typeConfig: SimplifiedTypeConfig, size: SimplifiedSizeConfig): number[] {
  const common = typeConfig.common_allowed_material_ids
  if (size.use_own_materials === true) return size.allowed_material_ids ?? []
  if (size.use_own_materials === false) return common ?? []
  return (common != null && common.length > 0) ? common : (size.allowed_material_ids ?? [])
}

/** Эффективный список услуг размера: свои или общие типа (по флагу use_own_finishing) */
export function getEffectiveFinishing(
  typeConfig: SimplifiedTypeConfig | null | undefined,
  size: SimplifiedSizeConfig | null | undefined,
): SimplifiedFinishingPrice[] {
  if (!size) return []
  const common = typeConfig?.common_finishing
  if (size.use_own_finishing === true) return size.finishing ?? []
  if (size.use_own_finishing === false) return common ?? []
  return (common != null && common.length > 0) ? common : (size.finishing ?? [])
}

export function generateTypeId(): ProductTypeId {
  return Date.now() + Math.floor(Math.random() * 1000)
}

export function generateSizeId(): number {
  return Date.now() + Math.floor(Math.random() * 1000)
}

/** Стандартные диапазоны тиража: 1, 5, 10, 50, 100, 500, 1000 */
const DEFAULT_TIER_BOUNDARIES = [1, 5, 10, 50, 100, 500, 1000]

function buildDefaultPrintTiers(): SimplifiedQtyTier[] {
  const tiers: SimplifiedQtyTier[] = []
  for (let i = 0; i < DEFAULT_TIER_BOUNDARIES.length; i++) {
    const min_qty = DEFAULT_TIER_BOUNDARIES[i]
    const max_qty = i < DEFAULT_TIER_BOUNDARIES.length - 1
      ? DEFAULT_TIER_BOUNDARIES[i + 1] - 1
      : undefined
    tiers.push({ min_qty, max_qty, unit_price: 0 })
  }
  return tiers
}

/** Лазерный профессиональный — тип печати по умолчанию для подтипа (laser_prof или laser_sheet) */
const DEFAULT_PRINT_TECHNOLOGY = 'laser_prof'

function buildDefaultPrintPrices(): SimplifiedPrintPrice[] {
  const tiers = buildDefaultPrintTiers()
  return [
    { technology_code: DEFAULT_PRINT_TECHNOLOGY, color_mode: 'color', sides_mode: 'single', tiers: [...tiers] },
    { technology_code: DEFAULT_PRINT_TECHNOLOGY, color_mode: 'color', sides_mode: 'duplex', tiers: [...tiers] },
    { technology_code: DEFAULT_PRINT_TECHNOLOGY, color_mode: 'bw', sides_mode: 'single', tiers: [...tiers] },
    { technology_code: DEFAULT_PRINT_TECHNOLOGY, color_mode: 'bw', sides_mode: 'duplex', tiers: [...tiers] },
  ]
}

/** Стандартные размеры: A4, A5, A6 */
const DEFAULT_SIZES_SPEC: Array<{ label: string; width_mm: number; height_mm: number }> = [
  { label: 'A4', width_mm: 210, height_mm: 297 },
  { label: 'A5', width_mm: 148, height_mm: 210 },
  { label: 'A6', width_mm: 105, height_mm: 148 },
]

export function buildDefaultSizes(): SimplifiedSizeConfig[] {
  const printPrices = buildDefaultPrintPrices()
  return DEFAULT_SIZES_SPEC.map((spec) => ({
    id: generateSizeId(),
    label: spec.label,
    width_mm: spec.width_mm,
    height_mm: spec.height_mm,
    print_prices: printPrices.map((p) => ({
      ...p,
      tiers: p.tiers.map((t) => ({ ...t })),
    })),
    allowed_material_ids: [],
    material_prices: [],
    finishing: [],
  }))
}

export default function useProductTemplate() {
  return useReducer(reducer, undefined as unknown as TemplateState, useProductTemplateInitial)
}


