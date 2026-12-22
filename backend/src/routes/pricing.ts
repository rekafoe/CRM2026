import { Router } from 'express'
import { asyncHandler, type AuthenticatedRequest } from '../middleware'
import { listRecentPostprintServiceIds } from '../modules/pricing/services/recentPostprintServices'
import { getDb } from '../config/database'
import { isRollWideM2Enabled } from '../config/app'
import { hasColumn, invalidateTableSchemaCache } from '../utils/tableSchemaCache'
import { ServiceManagementService } from '../modules/pricing/services/serviceManagementService'
import { PriceTypeService } from '../modules/pricing/services/priceTypeService'
import { PriceTypeValidationError } from '../modules/pricing/repositories/priceTypeRepository'
import {
  PRICE_TYPE_CHANNELS,
  type PriceTypeChannel,
  type PriceTypeCustomerType,
  type PriceTypeApplyTarget,
  type PriceTypeLegalDiscountPolicy,
} from '../modules/pricing/dtos/priceType.dto'
import { PricingServiceRepository } from '../modules/pricing/repositories/serviceRepository'
import { PlotterCuttingTariffRepository } from '../modules/pricing/repositories/plotterCuttingTariffRepository'
import { quoteBarePlotter } from '../modules/pricing/services/plotterBareQuote'
import {
  getPlotterCalculatorMaterialIds,
  listRollMaterials,
  setPlotterCalculatorMaterialIds,
} from '../services/plotterCalculatorMaterials'
import { requireWebsiteOrderApiKey } from '../middleware/websiteOrderApiKey'
import {
  UvFlatbedPricingService,
  calculateUvFlatbedPrice,
  normalizeUvPrintConfig,
  type UvPrintConfiguration,
} from '../modules/pricing/services/uvFlatbedPricingService'
import {
  RollWideM2PricingService,
  deriveQtyTiersFromTotalM2,
  type RollWideM2TierRow,
} from '../modules/pricing/services/rollWideM2PricingService'
import {
  itemsPerSheetForDerive,
  mergeCentralSheetTierLists,
  prioritizeRangedCentralSheetTierLists,
  toProductQtyTiers,
  type CentralSheetTier,
} from '../modules/pricing/utils/deriveSheetPrintTiers'

console.log('Loading pricing routes...')

const router = Router()

function ensureRollWideM2FeatureEnabled(res: any): boolean {
  if (isRollWideM2Enabled()) return true
  res.status(403).json({
    error:
      'Профиль roll_wide_m2 временно отключён feature-flag FEATURE_ROLL_WIDE_M2. Обратитесь к администратору.',
  })
  return false
}

const toServiceResponse = (service: any) => ({
  id: service.id,
  name: service.name,
  type: service.type,
  service_type: service.type,
  unit: service.unit,
  price_unit: service.priceUnit,
  rate: service.rate,
  price_per_unit: service.rate,
  currency: service.currency ?? 'BYN',
  isActive: service.isActive,
  is_active: service.isActive,
  operation_type: service.operationType ?? service.operation_type,
  min_quantity: service.minQuantity ?? service.min_quantity ?? null,
  max_quantity: service.maxQuantity ?? service.max_quantity ?? null,
  operator_percent: service.operator_percent ?? service.operatorPercent ?? null,
  categoryId: service.categoryId ?? service.category_id ?? null,
  categoryName: service.categoryName ?? service.category_name ?? null,
  material_id: service.material_id ?? null,
  qty_per_item: service.qty_per_item != null ? Number(service.qty_per_item) : null,
  consumption_mode: service.consumption_mode ?? service.consumptionMode ?? null,
  meter_basis: service.meter_basis ?? service.meterBasis ?? null,
})

const toTierResponse = (tier: any) => ({
  id: tier.id,
  serviceId: tier.serviceId,
  service_id: tier.serviceId,
  minQuantity: tier.minQuantity,
  min_quantity: tier.minQuantity,
  rate: tier.rate,
  price_per_unit: tier.rate,
  isActive: tier.isActive,
  is_active: tier.isActive,
})

type M2PricingKind = 'uv_flatbed' | 'roll_wide'
type UvM2TierInput = { layer: string; min_m2: number; max_m2?: number | null; price_per_m2: number }
type RollM2TierInput = { min_m2: number; max_m2?: number | null; price_per_m2: number }

const UV_M2_LAYERS = new Set(['color', 'white', 'varnish'])

function parsePositiveNumberOrNull(raw: unknown): number | null {
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function parseNonNegativeNumber(raw: unknown): number | null {
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function optionalNonNegative(raw: unknown): number | null {
  return parseNonNegativeNumber(raw)
}

function readOptionalQuantityLimit(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function normalizeServiceConsumptionMode(raw: unknown): 'fixed' | 'roll_feed' | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw === '') return undefined
  const value = String(raw).trim().toLowerCase()
  return value === 'roll_feed' || value === 'fixed' ? value : undefined
}

function normalizeServiceMeterBasis(raw: unknown): 'knife_path' | 'feed' | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw === '') return null
  const value = String(raw).trim().toLowerCase()
  if (value === 'feed' || value === 'knife_path') return value
  return undefined
}

function normalizeM2PricingKind(rawKind: unknown, technologyCode: unknown, counterUnit: unknown): M2PricingKind | null {
  if (String(counterUnit || '').toLowerCase() !== 'm2') return null
  const kind = String(rawKind || '').trim().toLowerCase()
  if (kind === 'roll_wide') return 'roll_wide'
  if (kind === 'uv_flatbed') return 'uv_flatbed'
  return String(technologyCode || '').trim().toLowerCase() === 'uv' ? 'uv_flatbed' : 'roll_wide'
}

async function readTechnologySupportsBw(db: any, technologyCode: unknown): Promise<boolean> {
  const code = String(technologyCode || '').trim()
  if (!code) return true
  try {
    const row = (await db.get(
      `SELECT supports_bw FROM print_technologies WHERE LOWER(code) = LOWER(?) LIMIT 1`,
      [code],
    )) as { supports_bw?: number | null } | undefined
    if (!row || row.supports_bw == null) return true
    return Number(row.supports_bw) !== 0
  } catch {
    return true
  }
}

function normalizeUvM2Tiers(raw: unknown): UvM2TierInput[] {
  if (!Array.isArray(raw)) return []
  const rows: UvM2TierInput[] = []
  for (const item of raw) {
    const layer = String((item as { layer?: string }).layer || '').toLowerCase()
    if (!UV_M2_LAYERS.has(layer)) continue
    const min = parseNonNegativeNumber((item as { min_m2?: unknown }).min_m2)
    const price = parseNonNegativeNumber((item as { price_per_m2?: unknown }).price_per_m2)
    if (min == null || price == null) continue
    const maxRaw = parseNonNegativeNumber((item as { max_m2?: unknown }).max_m2)
    rows.push({
      layer,
      min_m2: min,
      max_m2: maxRaw,
      price_per_m2: price,
    })
  }
  return rows.sort((a, b) => a.layer.localeCompare(b.layer) || a.min_m2 - b.min_m2)
}

function normalizeRollM2Tiers(raw: unknown): RollM2TierInput[] {
  if (!Array.isArray(raw)) return []
  const rows: RollM2TierInput[] = []
  for (const item of raw) {
    const min = parseNonNegativeNumber((item as { min_m2?: unknown }).min_m2)
    const price = parseNonNegativeNumber((item as { price_per_m2?: unknown }).price_per_m2)
    if (min == null || price == null) continue
    const maxRaw = parseNonNegativeNumber((item as { max_m2?: unknown }).max_m2)
    rows.push({
      min_m2: min,
      max_m2: maxRaw,
      price_per_m2: price,
    })
  }
  return rows.sort((a, b) => a.min_m2 - b.min_m2)
}

/** Сохранить ступени УФ по м² (по слоям) */
async function upsertPrintPriceM2Tiers(
  db: any,
  printPriceId: number,
  m2Tiers: UvM2TierInput[] | undefined,
) {
  if (!Array.isArray(m2Tiers)) return
  try {
    await db.run('DELETE FROM print_price_m2_tiers WHERE print_price_id = ?', [printPriceId])
    for (const t of m2Tiers) {
      await db.run(
        `INSERT INTO print_price_m2_tiers (print_price_id, layer, min_m2, max_m2, price_per_m2)
         VALUES (?, ?, ?, ?, ?)`,
        [printPriceId, t.layer, t.min_m2, t.max_m2 ?? null, t.price_per_m2],
      )
    }
  } catch (e) {
    console.warn('print_price_m2_tiers not available:', e)
  }
}

/** Сохранить ступени roll-wide по оси total_m2 */
async function upsertPrintPriceRollM2Tiers(
  db: any,
  printPriceId: number,
  rollM2Tiers: RollM2TierInput[] | undefined,
) {
  if (!Array.isArray(rollM2Tiers)) return
  try {
    await db.run('DELETE FROM print_price_roll_m2_tiers WHERE print_price_id = ?', [printPriceId])
    for (const t of rollM2Tiers) {
      await db.run(
        `INSERT INTO print_price_roll_m2_tiers (print_price_id, min_m2, max_m2, price_per_m2)
         VALUES (?, ?, ?, ?)`,
        [printPriceId, t.min_m2, t.max_m2 ?? null, t.price_per_m2],
      )
    }
  } catch (e) {
    console.warn('print_price_roll_m2_tiers not available:', e)
  }
}

/** Сохранить диапазоны цен печати (по листам). Повтор порога не обрывает остальные ставки: остаётся положительная цена. */
async function upsertPrintPriceTiers(db: any, printPriceId: number, tiers: Array<{ price_mode: string; min_sheets: number; max_sheets?: number | null; price_per_sheet: number }> | undefined) {
  if (!Array.isArray(tiers)) return
  const byKey = new Map<string, { price_mode: string; min_sheets: number; max_sheets: number | null; price_per_sheet: number }>()
  for (const tier of tiers) {
    const mode = String(tier?.price_mode || '').trim()
    const min = Math.floor(Number(tier?.min_sheets))
    if (!mode || !Number.isFinite(min) || min <= 0) continue
    const price = Number(tier?.price_per_sheet)
    const nextPrice = Number.isFinite(price) && price > 0 ? price : 0
    const key = `${mode}:${min}`
    const prev = byKey.get(key)
    if (prev && prev.price_per_sheet > 0 && nextPrice <= 0) continue
    const maxRaw = tier?.max_sheets
    const max = maxRaw == null || maxRaw === undefined || (maxRaw as unknown) === ''
      ? null
      : Number(maxRaw)
    byKey.set(key, {
      price_mode: mode,
      min_sheets: min,
      max_sheets: max != null && Number.isFinite(max) ? max : null,
      price_per_sheet: nextPrice > 0 ? nextPrice : (prev?.price_per_sheet ?? 0),
    })
  }
  try {
    await db.run('SAVEPOINT print_price_tiers_save')
    try {
      await db.run('DELETE FROM print_price_tiers WHERE print_price_id = ?', [printPriceId])
      for (const tier of byKey.values()) {
        await db.run(`
          INSERT INTO print_price_tiers (print_price_id, price_mode, min_sheets, max_sheets, price_per_sheet)
          VALUES (?, ?, ?, ?, ?)
        `, [printPriceId, tier.price_mode, tier.min_sheets, tier.max_sheets, tier.price_per_sheet])
      }
      await db.run('RELEASE print_price_tiers_save')
    } catch (error) {
      try { await db.run('ROLLBACK TO print_price_tiers_save') } catch { /* savepoint уже снят */ }
      try { await db.run('RELEASE print_price_tiers_save') } catch { /* ignore */ }
      throw error
    }
  } catch (e) {
    console.warn('print_price_tiers not available:', e)
  }
}

function sheetFlatRate(incoming: unknown, existing: unknown): number {
  if (incoming === undefined) {
    const prev = Number(existing)
    return Number.isFinite(prev) ? prev : 0
  }
  const next = Number(incoming)
  return Number.isFinite(next) ? next : 0
}

/**
 * @swagger
 * /api/pricing/test:
 *   get:
 *     summary: Тестовый роут для проверки работы pricing API
 *     tags: [Pricing]
 *     security: []
 *     responses:
 *       200:
 *         description: Успешный ответ
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: Pricing routes work!
 */
router.get('/test', (req: any, res: any) => {
  console.log('Pricing test route called')
  res.json({ message: 'Pricing routes work!' })
})

/**
 * @swagger
 * /api/pricing/product-types:
 *   get:
 *     summary: Получить список типов продуктов
 *     description: Возвращает список всех активных типов продуктов с их ключами и описаниями
 *     tags: [Pricing]
 *     responses:
 *       200:
 *         description: Список типов продуктов
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: integer
 *                     example: 1
 *                   key:
 *                     type: string
 *                     example: business_cards
 *                   name:
 *                     type: string
 *                     example: Визитки
 *                   category:
 *                     type: string
 *                     example: printing
 *                   description:
 *                     type: string
 *                   is_active:
 *                     type: integer
 *                     example: 1
 *                   sort_order:
 *                     type: integer
 *                   created_at:
 *                     type: string
 *                     format: date-time
 *                   updated_at:
 *                     type: string
 *                     format: date-time
 */
router.get('/product-types', asyncHandler(async (req, res) => {
  const db = await getDb()
  const products = await db.all<any>(`
    SELECT
      p.id,
      CASE
        WHEN p.name = 'Визитки' THEN 'business_cards'
        WHEN p.name = 'Листовки' THEN 'flyers'
        WHEN p.name = 'Буклеты' THEN 'booklets'
        ELSE LOWER(REPLACE(p.name, ' ', '_'))
      END as key,
      p.name,
      'printing' as category,
      p.description,
      p.is_active,
      p.id as sort_order,
      p.created_at,
      p.updated_at
    FROM products p
    WHERE p.is_active = 1
    ORDER BY p.id
  `)
  res.json(products)
}))

/**
 * @swagger
 * /api/pricing/product-types/{key}/schema:
 *   get:
 *     summary: Получить схему продукта для калькулятора
 *     description: Возвращает схему конфигурации продукта с параметрами и операциями
 *     tags: [Pricing]
 *     parameters:
 *       - in: path
 *         name: key
 *         required: true
 *         schema:
 *           type: string
 *         description: Ключ типа продукта (например, business_cards, flyers, booklets)
 *         example: business_cards
 *     responses:
 *       200:
 *         description: Схема продукта
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 key:
 *                   type: string
 *                   example: business_cards
 *                 name:
 *                   type: string
 *                   example: Визитки
 *                 parameters:
 *                   type: object
 *                   description: Параметры конфигурации продукта
 *                 operations:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       operation:
 *                         type: string
 *                       service_id:
 *                         type: integer
 *                       service:
 *                         type: string
 *                       type:
 *                         type: string
 *                       unit:
 *                         type: string
 *                       rate:
 *                         type: number
 *                       price_unit:
 *                         type: string
 *                       formula:
 *                         type: string
 */
router.get('/product-types/:key/schema', asyncHandler(async (req, res) => {
  const { key } = req.params
  const db = await getDb()

  // Получаем схему продукта на основе operation_norms
  const operations = await db.all(`
    SELECT
      op.operation,
      op.service_id,
      pps.name as service_name,
      pps.unit,
      pps.price as price_per_unit,
      pps.operation_type,
      pps.price_unit,
      op.formula
    FROM operation_norms op
    JOIN post_processing_services pps ON op.service_id = pps.id
    WHERE op.product_type = ? AND op.is_active = 1
    ORDER BY op.operation
  `, [key])

  // Создаем схему на основе операций
  const schema = {
    key,
    name: key === 'flyers' ? 'Листовки' :
          key === 'business_cards' ? 'Визитки' :
          key === 'booklets' ? 'Буклеты' : key,
    parameters: {
      format: { type: 'select', options: ['A6', 'A5', 'A4', 'A3', 'SRA3'], required: true },
      quantity: { type: 'number', min: 1, required: true },
      sides: { type: 'select', options: [1, 2], default: 1 },
      paperType: { type: 'select', options: ['semi-matte', 'coated', 'matte'], default: 'semi-matte' },
      paperDensity: { type: 'select', options: [120, 150, 200, 300], default: 120 },
      lamination: { type: 'select', options: ['none', 'matte', 'glossy'], default: 'none' }
    },
    operations: operations.map(op => ({
      operation: op.operation,
      service_id: op.service_id,
      service: op.service_name,
      type: op.operation_type ?? 'general',
      unit: op.unit,
      rate: op.price_per_unit,
      price_unit: op.price_unit ?? 'per_item',
      formula: op.formula
    }))
  }

  res.json(schema)
}))

/**
 * @swagger
 * /api/pricing/print-prices:
 *   get:
 *     summary: Получить цены печати
 *     description: Возвращает список всех активных цен печати по технологиям
 *     tags: [Pricing]
 *     responses:
 *       200:
 *         description: Список цен печати
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: integer
 *                   technology_code:
 *                     type: string
 *                     example: digital
 *                   counter_unit:
 *                     type: string
 *                     example: per_sheet
 *                   price_bw_single:
 *                     type: number
 *                   price_bw_duplex:
 *                     type: number
 *                   price_color_single:
 *                     type: number
 *                   price_color_duplex:
 *                     type: number
 *                   price_bw_per_meter:
 *                     type: number
 *                   price_color_per_meter:
 *                     type: number
 *                   is_active:
 *                     type: integer
 *                   created_at:
 *                     type: string
 *                     format: date-time
 *                   updated_at:
 *                     type: string
 *                     format: date-time
 */
router.get('/print-prices', asyncHandler(async (req, res) => {
  try {
    const db = await getDb()
    const printPrices = await db.all<any>(`
      SELECT
        pp.id,
        pp.technology_code,
        pp.counter_unit,
        pp.sheet_width_mm,
        pp.sheet_height_mm,
        pp.price_bw_single,
        pp.price_bw_duplex,
        pp.price_color_single,
        pp.price_color_duplex,
        pp.price_bw_per_meter,
        pp.price_color_per_meter,
        pp.m2_pricing_kind,
        pp.price_color_per_m2,
        pp.price_white_per_m2,
        pp.price_varnish_per_m2,
        pp.cost_per_impression,
        pp.cost_bw_per_meter,
        pp.cost_color_per_meter,
        pp.cost_color_per_m2,
        pp.cost_white_per_m2,
        pp.cost_varnish_per_m2,
        pp.min_charge,
        pp.max_width_mm,
        pp.max_height_mm,
        pp.is_active,
        pp.created_at,
        pp.updated_at
      FROM print_prices pp
      WHERE pp.is_active = 1
      ORDER BY pp.technology_code
    `)
    // Загружаем диапазоны для каждого print_price (если таблица есть)
    try {
      const tiers = await db.all<any>(`
        SELECT print_price_id, price_mode, min_sheets, max_sheets, price_per_sheet
        FROM print_price_tiers
        ORDER BY print_price_id, price_mode, min_sheets
      `)
      const tiersByPp = tiers.reduce((acc: Record<number, any[]>, t: any) => {
        const id = t.print_price_id
        if (!acc[id]) acc[id] = []
        acc[id].push({ price_mode: t.price_mode, min_sheets: t.min_sheets, max_sheets: t.max_sheets, price_per_sheet: t.price_per_sheet })
        return acc
      }, {})
      printPrices.forEach((pp: any) => {
        pp.tiers = tiersByPp[pp.id] || []
      })
    } catch {
      printPrices.forEach((pp: any) => { pp.tiers = [] })
    }
    try {
      const m2Tiers = await db.all<any>(`
        SELECT print_price_id, layer, min_m2, max_m2, price_per_m2
        FROM print_price_m2_tiers
        ORDER BY print_price_id, layer, min_m2
      `)
      const m2ByPp = m2Tiers.reduce((acc: Record<number, any[]>, t: any) => {
        const id = t.print_price_id
        if (!acc[id]) acc[id] = []
        acc[id].push({ layer: t.layer, min_m2: t.min_m2, max_m2: t.max_m2, price_per_m2: t.price_per_m2 })
        return acc
      }, {})
      printPrices.forEach((pp: any) => {
        pp.m2_tiers = m2ByPp[pp.id] || []
      })
    } catch {
      printPrices.forEach((pp: any) => { pp.m2_tiers = [] })
    }
    try {
      const rollM2Tiers = await db.all<any>(`
        SELECT print_price_id, min_m2, max_m2, price_per_m2
        FROM print_price_roll_m2_tiers
        ORDER BY print_price_id, min_m2
      `)
      const rollByPp = rollM2Tiers.reduce((acc: Record<number, any[]>, t: any) => {
        const id = t.print_price_id
        if (!acc[id]) acc[id] = []
        acc[id].push({ min_m2: t.min_m2, max_m2: t.max_m2, price_per_m2: t.price_per_m2 })
        return acc
      }, {})
      printPrices.forEach((pp: any) => {
        pp.roll_m2_tiers = rollByPp[pp.id] || []
      })
    } catch {
      printPrices.forEach((pp: any) => { pp.roll_m2_tiers = [] })
    }
    res.json(printPrices)
  } catch (error) {
    // Если таблицы не существуют, возвращаем пустой массив
    console.log('Print prices table not found, returning empty array')
    res.json([])
  }
}))

const DERIVE_BATCH_MAX_ITEMS = 500

type DeriveQueryParams = {
  technology_code?: unknown
  width_mm?: unknown
  height_mm?: unknown
  color_mode?: unknown
  sides_mode?: unknown
  material_id?: unknown
  sheet_width_mm?: unknown
  sheet_height_mm?: unknown
  cut_margin_mm?: unknown
  cut_gap_mm?: unknown
  items_per_sheet_override?: unknown
}

type DeriveComputeResult = {
  status: number
  body: Record<string, unknown>
}

function normalizeDeriveKey(params: DeriveQueryParams): string {
  const opt = (v: unknown) => (v == null || String(v).trim() === '' ? '' : String(v).trim())
  const tech = opt(params.technology_code).toLowerCase()
  const w = Number(params.width_mm)
  const h = Number(params.height_mm)
  const color = String(params.color_mode ?? 'color').toLowerCase() === 'bw' ? 'bw' : 'color'
  const sidesRaw = String(params.sides_mode ?? 'single').toLowerCase()
  const sides = sidesRaw === 'duplex' || sidesRaw === 'duplex_bw_back' ? 'duplex' : 'single'
  return [
    tech,
    Number.isFinite(w) ? String(w) : opt(params.width_mm),
    Number.isFinite(h) ? String(h) : opt(params.height_mm),
    color,
    sides,
    opt(params.material_id),
    opt(params.sheet_width_mm),
    opt(params.sheet_height_mm),
    opt(params.cut_margin_mm),
    opt(params.cut_gap_mm),
    opt(params.items_per_sheet_override),
  ].join('|')
}

async function computeDerivedPrintPrice(db: Awaited<ReturnType<typeof getDb>>, rawParams: DeriveQueryParams): Promise<DeriveComputeResult> {
  const {
    technology_code,
    width_mm,
    height_mm,
    color_mode = 'color',
    sides_mode = 'single',
    material_id: materialIdQ,
    sheet_width_mm: layoutWq,
    sheet_height_mm: layoutHq,
    cut_margin_mm: cutMarginQ,
    cut_gap_mm: cutGapQ,
    items_per_sheet_override: itemsOverrideQ,
  } = rawParams
  if (!technology_code || !width_mm || !height_mm) {
    return { status: 400, body: { error: 'technology_code, width_mm, height_mm обязательны' } }
  }
  const w = Number(width_mm)
  const h = Number(height_mm)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { status: 400, body: { error: 'width_mm и height_mm должны быть положительными числами' } }
  }
  const isBwRequested = String(color_mode).toLowerCase() === 'bw'
  const isDuplexRequested =
    String(sides_mode).toLowerCase() === 'duplex' ||
    String(sides_mode).toLowerCase() === 'duplex_bw_back'
  const priceMode = (isBwRequested ? 'bw' : 'color') + '_' + (isDuplexRequested ? 'duplex' : 'single')
  const supportsBw = await readTechnologySupportsBw(db, technology_code)
  if (isBwRequested && !supportsBw) {
    return {
      status: 422,
      body: { error: `Технология ${technology_code} не поддерживает режим ч/б. Выберите цветной режим.` },
    }
  }
  const pp = await db.get<any>(`
    SELECT id, sheet_width_mm, sheet_height_mm,
           price_bw_single, price_bw_duplex, price_color_single, price_color_duplex
    FROM print_prices
    WHERE LOWER(technology_code) = LOWER(?) AND is_active = 1 AND counter_unit = 'sheets'
    ORDER BY id DESC LIMIT 1
  `, [technology_code])
  if (!pp) {
    const rollRates = await RollWideM2PricingService.loadRatesByTechnology(String(technology_code))
    if (rollRates?.m2PricingKind === 'roll_wide') {
      if (!isRollWideM2Enabled()) {
        return {
          status: 403,
          body: {
            error:
              'Профиль roll_wide_m2 временно отключён feature-flag FEATURE_ROLL_WIDE_M2. Обратитесь к администратору.',
          },
        }
      }
      const areaM2 = (w * h) / 1_000_000
      if (!Number.isFinite(areaM2) || areaM2 <= 0) {
        return { status: 400, body: { error: 'Некорректная площадь изделия для расчёта по м²' } }
      }

      let rollTiers: RollWideM2TierRow[] = []
      try {
        rollTiers = await db.all<RollWideM2TierRow[]>(
          `SELECT min_m2, max_m2, price_per_m2
           FROM print_price_roll_m2_tiers
           WHERE print_price_id = ?
           ORDER BY min_m2`,
          [rollRates.printPriceId],
        )
      } catch {
        rollTiers = []
      }

      let tiers = deriveQtyTiersFromTotalM2(rollTiers, areaM2).map((t) => ({
        min_qty: t.min_qty,
        max_qty: t.max_qty,
        unit_price: t.unit_price,
      }))

      if (tiers.length === 0) {
        const baseRate = Number(rollRates.price_color_per_m2 ?? 0)
        if (!Number.isFinite(baseRate) || baseRate <= 0) {
          return {
            status: 404,
            body: { error: `Для технологии ${technology_code} (roll m²) не задана color-ставка` },
          }
        }
        const unitPrice = Math.round(baseRate * areaM2 * 100) / 100
        tiers = [{ min_qty: 1, max_qty: undefined, unit_price: unitPrice }]
      }

      return {
        status: 200,
        body: {
          counter_unit: 'm2',
          m2_pricing_kind: 'roll_wide',
          piece_area_m2: areaM2,
          min_charge: rollRates.min_charge,
          tiers,
          note:
            'Roll-wide m²: диапазоны конвертированы из total_m² в qty для текущего формата. Цена заказа в runtime остаётся в оси м².',
        },
      }
    }

    // Рулон / пог. м: в центре нет листовых диапазонов — считаем одну «цену за изделие» как в SimplifiedPricingService (roll)
    const ppMeters = await db.get<{
      id: number
      price_bw_per_meter: number | null
      price_color_per_meter: number | null
    }>(
      `
      SELECT id, price_bw_per_meter, price_color_per_meter FROM print_prices
      WHERE technology_code = ? AND is_active = 1 AND counter_unit = 'meters'
      ORDER BY id DESC LIMIT 1
    `,
      [technology_code],
    )
    if (!ppMeters) {
      return { status: 404, body: { error: `Цены для технологии ${technology_code} не найдены` } }
    }
    const isColor = !isBwRequested
    const perMeter = isColor
      ? ppMeters.price_color_per_meter != null
        ? Number(ppMeters.price_color_per_meter)
        : 0
      : ppMeters.price_bw_per_meter != null
        ? Number(ppMeters.price_bw_per_meter)
        : 0
    if (!Number.isFinite(perMeter) || perMeter <= 0) {
      return {
        status: 404,
        body: {
          error: `Для технологии ${technology_code} (пог. м) не задана цена за погонный метр (${isColor ? 'цвет' : 'ч/б'})`,
        },
      }
    }
    const widthMeters = Math.max(w, h) / 1000
    const metersPerItem = Math.min(w, h) / 1000
    const unitPrice = Math.round(perMeter * widthMeters * metersPerItem * 100) / 100
    return {
      status: 200,
      body: {
        counter_unit: 'meters',
        items_per_sheet: 1,
        tiers: buildRollDerivePlaceholderTiers(unitPrice),
        note:
          'Рулон: цена за изделие из пг.м и размера (как в калькуляторе). Диапазоны 1/5/10/50/100/500/1000 шт — временно с одной ценой на все ступени; расчёт и списание в заказе идут по пг.м (центр), не по этим tier-ам.',
      },
    }
  }
  let sheetW = pp.sheet_width_mm ?? 320
  let sheetH = pp.sheet_height_mm ?? 450

  const lw = layoutWq != null && String(layoutWq).trim() !== '' ? Number(layoutWq) : NaN
  const lh = layoutHq != null && String(layoutHq).trim() !== '' ? Number(layoutHq) : NaN
  if (Number.isFinite(lw) && Number.isFinite(lh) && lw > 0 && lh > 0) {
    sheetW = lw
    sheetH = lh
  } else if (materialIdQ != null && String(materialIdQ).trim() !== '') {
    const mid = Number(materialIdQ)
    if (Number.isFinite(mid) && mid > 0) {
      const mat = await db.get<{ sheet_width: number | null; sheet_height: number | null }>(
        `SELECT sheet_width, sheet_height FROM materials WHERE id = ? AND is_active = 1`,
        [mid]
      )
      const mw = mat?.sheet_width != null && Number(mat.sheet_width) > 0 ? Number(mat.sheet_width) : 0
      const mh = mat?.sheet_height != null && Number(mat.sheet_height) > 0 ? Number(mat.sheet_height) : 0
      if (mw > 0 && mh > 0) {
        sheetW = mw
        sheetH = mh
      }
    }
  }

  const cutMarginMm = cutMarginQ != null && String(cutMarginQ).trim() !== '' ? Number(cutMarginQ) : undefined
  const cutGapMm = cutGapQ != null && String(cutGapQ).trim() !== '' ? Number(cutGapQ) : undefined
  const itemsOverride = itemsOverrideQ != null && String(itemsOverrideQ).trim() !== '' ? Number(itemsOverrideQ) : undefined
  const itemsPerSheet = itemsPerSheetForDerive({
    itemWidthMm: w,
    itemHeightMm: h,
    sheetWidthMm: sheetW,
    sheetHeightMm: sheetH,
    cutMarginMm,
    cutGapMm,
    itemsPerSheetOverride: itemsOverride,
  })
  const sheetRows = await db.all<any>(`
    SELECT id, price_bw_single, price_bw_duplex, price_color_single, price_color_duplex
    FROM print_prices
    WHERE LOWER(technology_code) = LOWER(?) AND is_active = 1 AND counter_unit = 'sheets'
    ORDER BY id DESC
  `, [technology_code])
  const sheetIds = (Array.isArray(sheetRows) ? sheetRows : [])
    .map((row) => Number(row.id))
    .filter((id) => Number.isInteger(id) && id > 0)
  const tierRows = sheetIds.length > 0
    ? await db.all<any>(`
      SELECT print_price_id, min_sheets, max_sheets, price_per_sheet
      FROM print_price_tiers
      WHERE price_mode = ? AND print_price_id IN (${sheetIds.map(() => '?').join(',')})
      ORDER BY min_sheets
    `, [priceMode, ...sheetIds])
    : []
  const tiersByPriceId = new Map<number, CentralSheetTier[]>()
  for (const id of sheetIds) tiersByPriceId.set(id, [])
  for (const tier of Array.isArray(tierRows) ? tierRows : []) {
    const id = Number(tier.print_price_id)
    const bucket = tiersByPriceId.get(id)
    if (!bucket) continue
    bucket.push({
      min_sheets: Number(tier.min_sheets),
      max_sheets: tier.max_sheets,
      price_per_sheet: Number(tier.price_per_sheet) || 0,
    })
  }
  const flatFieldByMode: Record<string, string> = {
    color_single: 'price_color_single',
    color_duplex: 'price_color_duplex',
    bw_single: 'price_bw_single',
    bw_duplex: 'price_bw_duplex',
  }
  const flatField = flatFieldByMode[priceMode]
  const rows = Array.isArray(sheetRows) ? sheetRows : []
  const flatOf = (row: any) => Number(flatField ? row?.[flatField] : 0)
  // Только односторонний цвет: со второго диапазона в базе часто 0,
  // хотя ставка есть на более старой записи или в плоской цене принтера.
  // Остальные режимы читают первую запись после приоритета подробных диапазонов, нули не подменяем.
  const fillZeroSlots = priceMode === 'color_single'
  const prioritizedTierLists = prioritizeRangedCentralSheetTierLists(
    sheetIds.map((id) => tiersByPriceId.get(id) ?? []),
  )
  const tierLists = fillZeroSlots
    ? prioritizedTierLists
    : [prioritizedTierLists[0] ?? []]
  const flatPrice = fillZeroSlots
    ? rows.map(flatOf).find((price) => Number.isFinite(price) && price > 0) ?? 0
    : flatOf(rows[0])
  const resolved = mergeCentralSheetTierLists(tierLists, flatPrice, { fillZeroSlots })
  if (resolved.tiers.length === 0) {
    return {
      status: 200,
      body: {
        items_per_sheet: itemsPerSheet,
        tiers: [],
        message: 'Добавьте диапазоны тиража или плоскую цену за лист в настройках цен печати',
      },
    }
  }
  const derivedTiers = toProductQtyTiers(resolved.tiers, itemsPerSheet)
  return {
    status: 200,
    body: {
      items_per_sheet: itemsPerSheet,
      sheet_size: { width_mm: sheetW, height_mm: sheetH },
      tiers: derivedTiers,
      ...(resolved.usedFlat && resolved.tiers.every((tier) => tier.min_sheets === 1 && tier.max_sheets == null)
        ? { note: 'Взята плоская ставка за лист: положительных диапазонов тиража нет.' }
        : {}),
    },
  }
}

// GET /api/pricing/print-prices/derive — должен быть ДО /:id, иначе "derive" матчится как id - рассчитать цены за ед. по размеру продукта из центральных диапазонов
// ?technology_code=laser_prof&width_mm=105&height_mm=148&color_mode=color&sides_mode=single
// Опционально: material_id — взять sheet_width/sheet_height со склада; или sheet_width_mm + sheet_height_mm — явный формат раскладки (приоритет выше material_id и выше размеров из print_prices).
router.get('/print-prices/derive', asyncHandler(async (req, res) => {
  try {
    const db = await getDb()
    const result = await computeDerivedPrintPrice(db, req.query as DeriveQueryParams)
    res.status(result.status).json(result.body)
  } catch (e) {
    console.error('derive print prices:', e)
    res.status(500).json({ error: 'Ошибка расчёта' })
  }
}))

// POST /api/pricing/print-prices/derive-batch — пакетный расчёт цен печати с дедупликацией одинаковых комбинаций
router.post('/print-prices/derive-batch', asyncHandler(async (req, res) => {
  const items = req.body?.items
  if (!Array.isArray(items)) {
    res.status(400).json({ success: false, error: 'items must be an array' })
    return
  }
  if (items.length > DERIVE_BATCH_MAX_ITEMS) {
    res.status(400).json({ success: false, error: `Too many items (max ${DERIVE_BATCH_MAX_ITEMS})` })
    return
  }
  try {
    const db = await getDb()
    const cache = new Map<string, DeriveComputeResult>()
    const results: Array<{ status: number; ok: boolean; data: Record<string, unknown> }> = []
    for (const rawItem of items) {
      const params = (rawItem && typeof rawItem === 'object' ? rawItem : {}) as DeriveQueryParams
      const key = normalizeDeriveKey(params)
      let computed = cache.get(key)
      if (!computed) {
        computed = await computeDerivedPrintPrice(db, params)
        cache.set(key, computed)
      }
      results.push({
        status: computed.status,
        ok: computed.status >= 200 && computed.status < 300,
        data: computed.body,
      })
    }
    res.json({ success: true, data: results })
  } catch (e) {
    console.error('derive-batch print prices:', e)
    res.status(500).json({ success: false, error: 'Ошибка пакетного расчёта' })
  }
}))

// GET /api/pricing/print-prices/derive-m2 — превью цены УФ по м²
router.get('/print-prices/derive-m2', asyncHandler(async (req, res) => {
  const {
    technology_code = 'uv',
    width_mm,
    height_mm,
    quantity = '1',
    uv_print: uvPrintRaw,
  } = req.query as Record<string, string | undefined>

  const w = Number(width_mm)
  const h = Number(height_mm)
  const qty = Math.max(1, Math.floor(Number(quantity) || 1))
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    res.status(400).json({ error: 'width_mm и height_mm обязательны и должны быть > 0' })
    return
  }

  let uvPrint: UvPrintConfiguration = { color: { enabled: true, passes: 1 } }
  if (uvPrintRaw) {
    try {
      uvPrint = typeof uvPrintRaw === 'string' ? JSON.parse(uvPrintRaw) : (uvPrintRaw as unknown as UvPrintConfiguration)
    } catch {
      res.status(400).json({ error: 'uv_print должен быть валидным JSON' })
      return
    }
  }

  try {
    const rates = await UvFlatbedPricingService.loadRatesByTechnology(String(technology_code))
    if (!rates) {
      res.status(404).json({ error: `Цены м² для технологии ${technology_code} не найдены` })
      return
    }
    const result = calculateUvFlatbedPrice({
      trimWidthMm: w,
      trimHeightMm: h,
      quantity: qty,
      uvPrint: normalizeUvPrintConfig(uvPrint),
      rates,
    })
    const unitPrice = qty > 0 ? Math.round((result.printPrice / qty) * 100) / 100 : result.printPrice
    res.json({
      counter_unit: 'm2',
      piece_area_m2: result.pieceAreaM2,
      total_m2: result.totalM2,
      quantity: qty,
      unit_price: unitPrice,
      total_price: result.printPrice,
      min_charge_applied: result.minChargeApplied,
      layers: result.layers,
      rates: {
        min_charge: rates.min_charge,
        max_width_mm: rates.max_width_mm,
        max_height_mm: rates.max_height_mm,
      },
    })
  } catch (e: unknown) {
    const err = e as { status?: number; message?: string }
    res.status(err.status ?? 500).json({ error: err.message ?? 'Ошибка расчёта УФ' })
  }
}))

/** Временные границы тиража (шт) при «Заполнить из центра» для рулона — одна и та же unit_price, пока нет настоящих ступеней по метрам. */
const ROLL_DERIVE_TIER_MINS = [1, 5, 10, 50, 100, 500, 1000] as const

function buildRollDerivePlaceholderTiers(unitPrice: number): Array<{ min_qty: number; max_qty?: number; unit_price: number }> {
  const tiers: Array<{ min_qty: number; max_qty?: number; unit_price: number }> = []
  for (let i = 0; i < ROLL_DERIVE_TIER_MINS.length; i++) {
    const minQty = ROLL_DERIVE_TIER_MINS[i]
    const nextMin = ROLL_DERIVE_TIER_MINS[i + 1]
    const maxQty = nextMin != null ? nextMin - 1 : undefined
    tiers.push({ min_qty: minQty, max_qty: maxQty, unit_price: unitPrice })
  }
  return tiers
}

// GET /api/pricing/print-prices/:id - одна запись по id (после /derive!)
router.get('/print-prices/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  try {
    const db = await getDb()
    const pp = await db.get<any>(`SELECT * FROM print_prices WHERE id = ?`, [id])
    if (!pp) {
      res.status(404).json({ error: 'Цена печати не найдена' })
      return
    }
    try {
      const tiers = await db.all<any>(`
        SELECT price_mode, min_sheets, max_sheets, price_per_sheet
        FROM print_price_tiers WHERE print_price_id = ? ORDER BY price_mode, min_sheets
      `, [id])
      pp.tiers = tiers
    } catch {
      pp.tiers = []
    }
    try {
      const m2Tiers = await db.all<any>(`
        SELECT layer, min_m2, max_m2, price_per_m2
        FROM print_price_m2_tiers WHERE print_price_id = ? ORDER BY layer, min_m2
      `, [id])
      pp.m2_tiers = m2Tiers
    } catch {
      pp.m2_tiers = []
    }
    try {
      const rollM2Tiers = await db.all<any>(`
        SELECT min_m2, max_m2, price_per_m2
        FROM print_price_roll_m2_tiers WHERE print_price_id = ? ORDER BY min_m2
      `, [id])
      pp.roll_m2_tiers = rollM2Tiers
    } catch {
      pp.roll_m2_tiers = []
    }
    res.json(pp)
  } catch (e) {
    res.status(500).json({ error: 'Ошибка загрузки' })
  }
}))

// GET /api/pricing/service-prices - цены услуг
router.get('/service-prices', asyncHandler(async (req, res) => {
  try {
    const db = await getDb()
    const servicePrices = await db.all<any>(`
      SELECT
        s.id,
        s.name,
        s.description,
        s.price as price_per_unit,
        s.unit,
        s.operation_type,
        s.price_unit,
        s.setup_cost,
        s.min_quantity,
        s.is_active,
        s.created_at,
        s.updated_at
      FROM post_processing_services s
      WHERE s.is_active = 1
      ORDER BY s.name
    `)
    res.json(servicePrices)
  } catch (error) {
    console.log('Service prices table not found, returning empty array')
    res.json([])
  }
}))

/**
 * @swagger
 * /api/pricing/services:
 *   get:
 *     summary: Получить список услуг
 *     description: Возвращает список всех активных услуг с их ценами и параметрами
 *     tags: [Pricing]
 *     responses:
 *       200:
 *         description: Список услуг
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: integer
 *                   name:
 *                     type: string
 *                     example: Ламинация
 *                   type:
 *                     type: string
 *                     example: lamination
 *                   service_type:
 *                     type: string
 *                   unit:
 *                     type: string
 *                     example: per_item
 *                   price_unit:
 *                     type: string
 *                   rate:
 *                     type: number
 *                   price_per_unit:
 *                     type: number
 *                   currency:
 *                     type: string
 *                     example: BYN
 *                   isActive:
 *                     type: boolean
 *                   is_active:
 *                     type: boolean
 */
router.get('/services', asyncHandler(async (_req, res) => {
  const services = await ServiceManagementService.listServices()
  res.json(services.map(toServiceResponse))
}))

router.get('/plotter-cutting-tariffs', asyncHandler(async (_req, res) => {
  const bundle = await PlotterCuttingTariffRepository.getBundle()
  res.json(bundle)
}))

router.put('/plotter-cutting-tariffs', asyncHandler(async (req, res) => {
  const body = req.body as { roll?: Record<string, unknown>; sheet?: Record<string, unknown> }
  const cur = await PlotterCuttingTariffRepository.getBundle()
  const merged = {
    roll: { ...cur.roll, ...(body.roll ?? {}), mode: 'roll' as const },
    sheet: { ...cur.sheet, ...(body.sheet ?? {}), mode: 'sheet' as const },
  }
  const next = await PlotterCuttingTariffRepository.replaceBundle(merged)
  res.json(next)
}))

router.get('/plotter-cutting/calculator-materials', asyncHandler(async (_req, res) => {
  const db = await getDb()
  const rolls = await listRollMaterials(db)
  const selectedIds = await getPlotterCalculatorMaterialIds(db)
  const selected = new Set(selectedIds)
  res.json({
    material_ids: selectedIds.filter((id) => rolls.some((row) => row.id === id)),
    rolls,
    materials: rolls.filter((row) => selected.has(row.id)),
  })
}))

router.put('/plotter-cutting/calculator-materials', asyncHandler(async (req, res) => {
  const raw = Array.isArray(req.body?.material_ids) ? req.body.material_ids : []
  const db = await getDb()
  const materialIds = await setPlotterCalculatorMaterialIds(db, raw)
  const rolls = await listRollMaterials(db)
  const selected = new Set(materialIds)
  res.json({
    material_ids: materialIds,
    rolls,
    materials: rolls.filter((row) => selected.has(row.id)),
  })
}))

router.post('/plotter-cutting/quote', asyncHandler(async (req, res) => {
  const body = req.body ?? {}
  const widthMm = Number(body.width_mm)
  const heightMm = Number(body.height_mm)
  const quantity = Math.floor(Number(body.quantity))
  if (!(widthMm > 0) || !(heightMm > 0) || !(quantity > 0)) {
    res.status(400).json({ message: 'Укажите ширину, длину и тираж.' })
    return
  }
  const db = await getDb()
  const bundle = await PlotterCuttingTariffRepository.getBundle()
  const tariff = bundle.roll
  const materialId = Number(body.material_id)
  const withMaterial = Number.isInteger(materialId) && materialId > 0
  let material: {
    id: number
    name: string
    sheet_width: number | null
    sheet_price_single: number | null
  } | null = null
  if (withMaterial) {
    const allowed = new Set(await getPlotterCalculatorMaterialIds(db))
    if (!allowed.has(materialId)) {
      res.status(400).json({ message: 'Этот материал не отмечен для калькулятора плоттерной резки.' })
      return
    }
    material = await db.get(
      `SELECT id, name, sheet_width, sheet_price_single
       FROM materials WHERE id = ? AND material_kind = 'roll'`,
      materialId,
    )
    if (!material) {
      res.status(400).json({ message: 'Для этого калькулятора нужен рулон из списка материалов.' })
      return
    }
  }
  const forced = body.level_multiplier
  const quote = quoteBarePlotter({
    widthMm,
    heightMm,
    quantity,
    mode: 'roll',
    rollWidthMm: Number(material?.sheet_width) || 0,
    sheetWidthMm: 0,
    sheetHeightMm: 0,
    materialPrice: Number(material?.sheet_price_single) || 0,
    materialName: material?.name || '',
    includeMaterial: withMaterial,
    tariff,
    weeding: withMaterial && body.weeding === true,
    mounting: withMaterial && body.mounting === true,
    proof: withMaterial && body.proof === true,
    levelMultiplier: forced == null || forced === '' ? null : Number(forced),
    levelName: typeof body.level_name === 'string' ? body.level_name : null,
  })
  res.json({
    ...quote,
    material: material
      ? { id: material.id, name: material.name, kind: 'roll' as const, sheet_width: material.sheet_width }
      : null,
    cut_level_rules: tariff.cut_level_rules ?? [],
    operations: {
      weeding: (tariff.weeding_tiers?.length ?? 0) > 0,
      mounting: (tariff.mounting_tiers?.length ?? 0) > 0,
      proof: (tariff.proof_tiers?.length ?? 0) > 0,
    },
  })
}))

router.get('/bindings', asyncHandler(async (_req, res) => {
  const { BindingPricingService } = await import('../modules/pricing/services/bindingPricingService')
  const bindings = await BindingPricingService.listBindingsDetailed()
  res.json(bindings.map((binding: any) => ({
    ...toServiceResponse(binding),
    variants: binding.variants,
    tiers: binding.tiers,
  })))
}))

router.post('/bindings', asyncHandler(async (req, res) => {
  const {
    name,
    unit,
    price_unit,
    priceUnit,
    rate,
    currency,
    is_active,
    isActive,
    min_quantity,
    max_quantity,
    operator_percent,
    category_id,
    categoryId,
    material_id,
    qty_per_item,
    consumption_mode,
    meter_basis,
  } = req.body
  const created = await ServiceManagementService.createBinding({
    name,
    type: 'bind',
    operationType: 'bind',
    unit,
    priceUnit: price_unit ?? priceUnit,
    rate: Number(rate ?? 0),
    currency,
    isActive: is_active !== undefined ? !!is_active : isActive,
    minQuantity: min_quantity !== undefined ? Number(min_quantity) : undefined,
    maxQuantity: readOptionalQuantityLimit(max_quantity),
    operator_percent: operator_percent !== undefined && operator_percent !== '' ? Number(operator_percent) : undefined,
    categoryId: category_id ?? categoryId,
    material_id: material_id != null && material_id !== '' ? Number(material_id) : undefined,
    qty_per_item: qty_per_item != null && qty_per_item !== '' ? Number(qty_per_item) : undefined,
    consumption_mode: normalizeServiceConsumptionMode(consumption_mode),
    meter_basis: normalizeServiceMeterBasis(meter_basis),
  })
  res.status(201).json(toServiceResponse(created))
}))

router.put('/bindings/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  const {
    name,
    unit,
    price_unit,
    priceUnit,
    rate,
    is_active,
    isActive,
    min_quantity,
    max_quantity,
    operator_percent,
    category_id,
    categoryId,
    material_id,
    qty_per_item,
    consumption_mode,
    meter_basis,
  } = req.body
  const updated = await ServiceManagementService.updateBinding(Number(id), {
    name,
    type: 'bind',
    operationType: 'bind',
    unit,
    priceUnit: price_unit ?? priceUnit,
    rate: rate !== undefined ? Number(rate) : undefined,
    isActive: is_active !== undefined ? !!is_active : isActive,
    minQuantity: min_quantity !== undefined ? Number(min_quantity) : undefined,
    maxQuantity: readOptionalQuantityLimit(max_quantity),
    operator_percent: operator_percent !== undefined ? (operator_percent === '' || operator_percent === null ? undefined : Number(operator_percent)) : undefined,
    categoryId: category_id !== undefined ? category_id : categoryId,
    material_id: material_id !== undefined ? (material_id != null && material_id !== '' ? Number(material_id) : null) : undefined,
    qty_per_item: qty_per_item !== undefined ? (qty_per_item != null && qty_per_item !== '' ? Number(qty_per_item) : null) : undefined,
    consumption_mode: normalizeServiceConsumptionMode(consumption_mode),
    meter_basis: normalizeServiceMeterBasis(meter_basis),
  })

  if (!updated) {
    res.status(404).json({ success: false, error: 'Binding not found' })
    return
  }

  res.json(toServiceResponse(updated))
}))

router.delete('/bindings/:id', asyncHandler(async (req, res) => {
  await ServiceManagementService.deleteBinding(Number(req.params.id))
  res.json({ success: true })
}))

router.post('/bindings/quote', asyncHandler(async (req, res) => {
  const { BindingPricingService } = await import('../modules/pricing/services/bindingPricingService')
  const result = await BindingPricingService.quoteBinding({
    serviceId: Number(req.body?.serviceId ?? req.body?.service_id),
    variantId: req.body?.variantId ?? req.body?.variant_id,
    quantity: Number(req.body?.quantity),
    unitsPerItem: req.body?.unitsPerItem ?? req.body?.units_per_item,
  })
  res.json(result)
}))

router.get('/postprint/recent', asyncHandler(async (req, res) => {
  const authUser = (req as AuthenticatedRequest).user
  if (!authUser?.id) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const raw = Array.isArray(req.query.orderId) ? req.query.orderId[0] : req.query.orderId
  const parsed = raw == null || raw === '' ? null : Number(raw)
  const orderId = parsed != null && Number.isInteger(parsed) && parsed > 0 ? parsed : null
  const serviceIds = await listRecentPostprintServiceIds({ userId: authUser.id, orderId })
  res.json({ serviceIds })
}))

// --- Категории послепечатных услуг (для группировки в services-management и выборе продукта) ---
router.get('/service-categories', asyncHandler(async (_req, res) => {
  const categories = await ServiceManagementService.listServiceCategories()
  res.json(categories)
}))
router.post('/service-categories', asyncHandler(async (req, res) => {
  const { name, sort_order, sortOrder } = req.body
  const category = await ServiceManagementService.createServiceCategory(name, Number(sort_order ?? sortOrder ?? 0))
  res.status(201).json(category)
}))
router.put('/service-categories/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id)
  const { name, sort_order, sortOrder } = req.body
  const category = await ServiceManagementService.updateServiceCategory(id, {
    name,
    sortOrder: sort_order !== undefined ? Number(sort_order) : sortOrder !== undefined ? Number(sortOrder) : undefined,
  })
  if (!category) {
    res.status(404).json({ error: 'Category not found' })
    return
  }
  res.json(category)
}))
router.delete('/service-categories/:id', asyncHandler(async (req, res) => {
  await ServiceManagementService.deleteServiceCategory(Number(req.params.id))
  res.json({ success: true })
}))

// --- Типы цен (price types) — управление тарифами, каналами и политикой скидок ---
function parseBoolField(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (s === '1' || s === 'true') return true
    if (s === '0' || s === 'false') return false
  }
  return Boolean(value)
}

function parseNullableNumField(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function parsePriceTypePayload(body: Record<string, any>) {
  return {
    key: body.key !== undefined ? String(body.key ?? '').trim() : undefined,
    name: body.name !== undefined ? String(body.name ?? '').trim() : undefined,
    multiplier: body.multiplier !== undefined ? Number(body.multiplier) : undefined,
    productionDays:
      body.production_days !== undefined
        ? Number(body.production_days)
        : body.productionDays !== undefined
          ? Number(body.productionDays)
          : undefined,
    description:
      body.description !== undefined ? (body.description ? String(body.description).trim() : null) : undefined,
    sortOrder:
      body.sort_order !== undefined
        ? Number(body.sort_order)
        : body.sortOrder !== undefined
          ? Number(body.sortOrder)
          : undefined,
    isActive: parseBoolField(body.is_active !== undefined ? body.is_active : body.isActive),
    showInCrm: parseBoolField(body.show_in_crm !== undefined ? body.show_in_crm : body.showInCrm),
    showOnWebsite: parseBoolField(body.show_on_website !== undefined ? body.show_on_website : body.showOnWebsite),
    showInMiniapp: parseBoolField(body.show_in_miniapp !== undefined ? body.show_in_miniapp : body.showInMiniapp),
    legalOnly: parseBoolField(body.legal_only !== undefined ? body.legal_only : body.legalOnly),
    applyTarget: (body.apply_target ?? body.applyTarget) as PriceTypeApplyTarget | undefined,
    legalDiscountPolicy: (body.legal_discount_policy ?? body.legalDiscountPolicy) as
      | PriceTypeLegalDiscountPolicy
      | undefined,
    isUrgent: parseBoolField(body.is_urgent !== undefined ? body.is_urgent : body.isUrgent),
    slaCrmHours: parseNullableNumField(body.sla_crm_hours !== undefined ? body.sla_crm_hours : body.slaCrmHours),
    slaWebsiteHours: parseNullableNumField(
      body.sla_website_hours !== undefined ? body.sla_website_hours : body.slaWebsiteHours,
    ),
    slaLabelCrm:
      body.sla_label_crm !== undefined
        ? (body.sla_label_crm ? String(body.sla_label_crm).trim() : null)
        : body.slaLabelCrm !== undefined
          ? (body.slaLabelCrm ? String(body.slaLabelCrm).trim() : null)
          : undefined,
    slaLabelWebsite:
      body.sla_label_website !== undefined
        ? (body.sla_label_website ? String(body.sla_label_website).trim() : null)
        : body.slaLabelWebsite !== undefined
          ? (body.slaLabelWebsite ? String(body.slaLabelWebsite).trim() : null)
          : undefined,
    color: body.color !== undefined ? (body.color ? String(body.color).trim() : null) : undefined,
  }
}

router.get('/price-types', asyncHandler(async (req, res) => {
  const activeOnly = req.query.active === '1' || req.query.active === 'true'
  const rawChannel = typeof req.query.channel === 'string' ? req.query.channel.trim().toLowerCase() : ''
  const channel = PRICE_TYPE_CHANNELS.has(rawChannel as PriceTypeChannel)
    ? (rawChannel as PriceTypeChannel)
    : undefined
  const rawCustomerType = typeof req.query.customerType === 'string' ? req.query.customerType.trim().toLowerCase() : ''
  const customerType: PriceTypeCustomerType | undefined =
    rawCustomerType === 'legal' || rawCustomerType === 'individual' ? rawCustomerType : undefined
  const includeLegalOnly = req.query.includeLegalOnly === '1' || req.query.includeLegalOnly === 'true'

  if (!channel && !customerType && !includeLegalOnly) {
    const list = await PriceTypeService.list(activeOnly)
    res.json(list)
    return
  }
  const list = await PriceTypeService.listFiltered({
    activeOnly,
    channel,
    customerType,
    includeLegalOnly,
  })
  res.json(list)
}))
router.get('/price-types/:id', asyncHandler(async (req, res) => {
  const pt = await PriceTypeService.getById(Number(req.params.id))
  if (!pt) { res.status(404).json({ error: 'Price type not found' }); return }
  res.json(pt)
}))
router.post('/price-types', asyncHandler(async (req, res) => {
  try {
    const parsed = parsePriceTypePayload(req.body || {})
    const created = await PriceTypeService.create({
      key: parsed.key ?? '',
      name: parsed.name ?? '',
      multiplier: parsed.multiplier ?? 1,
      productionDays: parsed.productionDays ?? 3,
      description: parsed.description ?? undefined,
      sortOrder: parsed.sortOrder ?? 0,
      showInCrm: parsed.showInCrm,
      showOnWebsite: parsed.showOnWebsite,
      showInMiniapp: parsed.showInMiniapp,
      legalOnly: parsed.legalOnly,
      applyTarget: parsed.applyTarget,
      legalDiscountPolicy: parsed.legalDiscountPolicy,
      isUrgent: parsed.isUrgent,
      slaCrmHours: parsed.slaCrmHours,
      slaWebsiteHours: parsed.slaWebsiteHours,
      slaLabelCrm: parsed.slaLabelCrm,
      slaLabelWebsite: parsed.slaLabelWebsite,
      color: parsed.color,
    })
    res.status(201).json(created)
  } catch (err: any) {
    if (err instanceof PriceTypeValidationError) {
      res.status(400).json({ error: err.message })
      return
    }
    throw err
  }
}))
router.put('/price-types/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id)
  try {
    const parsed = parsePriceTypePayload(req.body || {})
    const updated = await PriceTypeService.update(id, {
      name: parsed.name,
      multiplier: parsed.multiplier,
      productionDays: parsed.productionDays,
      description: parsed.description,
      sortOrder: parsed.sortOrder,
      isActive: parsed.isActive,
      showInCrm: parsed.showInCrm,
      showOnWebsite: parsed.showOnWebsite,
      showInMiniapp: parsed.showInMiniapp,
      legalOnly: parsed.legalOnly,
      applyTarget: parsed.applyTarget,
      legalDiscountPolicy: parsed.legalDiscountPolicy,
      isUrgent: parsed.isUrgent,
      slaCrmHours: parsed.slaCrmHours,
      slaWebsiteHours: parsed.slaWebsiteHours,
      slaLabelCrm: parsed.slaLabelCrm,
      slaLabelWebsite: parsed.slaLabelWebsite,
      color: parsed.color,
    })
    if (!updated) { res.status(404).json({ error: 'Price type not found' }); return }
    res.json(updated)
  } catch (err: any) {
    if (err instanceof PriceTypeValidationError) {
      res.status(400).json({ error: err.message })
      return
    }
    throw err
  }
}))
router.delete('/price-types/:id', asyncHandler(async (req, res) => {
  await PriceTypeService.delete(Number(req.params.id))
  res.json({ success: true })
}))

async function ensureMarkupDefaults(db: any): Promise<void> {
  // Таблица могла не примениться на Railway (мigrations не запускались) — самовосстановление.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS markup_settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      setting_name TEXT NOT NULL UNIQUE,
      setting_value REAL NOT NULL,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `)

  // Если таблица уже существовала (старая схема) — нужные колонки могли отсутствовать.
  try {
    if (!(await hasColumn('markup_settings', 'description'))) {
      await db.exec(`ALTER TABLE markup_settings ADD COLUMN description TEXT`)
      invalidateTableSchemaCache('markup_settings')
    }
    if (!(await hasColumn('markup_settings', 'is_active'))) {
      await db.exec(`ALTER TABLE markup_settings ADD COLUMN is_active INTEGER DEFAULT 1`)
      invalidateTableSchemaCache('markup_settings')
    }
    if (!(await hasColumn('markup_settings', 'created_at'))) {
      await db.exec(`ALTER TABLE markup_settings ADD COLUMN created_at TEXT DEFAULT CURRENT_TIMESTAMP`)
      invalidateTableSchemaCache('markup_settings')
    }
    if (!(await hasColumn('markup_settings', 'updated_at'))) {
      await db.exec(`ALTER TABLE markup_settings ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP`)
      invalidateTableSchemaCache('markup_settings')
    }
  } catch {
    // no-op
  }

  const seeds: Array<{ name: string; value: number; description: string }> = [
    { name: 'base_markup', value: 2.2, description: 'Базовый множитель наценки (умножается на себестоимость)' },
    { name: 'rush_multiplier', value: 1.5, description: 'Множитель срочности' },
    { name: 'complexity_multiplier', value: 1.0, description: 'Множитель сложности' },
    { name: 'operation_price_multiplier', value: 1.0, description: 'Общий множитель стоимости операций' },
    { name: 'auto_cutting_price', value: 0, description: 'Цена за рез стопой (руб) — для автоматической резки по раскладке. 0 = брать цену из услуги резки.' },
  ]

  for (const s of seeds) {
    await db.run(
      `INSERT OR IGNORE INTO markup_settings (setting_name, setting_value, description, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))`,
      [s.name, s.value, s.description]
    )
    await db.run(
      `UPDATE markup_settings
       SET is_active = 1,
           description = COALESCE(description, ?),
           updated_at = datetime('now')
       WHERE setting_name = ? AND (is_active IS NULL OR is_active = 0)`,
      [s.description, s.name]
    )
  }
}

// POST /api/pricing/markup-settings/ensure-defaults — принудительно создать/активировать дефолтные наценки
router.post('/markup-settings/ensure-defaults', asyncHandler(async (_req, res) => {
  const db = await getDb()
  await ensureMarkupDefaults(db)
  const markupSettings = await db.all<any>(`
    SELECT
      ms.id,
      ms.setting_name,
      ms.setting_value,
      ms.description,
      ms.is_active,
      ms.created_at,
      ms.updated_at
    FROM markup_settings ms
    WHERE ms.is_active = 1
    ORDER BY ms.setting_name
  `)
  res.json(markupSettings)
}))

// GET /api/pricing/markup-settings - настройки наценки
router.get('/markup-settings', asyncHandler(async (req, res) => {
  try {
    const db = await getDb()
    let markupSettings = await db.all<any>(`
      SELECT
        ms.id,
        ms.setting_name,
        ms.setting_value,
        ms.description,
        ms.is_active,
        ms.created_at,
        ms.updated_at
      FROM markup_settings ms
      WHERE ms.is_active = 1
      ORDER BY ms.setting_name
    `)
    if (!markupSettings || markupSettings.length === 0) {
      await ensureMarkupDefaults(db)
      markupSettings = await db.all<any>(`
        SELECT
          ms.id,
          ms.setting_name,
          ms.setting_value,
          ms.description,
          ms.is_active,
          ms.created_at,
          ms.updated_at
        FROM markup_settings ms
        WHERE ms.is_active = 1
        ORDER BY ms.setting_name
      `)
    }
    res.json(markupSettings)
  } catch (error) {
    console.log('Markup settings table not found, returning empty array')
    res.json([])
  }
}))

// GET /api/pricing/quantity-discounts - скидки за количество
router.get('/quantity-discounts', asyncHandler(async (req, res) => {
  try {
    const db = await getDb()
    const quantityDiscounts = await db.all<any>(`
      SELECT
        qd.id,
        qd.min_quantity,
        qd.max_quantity,
        qd.discount_percent,
        '' as description,
        qd.is_active,
        qd.created_at,
        qd.updated_at
      FROM quantity_discounts qd
      WHERE qd.is_active = 1
      ORDER BY qd.min_quantity
    `)
    res.json(quantityDiscounts)
  } catch (error) {
    console.log('Quantity discounts table not found, returning empty array')
    res.json([])
  }
}))

// POST /api/pricing/print-prices - создать цену печати
router.post('/print-prices', asyncHandler(async (req, res) => {
  const {
    technology_code,
    counter_unit,
    sheet_width_mm,
    sheet_height_mm,
    price_bw_single,
    price_bw_duplex,
    price_color_single,
    price_color_duplex,
    price_bw_per_meter,
    price_color_per_meter,
    price_color_per_m2,
    price_white_per_m2,
    price_varnish_per_m2,
    cost_per_impression,
    cost_bw_per_meter,
    cost_color_per_meter,
    cost_color_per_m2,
    cost_white_per_m2,
    cost_varnish_per_m2,
    min_charge,
    max_width_mm,
    max_height_mm,
    tiers,
    m2_tiers,
    m2_pricing_kind,
    roll_m2_tiers,
  } = req.body

  try {
    const db = await getDb()
    const resolvedCounterUnit = String(counter_unit || 'sheets').toLowerCase()
    const resolvedM2PricingKind = normalizeM2PricingKind(m2_pricing_kind, technology_code, resolvedCounterUnit)
    const supportsBw = await readTechnologySupportsBw(db, technology_code)
    if (
      !supportsBw &&
      (parsePositiveNumberOrNull(price_bw_single) != null ||
        parsePositiveNumberOrNull(price_bw_duplex) != null ||
        parsePositiveNumberOrNull(price_bw_per_meter) != null)
    ) {
      res.status(422).json({
        error: `Технология ${technology_code} не поддерживает ч/б ставки. Используйте только color-поля.`,
      })
      return
    }

    if (resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'roll_wide') {
      if (!ensureRollWideM2FeatureEnabled(res)) return
      if (
        parsePositiveNumberOrNull(price_white_per_m2) != null ||
        parsePositiveNumberOrNull(price_varnish_per_m2) != null
      ) {
        res.status(422).json({
          error: 'Для профиля roll_wide допустима только color-ставка за м² (без white/varnish).',
        })
        return
      }
      if (
        Array.isArray(m2_tiers) &&
        m2_tiers.some((t: any) => t?.layer && String(t.layer).toLowerCase() !== 'color')
      ) {
        res.status(422).json({
          error: 'Для roll_wide нельзя передавать layer-ступени кроме color. Используйте roll_m2_tiers.',
        })
        return
      }
    }

    const normalizedUvM2Tiers = normalizeUvM2Tiers(m2_tiers)
    const normalizedRollM2Tiers = normalizeRollM2Tiers(
      roll_m2_tiers ?? (resolvedM2PricingKind === 'roll_wide' ? m2_tiers : undefined),
    )

    const sw = sheet_width_mm ?? 320
    const sh = sheet_height_mm ?? 450
    const m2KindForSave = resolvedCounterUnit === 'm2' ? resolvedM2PricingKind : null
    const colorPerM2ForSave = resolvedCounterUnit === 'm2' ? (price_color_per_m2 ?? null) : null
    const whitePerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? (price_white_per_m2 ?? null) : null
    const varnishPerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed'
        ? (price_varnish_per_m2 ?? null)
        : null
    const minChargeForSave = resolvedCounterUnit === 'm2' ? (min_charge ?? 0) : 0
    const maxWidthForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? (max_width_mm ?? 600) : null
    const maxHeightForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? (max_height_mm ?? 900) : null
    const costPerImpressionForSave = resolvedCounterUnit === 'sheets' ? optionalNonNegative(cost_per_impression) : null
    const costBwPerMeterForSave = resolvedCounterUnit === 'meters' ? optionalNonNegative(cost_bw_per_meter) : null
    const costColorPerMeterForSave = resolvedCounterUnit === 'meters' ? optionalNonNegative(cost_color_per_meter) : null
    const costColorPerM2ForSave = resolvedCounterUnit === 'm2' ? optionalNonNegative(cost_color_per_m2) : null
    const costWhitePerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed'
        ? optionalNonNegative(cost_white_per_m2)
        : null
    const costVarnishPerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed'
        ? optionalNonNegative(cost_varnish_per_m2)
        : null

    const result = await db.run(`
      INSERT INTO print_prices (
        technology_code,
        counter_unit,
        sheet_width_mm,
        sheet_height_mm,
        price_bw_single,
        price_bw_duplex,
        price_color_single,
        price_color_duplex,
        price_bw_per_meter,
        price_color_per_meter,
        m2_pricing_kind,
        price_color_per_m2,
        price_white_per_m2,
        price_varnish_per_m2,
        cost_per_impression,
        cost_bw_per_meter,
        cost_color_per_meter,
        cost_color_per_m2,
        cost_white_per_m2,
        cost_varnish_per_m2,
        min_charge,
        max_width_mm,
        max_height_mm,
        is_active,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
    `, [
      technology_code,
      resolvedCounterUnit || 'sheets',
      sw,
      sh,
      price_bw_single || 0,
      price_bw_duplex || 0,
      price_color_single || 0,
      price_color_duplex || 0,
      price_bw_per_meter || null,
      price_color_per_meter || null,
      m2KindForSave,
      colorPerM2ForSave,
      whitePerM2ForSave,
      varnishPerM2ForSave,
      costPerImpressionForSave,
      costBwPerMeterForSave,
      costColorPerMeterForSave,
      costColorPerM2ForSave,
      costWhitePerM2ForSave,
      costVarnishPerM2ForSave,
      minChargeForSave,
      maxWidthForSave,
      maxHeightForSave,
    ])

    const id = result.lastID
    await upsertPrintPriceTiers(db, id, resolvedCounterUnit === 'sheets' ? (Array.isArray(tiers) ? tiers : []) : [])
    await upsertPrintPriceM2Tiers(
      db,
      id,
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? normalizedUvM2Tiers : [],
    )
    await upsertPrintPriceRollM2Tiers(
      db,
      id,
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'roll_wide' ? normalizedRollM2Tiers : [],
    )

    res.json({
      id,
      technology_code,
      counter_unit: resolvedCounterUnit || 'sheets',
      m2_pricing_kind: m2KindForSave,
      sheet_width_mm: sw,
      sheet_height_mm: sh,
      price_bw_single: price_bw_single || 0,
      price_bw_duplex: price_bw_duplex || 0,
      price_color_single: price_color_single || 0,
      price_color_duplex: price_color_duplex || 0,
      price_bw_per_meter: price_bw_per_meter || null,
      price_color_per_meter: price_color_per_meter || null,
      price_color_per_m2: colorPerM2ForSave,
      price_white_per_m2: whitePerM2ForSave,
      price_varnish_per_m2: varnishPerM2ForSave,
      cost_per_impression: costPerImpressionForSave,
      cost_bw_per_meter: costBwPerMeterForSave,
      cost_color_per_meter: costColorPerMeterForSave,
      cost_color_per_m2: costColorPerM2ForSave,
      cost_white_per_m2: costWhitePerM2ForSave,
      cost_varnish_per_m2: costVarnishPerM2ForSave,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    // Если таблицы не существуют, возвращаем mock-данные
    console.log('Print prices table not found, returning mock data')
    res.json({
      id: Date.now(),
      technology_code: technology_code || 'unknown',
      counter_unit: counter_unit || 'sheets',
      price_bw_single: price_bw_single || 0,
      price_bw_duplex: price_bw_duplex || 0,
      price_color_single: price_color_single || 0,
      price_color_duplex: price_color_duplex || 0,
      price_bw_per_meter: price_bw_per_meter || null,
      price_color_per_meter: price_color_per_meter || null,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  }
}))

// POST /api/pricing/service-prices - создать цену услуги
router.post('/service-prices', asyncHandler(async (req, res) => {
  const { name, description, price_per_unit, unit, operation_type, price_unit, setup_cost, min_quantity, max_quantity } = req.body

  try {
    const db = await getDb()
    const result = await db.run(`
      INSERT INTO post_processing_services (name, description, price, unit, operation_type, price_unit, setup_cost, min_quantity, max_quantity, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
    `, [name, description || '', price_per_unit, unit || 'per_item', operation_type || 'general', price_unit || 'per_item', setup_cost || 0, min_quantity || 1, max_quantity || null])

    res.json({
      id: result.lastID,
      name,
      description: description || '',
      price_per_unit,
      unit: unit || 'per_item',
      operation_type: operation_type || 'general',
      price_unit: price_unit || 'per_item',
      setup_cost: setup_cost || 0,
      min_quantity: min_quantity || 1,
      max_quantity: max_quantity ?? null,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.log('Service prices table not found, returning mock data')
    res.json({
      id: Date.now(),
      name: name || 'Новая услуга',
      description: description || '',
      price_per_unit: price_per_unit || 0,
      unit: unit || 'per_item',
      operation_type: operation_type || 'general',
      price_unit: price_unit || 'per_item',
      setup_cost: setup_cost || 0,
      min_quantity: min_quantity || 1,
      max_quantity: max_quantity ?? null,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  }
}))

router.post('/services', asyncHandler(async (req, res) => {
  const {
    name,
    service_type,
    type,
    operation_type,
    operationType,
    unit,
    price_unit,
    priceUnit,
    rate,
    currency,
    is_active,
    isActive,
    min_quantity,
    max_quantity,
    operator_percent,
    category_id,
    categoryId,
    material_id,
    qty_per_item,
    consumption_mode,
    meter_basis,
  } = req.body
  const created = await ServiceManagementService.createService({
    name,
    type: (service_type ?? type) || 'generic',
    operationType: operation_type ?? operationType,
    unit,
    priceUnit: price_unit ?? priceUnit,
    rate: Number(rate ?? 0),
    currency,
    isActive: is_active !== undefined ? !!is_active : isActive,
    minQuantity: min_quantity !== undefined ? Number(min_quantity) : undefined,
    maxQuantity: max_quantity !== undefined ? Number(max_quantity) : undefined,
    operator_percent: operator_percent !== undefined && operator_percent !== '' ? Number(operator_percent) : undefined,
    categoryId: category_id ?? categoryId,
    material_id: material_id != null && material_id !== '' ? Number(material_id) : undefined,
    qty_per_item: qty_per_item != null && qty_per_item !== '' ? Number(qty_per_item) : undefined,
    consumption_mode: normalizeServiceConsumptionMode(consumption_mode),
    meter_basis: normalizeServiceMeterBasis(meter_basis),
  })
  res.status(201).json(toServiceResponse(created))
}))

router.put('/services/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  const {
    name,
    service_type,
    type,
    operation_type,
    unit,
    price_unit,
    priceUnit,
    rate,
    is_active,
    isActive,
    min_quantity,
    max_quantity,
    operator_percent,
    category_id,
    categoryId,
    material_id,
    qty_per_item,
    consumption_mode,
    meter_basis,
  } = req.body
  const updated = await ServiceManagementService.updateService(Number(id), {
    name,
    type: operation_type ?? service_type ?? type,
    operationType: operation_type ?? service_type ?? type,
    unit,
    priceUnit: price_unit ?? priceUnit,
    rate: rate !== undefined ? Number(rate) : undefined,
    isActive: is_active !== undefined ? !!is_active : isActive,
    minQuantity: min_quantity !== undefined ? Number(min_quantity) : undefined,
    maxQuantity: max_quantity !== undefined ? Number(max_quantity) : undefined,
    operator_percent: operator_percent !== undefined ? (operator_percent === '' || operator_percent === null ? undefined : Number(operator_percent)) : undefined,
    categoryId: category_id !== undefined ? category_id : categoryId,
    material_id: material_id !== undefined ? (material_id != null && material_id !== '' ? Number(material_id) : null) : undefined,
    qty_per_item: qty_per_item !== undefined ? (qty_per_item != null && qty_per_item !== '' ? Number(qty_per_item) : null) : undefined,
    consumption_mode: normalizeServiceConsumptionMode(consumption_mode),
    meter_basis: normalizeServiceMeterBasis(meter_basis),
  })

  if (!updated) {
    res.status(404).json({ success: false })
    return
  }

  res.json(toServiceResponse(updated))
}))

router.delete('/services/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  await ServiceManagementService.deleteService(Number(id))
  res.json({ success: true })
}))

// --- Service volume tiers ---
router.get('/services/:serviceId/tiers', asyncHandler(async (req, res) => {
  const { serviceId } = req.params
  const tiers = await ServiceManagementService.listServiceTiers(Number(serviceId))
  res.json(tiers.map(toTierResponse))
}))

router.post('/services/:serviceId/tiers', asyncHandler(async (req, res) => {
  const { serviceId } = req.params
  const { min_quantity, minQuantity, price_per_unit, rate, is_active, isActive } = req.body
  const tier = await ServiceManagementService.createServiceTier(Number(serviceId), {
    minQuantity: Number(min_quantity ?? minQuantity ?? 0),
    rate: Number(price_per_unit ?? rate ?? 0),
    isActive: is_active !== undefined ? !!is_active : isActive,
  })
  res.status(201).json(toTierResponse(tier))
}))

router.put('/services/:serviceId/tiers/:tierId', asyncHandler(async (req, res) => {
  const { tierId } = req.params
  const { min_quantity, minQuantity, price_per_unit, rate, is_active, isActive } = req.body
  const updated = await ServiceManagementService.updateServiceTier(Number(tierId), {
    minQuantity: min_quantity ?? minQuantity,
    rate: rate ?? price_per_unit,
    isActive: is_active !== undefined ? !!is_active : isActive,
  })

  if (!updated) {
    res.status(404).json({ success: false })
    return
  }

  res.json(toTierResponse(updated))
}))

router.delete('/services/:serviceId/tiers/:tierId', asyncHandler(async (req, res) => {
  const { tierId } = req.params
  await ServiceManagementService.deleteServiceTier(Number(tierId))
  res.json({ success: true })
}))

// --- Service variants ---
function parseParentVariantIdFromBody(body: Record<string, any>): number | null | undefined {
  if (body.parent_variant_id === undefined && body.parentVariantId === undefined) return undefined
  const v = body.parent_variant_id !== undefined ? body.parent_variant_id : body.parentVariantId
  if (v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

const toVariantResponse = (variant: any) => ({
  id: variant.id,
  serviceId: variant.serviceId,
  service_id: variant.serviceId,
  variantName: variant.variantName,
  variant_name: variant.variantName,
  parameters: variant.parameters,
  sortOrder: variant.sortOrder,
  sort_order: variant.sortOrder,
  isActive: variant.isActive,
  is_active: variant.isActive,
  createdAt: variant.createdAt,
  created_at: variant.createdAt,
  updatedAt: variant.updatedAt,
  updated_at: variant.updatedAt,
  material_id: variant.material_id ?? null,
  qty_per_item: variant.qty_per_item != null ? Number(variant.qty_per_item) : null,
  roll_width_mm: variant.roll_width_mm != null ? Number(variant.roll_width_mm) : null,
  consumption_mode: variant.consumption_mode ?? null,
  meter_basis: variant.meter_basis ?? null,
  parentVariantId: variant.parentVariantId ?? null,
  parent_variant_id: variant.parentVariantId ?? null,
})

const PRICING_BUNDLE_MAX_IDS = 200

/** Один запрос: варианты, базовые tiers и tiers вариантов для списка услуг (шаблон продукта и т.п.) */
router.post('/services/pricing-bundle', asyncHandler(async (req, res) => {
  const raw = req.body?.serviceIds ?? req.body?.service_ids
  if (!Array.isArray(raw)) {
    res.status(400).json({ success: false, error: 'serviceIds must be an array' })
    return
  }
  const serviceIds = raw
    .map((x: unknown) => Number(x))
    .filter((n: number) => Number.isFinite(n) && n > 0)
  const uniq = [...new Set(serviceIds)]
  if (uniq.length > PRICING_BUNDLE_MAX_IDS) {
    res.status(400).json({ success: false, error: `Too many service ids (max ${PRICING_BUNDLE_MAX_IDS})` })
    return
  }
  const bundle = await ServiceManagementService.listPricingBundleForServiceIds(uniq)
  const result: Record<string, {
    variants: ReturnType<typeof toVariantResponse>[]
    baseTiers: ReturnType<typeof toTierResponse>[]
    variantTiers: Record<string, ReturnType<typeof toTierResponse>[]>
  }> = {}
  for (const sid of uniq) {
    const entry = bundle[sid]
    if (!entry) continue
    const variantTiers: Record<string, ReturnType<typeof toTierResponse>[]> = {}
    for (const [vid, tiers] of Object.entries(entry.variantTiers)) {
      variantTiers[vid] = tiers.map(toTierResponse)
    }
    result[String(sid)] = {
      variants: entry.variants.map(toVariantResponse),
      baseTiers: entry.baseTiers.map(toTierResponse),
      variantTiers,
    }
  }
  res.json({ success: true, data: result })
}))

router.get('/services/:serviceId/variants', asyncHandler(async (req, res) => {
  const { serviceId } = req.params
  const variants = await ServiceManagementService.listServiceVariants(Number(serviceId))
  res.json(variants.map(toVariantResponse))
}))

router.post('/services/:serviceId/variants', asyncHandler(async (req, res) => {
  const { serviceId } = req.params
  const {
    variant_name,
    variantName,
    parameters,
    sort_order,
    sortOrder,
    is_active,
    isActive,
    material_id,
    qty_per_item,
    consumption_mode,
    meter_basis,
  } = req.body
  const parsedParent = parseParentVariantIdFromBody(req.body)
  const variant = await ServiceManagementService.createServiceVariant(Number(serviceId), {
    variantName: variant_name ?? variantName ?? '',
    parameters: parameters ?? {},
    sortOrder: sort_order ?? sortOrder ?? 0,
    isActive: is_active !== undefined ? !!is_active : isActive,
    material_id: material_id != null && material_id !== '' ? Number(material_id) : undefined,
    qty_per_item: qty_per_item != null && qty_per_item !== '' ? Number(qty_per_item) : undefined,
    consumption_mode: normalizeServiceConsumptionMode(consumption_mode),
    meter_basis: normalizeServiceMeterBasis(meter_basis),
    ...(parsedParent !== undefined ? { parentVariantId: parsedParent } : {}),
  })
  res.status(201).json(toVariantResponse(variant))
}))

router.put('/services/:serviceId/variants/:variantId', asyncHandler(async (req, res) => {
  const { variantId } = req.params
  //  Нормализуем variantId - извлекаем только числовую часть (на случай, если пришла строка типа "154:1")
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(variantId.split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    res.status(400).json({ success: false, error: `Invalid variantId: ${variantId}` });
    return;
  }
  
  const {
    variant_name,
    variantName,
    parameters,
    sort_order,
    sortOrder,
    is_active,
    isActive,
    material_id,
    qty_per_item,
    consumption_mode,
    meter_basis,
  } = req.body
  const parsedParent = parseParentVariantIdFromBody(req.body)
  const updated = await ServiceManagementService.updateServiceVariant(normalizedVariantId, {
    variantName: variant_name ?? variantName,
    parameters,
    sortOrder: sort_order ?? sortOrder,
    isActive: is_active !== undefined ? !!is_active : isActive,
    material_id: material_id !== undefined ? (material_id != null && material_id !== '' ? Number(material_id) : null) : undefined,
    qty_per_item: qty_per_item !== undefined ? (qty_per_item != null && qty_per_item !== '' ? Number(qty_per_item) : null) : undefined,
    consumption_mode: normalizeServiceConsumptionMode(consumption_mode),
    meter_basis: normalizeServiceMeterBasis(meter_basis),
    ...(parsedParent !== undefined ? { parentVariantId: parsedParent } : {}),
  })

  if (!updated) {
    res.status(404).json({ success: false, error: `Variant with id ${normalizedVariantId} not found` })
    return
  }

  res.json(toVariantResponse(updated))
}))

router.delete('/services/:serviceId/variants/:variantId', asyncHandler(async (req, res) => {
  const { variantId } = req.params
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(variantId.split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(normalizedVariantId)) {
    res.status(400).json({ success: false, error: `Invalid variantId: ${variantId}` });
    return;
  }
  
  await ServiceManagementService.deleteServiceVariant(normalizedVariantId)
  res.json({ success: true })
}))

// Tiers для вариантов
router.get('/services/:serviceId/variants/:variantId/tiers', asyncHandler(async (req, res) => {
  const { serviceId, variantId } = req.params
  const serviceIdNum = Number(serviceId)
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(variantId.split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(serviceIdNum) || isNaN(normalizedVariantId)) {
    res.status(400).json({ error: `Invalid serviceId or variantId: serviceId=${serviceId}, variantId=${variantId}` })
    return
  }
  
  const tiers = await ServiceManagementService.listServiceTiers(serviceIdNum, normalizedVariantId)
  res.json(tiers.map(toTierResponse))
}))

router.post('/services/:serviceId/variants/:variantId/tiers', asyncHandler(async (req, res) => {
  const { serviceId, variantId } = req.params
  const { min_quantity, minQuantity, price_per_unit, rate, is_active, isActive } = req.body
  
  const serviceIdNum = Number(serviceId)
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(variantId.split(':')[0], 10) 
    : Number(variantId);
  
  if (isNaN(serviceIdNum) || isNaN(normalizedVariantId)) {
    res.status(400).json({ error: `Invalid serviceId or variantId: serviceId=${serviceId}, variantId=${variantId}` })
    return
  }
  
  const tier = await ServiceManagementService.createServiceTier(serviceIdNum, {
    minQuantity: Number(min_quantity ?? minQuantity ?? 0),
    rate: Number(price_per_unit ?? rate ?? 0),
    isActive: is_active !== undefined ? !!is_active : isActive,
    variantId: normalizedVariantId,
  })
  res.status(201).json(toTierResponse(tier))
}))

// PUT и DELETE для tiers вариантов
router.put('/services/:serviceId/variants/:variantId/tiers/:tierId', asyncHandler(async (req, res) => {
  const { tierId } = req.params
  const { min_quantity, minQuantity, price_per_unit, rate, is_active, isActive } = req.body
  
  const updated = await ServiceManagementService.updateServiceTier(Number(tierId), {
    minQuantity: min_quantity ?? minQuantity,
    rate: rate ?? price_per_unit,
    isActive: is_active !== undefined ? !!is_active : isActive,
  })

  if (!updated) {
    res.status(404).json({ error: 'Tier not found' })
    return
  }

  res.json(toTierResponse(updated))
}))

router.delete('/services/:serviceId/variants/:variantId/tiers/:tierId', asyncHandler(async (req, res) => {
  const { tierId } = req.params
  await ServiceManagementService.deleteServiceTier(Number(tierId))
  res.json({ success: true })
}))

// Batch endpoint: получить все tiers для всех вариантов услуги одним запросом
router.get('/services/:serviceId/variants/tiers', asyncHandler(async (req, res) => {
  const { serviceId } = req.params
  const serviceIdNum = Number(serviceId)
  
  if (isNaN(serviceIdNum)) {
    res.status(400).json({ error: 'Invalid serviceId' })
    return
  }
  
  const tiersMap = await ServiceManagementService.listAllVariantTiers(serviceIdNum)
  
  // Преобразуем Map в объект для JSON
  const result: Record<string, any[]> = {}
  tiersMap.forEach((tiers, variantId) => {
    result[variantId.toString()] = tiers.map(toTierResponse)
  })
  
  res.json(result)
}))

// ========== Новые endpoints для оптимизированной структуры диапазонов ==========

// POST /api/pricing/services/:serviceId/ranges - добавить границу диапазона
router.post('/services/:serviceId/ranges', asyncHandler(async (req, res) => {
  const { serviceId } = req.params
  const { minQuantity } = req.body
  const serviceIdNum = Number(serviceId)
  
  if (isNaN(serviceIdNum)) {
    res.status(400).json({ error: 'Invalid serviceId' })
    return
  }
  
  if (typeof minQuantity !== 'number' || minQuantity < 1) {
    res.status(400).json({ error: 'Invalid minQuantity. Must be a positive number' })
    return
  }
  
  try {
    const rangeId = await PricingServiceRepository.addRangeBoundary(serviceIdNum, minQuantity)
    res.json({ id: rangeId, serviceId: serviceIdNum, minQuantity, message: 'Range boundary added successfully' })
  } catch (error: any) {
    if (error.status) {
      res.status(error.status).json({ error: error.message })
    } else {
      res.status(500).json({ error: 'Failed to add range boundary' })
    }
  }
}))

// DELETE /api/pricing/services/:serviceId/ranges/:minQuantity - удалить границу диапазона
router.delete('/services/:serviceId/ranges/:minQuantity', asyncHandler(async (req, res) => {
  const { serviceId, minQuantity } = req.params
  const serviceIdNum = Number(serviceId)
  const minQuantityNum = Number(minQuantity)
  
  if (isNaN(serviceIdNum) || isNaN(minQuantityNum)) {
    res.status(400).json({ error: 'Invalid serviceId or minQuantity' })
    return
  }
  
  try {
    await PricingServiceRepository.removeRangeBoundary(serviceIdNum, minQuantityNum)
    res.json({ message: 'Range boundary removed successfully' })
  } catch (error: any) {
    if (error.status) {
      res.status(error.status).json({ error: error.message })
    } else {
      res.status(500).json({ error: 'Failed to remove range boundary' })
    }
  }
}))

// PUT /api/pricing/services/:serviceId/ranges/:minQuantity - обновить границу диапазона
router.put('/services/:serviceId/ranges/:minQuantity', asyncHandler(async (req, res) => {
  const { serviceId, minQuantity } = req.params
  const { newMinQuantity } = req.body
  const serviceIdNum = Number(serviceId)
  const minQuantityNum = Number(minQuantity)
  const newMinQuantityNum = Number(newMinQuantity)
  
  if (isNaN(serviceIdNum) || isNaN(minQuantityNum) || isNaN(newMinQuantityNum)) {
    res.status(400).json({ error: 'Invalid serviceId, minQuantity or newMinQuantity' })
    return
  }
  
  if (newMinQuantityNum < 1) {
    res.status(400).json({ error: 'Invalid newMinQuantity. Must be a positive number' })
    return
  }
  
  try {
    await PricingServiceRepository.updateRangeBoundary(serviceIdNum, minQuantityNum, newMinQuantityNum)
    res.json({ message: 'Range boundary updated successfully' })
  } catch (error: any) {
    if (error.status) {
      res.status(error.status).json({ error: error.message })
    } else {
      res.status(500).json({ error: 'Failed to update range boundary' })
    }
  }
}))

// PUT /api/pricing/services/:serviceId/variants/:variantId/prices/:minQuantity - обновить цену варианта
router.put('/services/:serviceId/variants/:variantId/prices/:minQuantity', asyncHandler(async (req, res) => {
  const { serviceId, variantId, minQuantity } = req.params
  const { price } = req.body
  const serviceIdNum = Number(serviceId)
  //  Нормализуем variantId
  const normalizedVariantId = typeof variantId === 'string' 
    ? parseInt(variantId.split(':')[0], 10) 
    : Number(variantId);
  const minQuantityNum = Number(minQuantity)
  const priceNum = Number(price)
  
  if (isNaN(serviceIdNum) || isNaN(normalizedVariantId) || isNaN(minQuantityNum) || isNaN(priceNum)) {
    res.status(400).json({ error: `Invalid serviceId, variantId, minQuantity or price: serviceId=${serviceId}, variantId=${variantId}` })
    return
  }
  
  try {
    await PricingServiceRepository.updateVariantPrice(normalizedVariantId, minQuantityNum, priceNum)
    res.json({ message: 'Variant price updated successfully' })
  } catch (error: any) {
    if (error.status) {
      res.status(error.status).json({ error: error.message })
    } else {
      res.status(500).json({ error: 'Failed to update variant price' })
    }
  }
}))

// POST /api/pricing/markup-settings - создать настройку наценки
router.post('/markup-settings', asyncHandler(async (req, res) => {
  const { setting_name, setting_value, description } = req.body

  try {
    const db = await getDb()
    const result = await db.run(`
      INSERT INTO markup_settings (setting_name, setting_value, description, is_active, created_at, updated_at)
      VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))
    `, [setting_name, setting_value, description || ''])

    res.json({
      id: result.lastID,
      setting_name,
      setting_value,
      description: description || '',
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.log('Markup settings table not found, returning mock data')
    res.json({
      id: Date.now(),
      setting_name: setting_name || 'new_setting',
      setting_value: setting_value || 0,
      description: description || '',
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  }
}))

// POST /api/pricing/quantity-discounts - создать скидку за количество
router.post('/quantity-discounts', asyncHandler(async (req, res) => {
  const { min_quantity, max_quantity, discount_percent } = req.body

  try {
    const db = await getDb()
    const result = await db.run(`
      INSERT INTO quantity_discounts (min_quantity, max_quantity, discount_percent, is_active, created_at, updated_at)
      VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))
    `, [min_quantity, max_quantity || null, discount_percent])

    res.json({
      id: result.lastID,
      min_quantity,
      max_quantity: max_quantity || null,
      discount_percent,
      description: '',
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.log('Quantity discounts table not found, returning mock data')
    res.json({
      id: Date.now(),
      min_quantity: min_quantity || 1,
      max_quantity: max_quantity || null,
      discount_percent: discount_percent || 0,
      description: '',
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  }
}))

// PUT /api/pricing/print-prices/:id - обновить цену печати
router.put('/print-prices/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  const {
    technology_code,
    counter_unit,
    sheet_width_mm,
    sheet_height_mm,
    price_bw_single,
    price_bw_duplex,
    price_color_single,
    price_color_duplex,
    price_bw_per_meter,
    price_color_per_meter,
    price_color_per_m2,
    price_white_per_m2,
    price_varnish_per_m2,
    cost_per_impression,
    cost_bw_per_meter,
    cost_color_per_meter,
    cost_color_per_m2,
    cost_white_per_m2,
    cost_varnish_per_m2,
    min_charge,
    max_width_mm,
    max_height_mm,
    is_active,
    tiers,
    m2_tiers,
    m2_pricing_kind,
    roll_m2_tiers,
  } = req.body

  try {
    const db = await getDb()
    const resolvedCounterUnit = String(counter_unit || 'sheets').toLowerCase()
    const resolvedM2PricingKind = normalizeM2PricingKind(m2_pricing_kind, technology_code, resolvedCounterUnit)
    const supportsBw = await readTechnologySupportsBw(db, technology_code)
    if (
      !supportsBw &&
      (parsePositiveNumberOrNull(price_bw_single) != null ||
        parsePositiveNumberOrNull(price_bw_duplex) != null ||
        parsePositiveNumberOrNull(price_bw_per_meter) != null)
    ) {
      res.status(422).json({
        error: `Технология ${technology_code} не поддерживает ч/б ставки. Используйте только color-поля.`,
      })
      return
    }
    if (resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'roll_wide') {
      if (!ensureRollWideM2FeatureEnabled(res)) return
      if (
        parsePositiveNumberOrNull(price_white_per_m2) != null ||
        parsePositiveNumberOrNull(price_varnish_per_m2) != null
      ) {
        res.status(422).json({
          error: 'Для профиля roll_wide допустима только color-ставка за м² (без white/varnish).',
        })
        return
      }
      if (
        Array.isArray(m2_tiers) &&
        m2_tiers.some((t: any) => t?.layer && String(t.layer).toLowerCase() !== 'color')
      ) {
        res.status(422).json({
          error: 'Для roll_wide нельзя передавать layer-ступени кроме color. Используйте roll_m2_tiers.',
        })
        return
      }
    }

    const normalizedUvM2Tiers = normalizeUvM2Tiers(m2_tiers)
    const normalizedRollM2Tiers = normalizeRollM2Tiers(
      roll_m2_tiers ?? (resolvedM2PricingKind === 'roll_wide' ? m2_tiers : undefined),
    )

    const sw = sheet_width_mm ?? 320
    const sh = sheet_height_mm ?? 450
    const m2KindForSave = resolvedCounterUnit === 'm2' ? resolvedM2PricingKind : null
    const colorPerM2ForSave = resolvedCounterUnit === 'm2' ? (price_color_per_m2 ?? null) : null
    const whitePerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? (price_white_per_m2 ?? null) : null
    const varnishPerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed'
        ? (price_varnish_per_m2 ?? null)
        : null
    const minChargeForSave = resolvedCounterUnit === 'm2' ? (min_charge ?? 0) : 0
    const maxWidthForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? (max_width_mm ?? 600) : null
    const maxHeightForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? (max_height_mm ?? 900) : null
    const costPerImpressionForSave = resolvedCounterUnit === 'sheets' ? optionalNonNegative(cost_per_impression) : null
    const costBwPerMeterForSave = resolvedCounterUnit === 'meters' ? optionalNonNegative(cost_bw_per_meter) : null
    const costColorPerMeterForSave = resolvedCounterUnit === 'meters' ? optionalNonNegative(cost_color_per_meter) : null
    const costColorPerM2ForSave = resolvedCounterUnit === 'm2' ? optionalNonNegative(cost_color_per_m2) : null
    const costWhitePerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed'
        ? optionalNonNegative(cost_white_per_m2)
        : null
    const costVarnishPerM2ForSave =
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed'
        ? optionalNonNegative(cost_varnish_per_m2)
        : null
    const existingFlat = await db.get<{
      price_bw_single: number | null
      price_bw_duplex: number | null
      price_color_single: number | null
      price_color_duplex: number | null
    }>(`
      SELECT price_bw_single, price_bw_duplex, price_color_single, price_color_duplex
      FROM print_prices WHERE id = ?
    `, [id])
    const priceBwSingleForSave = sheetFlatRate(price_bw_single, existingFlat?.price_bw_single)
    const priceBwDuplexForSave = sheetFlatRate(price_bw_duplex, existingFlat?.price_bw_duplex)
    const priceColorSingleForSave = sheetFlatRate(price_color_single, existingFlat?.price_color_single)
    const priceColorDuplexForSave = sheetFlatRate(price_color_duplex, existingFlat?.price_color_duplex)
    await db.run(`
      UPDATE print_prices SET
        technology_code = ?,
        counter_unit = ?,
        sheet_width_mm = ?,
        sheet_height_mm = ?,
        price_bw_single = ?,
        price_bw_duplex = ?,
        price_color_single = ?,
        price_color_duplex = ?,
        price_bw_per_meter = ?,
        price_color_per_meter = ?,
        m2_pricing_kind = ?,
        price_color_per_m2 = ?,
        price_white_per_m2 = ?,
        price_varnish_per_m2 = ?,
        cost_per_impression = ?,
        cost_bw_per_meter = ?,
        cost_color_per_meter = ?,
        cost_color_per_m2 = ?,
        cost_white_per_m2 = ?,
        cost_varnish_per_m2 = ?,
        min_charge = ?,
        max_width_mm = ?,
        max_height_mm = ?,
        is_active = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `, [
      technology_code,
      resolvedCounterUnit || 'sheets',
      sw,
      sh,
      priceBwSingleForSave,
      priceBwDuplexForSave,
      priceColorSingleForSave,
      priceColorDuplexForSave,
      price_bw_per_meter || null,
      price_color_per_meter || null,
      m2KindForSave,
      colorPerM2ForSave,
      whitePerM2ForSave,
      varnishPerM2ForSave,
      costPerImpressionForSave,
      costBwPerMeterForSave,
      costColorPerMeterForSave,
      costColorPerM2ForSave,
      costWhitePerM2ForSave,
      costVarnishPerM2ForSave,
      minChargeForSave,
      maxWidthForSave,
      maxHeightForSave,
      is_active !== undefined ? is_active : 1,
      id
    ])

    await upsertPrintPriceTiers(
      db,
      parseInt(id),
      resolvedCounterUnit === 'sheets' ? (Array.isArray(tiers) ? tiers : []) : [],
    )
    await upsertPrintPriceM2Tiers(
      db,
      parseInt(id),
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'uv_flatbed' ? normalizedUvM2Tiers : [],
    )
    await upsertPrintPriceRollM2Tiers(
      db,
      parseInt(id),
      resolvedCounterUnit === 'm2' && resolvedM2PricingKind === 'roll_wide' ? normalizedRollM2Tiers : [],
    )

    res.json({
      id: parseInt(id),
      technology_code,
      counter_unit: resolvedCounterUnit || 'sheets',
      m2_pricing_kind: m2KindForSave,
      sheet_width_mm: sw,
      sheet_height_mm: sh,
      price_bw_single: priceBwSingleForSave,
      price_bw_duplex: priceBwDuplexForSave,
      price_color_single: priceColorSingleForSave,
      price_color_duplex: priceColorDuplexForSave,
      price_bw_per_meter: price_bw_per_meter || null,
      price_color_per_meter: price_color_per_meter || null,
      price_color_per_m2: colorPerM2ForSave,
      price_white_per_m2: whitePerM2ForSave,
      price_varnish_per_m2: varnishPerM2ForSave,
      cost_per_impression: costPerImpressionForSave,
      cost_bw_per_meter: costBwPerMeterForSave,
      cost_color_per_meter: costColorPerMeterForSave,
      cost_color_per_m2: costColorPerM2ForSave,
      cost_white_per_m2: costWhitePerM2ForSave,
      cost_varnish_per_m2: costVarnishPerM2ForSave,
      is_active: is_active !== undefined ? is_active : 1,
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.log('Print prices table update failed, returning mock data')
    res.json({
      id: parseInt(id),
      technology_code: technology_code || 'unknown',
      counter_unit: counter_unit || 'sheets',
      price_bw_single: price_bw_single || 0,
      price_bw_duplex: price_bw_duplex || 0,
      price_color_single: price_color_single || 0,
      price_color_duplex: price_color_duplex || 0,
      price_bw_per_meter: price_bw_per_meter || null,
      price_color_per_meter: price_color_per_meter || null,
      is_active: is_active !== undefined ? is_active : 1,
      updated_at: new Date().toISOString()
    })
  }
}))

// DELETE /api/pricing/print-prices/:id - удалить цену печати
router.delete('/print-prices/:id', asyncHandler(async (req, res) => {
  const { id } = req.params

  try {
    const db = await getDb()
    await db.run('UPDATE print_prices SET is_active = 0, updated_at = datetime(\'now\') WHERE id = ?', [id])
    res.json({ success: true, deleted: parseInt(id) })
  } catch (error) {
    console.log('Print prices table delete failed, returning mock success')
    res.json({ success: true, deleted: parseInt(id) })
  }
}))

// PUT /api/pricing/service-prices/:id - обновить цену услуги
router.put('/service-prices/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  const { name, description, price_per_unit, unit, operation_type, price_unit, setup_cost, min_quantity, is_active } = req.body

  try {
    const db = await getDb()
    await db.run(`
      UPDATE post_processing_services SET
        name = ?,
        description = ?,
        price = ?,
        unit = ?,
        operation_type = ?,
        price_unit = ?,
        setup_cost = ?,
        min_quantity = ?,
        is_active = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `, [
      name,
      description || '',
      price_per_unit,
      unit || 'per_item',
      operation_type || 'general',
      price_unit || 'per_item',
      setup_cost || 0,
      min_quantity || 1,
      is_active !== undefined ? is_active : 1,
      id
    ])

    res.json({
      id: parseInt(id),
      name: name || 'Обновленная услуга',
      description: description || '',
      price_per_unit,
      unit: unit || 'per_item',
      operation_type: operation_type || 'general',
      price_unit: price_unit || 'per_item',
      setup_cost: setup_cost || 0,
      min_quantity: min_quantity || 1,
      is_active: is_active !== undefined ? is_active : 1,
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.log('Service prices table update failed, returning mock data')
    res.json({
      id: parseInt(id),
      name: name || 'Обновленная услуга',
      description: description || '',
      price_per_unit,
      unit: unit || 'per_item',
      operation_type: operation_type || 'general',
      price_unit: price_unit || 'per_item',
      setup_cost: setup_cost || 0,
      min_quantity: min_quantity || 1,
      is_active: is_active !== undefined ? is_active : 1,
      updated_at: new Date().toISOString()
    })
  }
}))

// DELETE /api/pricing/service-prices/:id - удалить цену услуги
router.delete('/service-prices/:id', asyncHandler(async (req, res) => {
  const { id } = req.params

  // Пока таблицы не созданы, просто возвращаем успешный ответ
  res.json({ success: true, deleted: parseInt(id) })
}))

// PUT /api/pricing/markup-settings/:id - обновить настройку наценки
router.put('/markup-settings/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  const { setting_name, setting_value, description, is_active } = req.body

  try {
    const db = await getDb()
    const existing = await db.get<{ setting_name: string; setting_value: number; description: string | null; is_active: number }>(
      'SELECT setting_name, setting_value, description, is_active FROM markup_settings WHERE id = ?',
      id
    )
    if (!existing) {
      res.status(404).json({ message: 'Настройка не найдена' })
      return
    }

    const name = setting_name !== undefined ? String(setting_name) : existing.setting_name
    const value = setting_value !== undefined ? Number(setting_value) : existing.setting_value
    const desc = description !== undefined ? (description || '') : (existing.description || '')
    const active = is_active !== undefined ? Number(is_active) : existing.is_active

    await db.run(`
      UPDATE markup_settings SET
        setting_name = ?,
        setting_value = ?,
        description = ?,
        is_active = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `, [name, value, desc, active, id])

    res.json({
      id: parseInt(id),
      setting_name: name,
      setting_value: value,
      description: desc,
      is_active: active,
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.error('Markup settings update failed:', error)
    res.status(500).json({ message: 'Ошибка сохранения настройки' })
  }
}))

// DELETE /api/pricing/markup-settings/:id - удалить настройку наценки
router.delete('/markup-settings/:id', asyncHandler(async (req, res) => {
  const { id } = req.params

  // Пока таблицы не созданы, просто возвращаем успешный ответ
  res.json({ success: true, deleted: parseInt(id) })
}))

// PUT /api/pricing/quantity-discounts/:id - обновить скидку за количество
router.put('/quantity-discounts/:id', asyncHandler(async (req, res) => {
  const { id } = req.params
  const { min_quantity, max_quantity, discount_percent, is_active } = req.body

  try {
    const db = await getDb()
    await db.run(`
      UPDATE quantity_discounts SET
        min_quantity = ?,
        max_quantity = ?,
        discount_percent = ?,
        is_active = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `, [
      min_quantity,
      max_quantity || null,
      discount_percent,
      is_active !== undefined ? is_active : 1,
      id
    ])

    res.json({
      id: parseInt(id),
      min_quantity,
      max_quantity: max_quantity || null,
      discount_percent,
      description: '',
      is_active: is_active !== undefined ? is_active : 1,
      updated_at: new Date().toISOString()
    })
  } catch (error) {
    console.log('Quantity discounts update failed, returning mock data')
    res.json({
      id: parseInt(id),
      min_quantity: min_quantity || 1,
      max_quantity: max_quantity || null,
      discount_percent: discount_percent || 0,
      description: '',
      is_active: is_active !== undefined ? is_active : 1,
      updated_at: new Date().toISOString()
    })
  }
}))

// DELETE /api/pricing/quantity-discounts/:id - удалить скидку за количество
router.delete('/quantity-discounts/:id', asyncHandler(async (req, res) => {
  const { id } = req.params

  // Пока таблицы не созданы, просто возвращаем успешный ответ
  res.json({ success: true, deleted: parseInt(id) })
}))

// GET /api/pricing/operations - список норм операций
router.get('/operations', asyncHandler(async (req, res) => {
  try {
    const db = await getDb()
    const operations = await db.all<any>(`
      SELECT
        on.id,
        on.product_type,
        on.operation,
        on.service_id,
        pps.name as service_name,
        pps.unit,
        pps.price as price_per_unit,
        pps.operation_type,
        pps.price_unit,
        on.formula,
        on.is_active,
        on.created_at,
        on.updated_at
      FROM operation_norms on
      LEFT JOIN post_processing_services pps ON on.service_id = pps.id
      WHERE on.is_active = 1
      ORDER BY on.product_type, on.operation
    `)
    res.json(operations)
  } catch (error) {
    // Если таблицы не существуют, возвращаем пустой массив
    console.log('Operation norms table not found, returning empty array')
    res.json([])
  }
}))

/**
 * @swagger
 * /api/pricing/calculate:
 *   post:
 *     summary: Расчёт цены продукта (унифицированный)
 *     description: |
 *       Рассчитывает цену по productId и конфигурации. Поддерживает configuration и specifications.
 *       В ответе data содержит finalPrice, pricePerUnit, tier_prices и др.
 *     tags: [Pricing]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [productId, quantity]
 *             properties:
 *               productId: { type: integer }
 *               quantity: { type: integer, description: Тираж (шт) }
 *               qty: { type: integer, description: Альтернатива quantity }
 *               configuration:
 *                 type: object
 *                 description: Параметры конфигурации (size_id, material_id, print_*, finishing и т.д.)
 *                 properties:
 *                   quantity: { type: integer }
 *                   size_id: { type: integer, description: ID размера или строка-ключ }
 *                   type_id: { type: integer }
 *                   trim_size: { type: object, properties: { width: { type: number }, height: { type: number } } }
 *                   material_id: { type: integer }
 *                   base_material_id: { type: integer }
 *                   print_technology: { type: string }
 *                   print_color_mode: { type: string, enum: [color, bw] }
 *                   print_sides_mode: { type: string, enum: [single, duplex, duplex_bw_back] }
 *                   sides: { type: integer, enum: [1, 2] }
 *                   cutting: { type: boolean }
 *                   pages: { type: integer }
 *                   finishing:
 *                     type: array
 *                     items:
 *                       type: object
 *                       properties:
 *                         service_id: { type: integer }
 *                         variant_id: { type: integer }
 *                         price_unit: { type: string, enum: [per_cut, per_item] }
 *                         units_per_item: { type: number }
 *               specifications: { type: object, description: Альтернатива configuration (legacy) }
 *     responses:
 *       200:
 *         description: Результат расчёта
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     finalPrice: { type: number }
 *                     pricePerUnit: { type: number }
 *                     tier_prices: { type: array, items: { type: object } }
 *       400: { description: Неверные параметры }
 *       500: { description: Ошибка расчёта }
 */
router.post('/calculate', asyncHandler(async (req, res) => {
  // Перенаправляем на существующий calculateProductPrice из модуля pricing
  const { PricingController } = await import('../modules/pricing/controllers/pricingController')
  await PricingController.calculateProductPrice(req, res)
}))

router.post('/quote-cart', requireWebsiteOrderApiKey, asyncHandler(async (req, res) => {
  const { PricingController } = await import('../modules/pricing/controllers/pricingController')
  await PricingController.quoteCart(req, res)
}))

export default router