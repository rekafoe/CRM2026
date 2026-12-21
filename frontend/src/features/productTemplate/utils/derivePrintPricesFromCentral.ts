import { api } from '../../../api'
import type { SimplifiedConfig, SimplifiedPrintPrice, SimplifiedSizeConfig, SimplifiedTypeConfig } from '../hooks/useProductTemplate'
import { getEffectiveAllowedMaterialIds } from '../hooks/useProductTemplate'

export type PrintTechForDerive = {
  code: string
  pricing_mode?: 'per_sheet' | 'per_meter' | 'per_m2' | string
}

export type PrintModeForDerive = {
  color_mode: 'color' | 'bw'
  sides_mode: 'single' | 'duplex' | 'duplex_bw_back'
}

export type WarehouseMaterialSheetDims = {
  id: number
  sheet_width?: number | null
  sheet_height?: number | null
}

export function samePrintTechnology(a?: string, b?: string): boolean {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
}

export type PrintQtyTier = { min_qty: number; max_qty?: number; unit_price: number }

/** Цена колонки: точное совпадение порога, при нескольких ставках — ненулевая. Иначе действующая ступень. */
export function unitPriceForTierColumn(
  tiers: PrintQtyTier[] | null | undefined,
  columnMinQty: number,
): number {
  const column = Number(columnMinQty)
  if (!Number.isFinite(column)) return 0
  const list = Array.isArray(tiers) ? tiers : []
  const exact = list.filter((tier) => Number(tier.min_qty) === column)
  const exactPositive = exact.find((tier) => Number(tier.unit_price) > 0)
  if (exactPositive) return Number(exactPositive.unit_price)
  if (exact.length > 0) return Number(exact[0].unit_price) || 0

  let coverMin = Number.NEGATIVE_INFINITY
  let coverPrice = 0
  for (const tier of list) {
    const min = Number(tier.min_qty)
    const price = Number(tier.unit_price) || 0
    if (!Number.isFinite(min) || min > column || price <= 0) continue
    const max = tier.max_qty == null ? null : Number(tier.max_qty)
    if (max != null && Number.isFinite(max) && column > max) continue
    if (min >= coverMin) {
      coverMin = min
      coverPrice = price
    }
  }
  return coverPrice
}

/** Колонки таблицы печати — все пороги технологии, где есть цена, а не первая строка. */
export function printTierColumnsForTechnology(
  size: SimplifiedSizeConfig,
  technologyCode: string,
): PrintQtyTier[] | null {
  const rows = (size.print_prices || []).filter((row) =>
    samePrintTechnology(row.technology_code, technologyCode),
  )
  const withTiers = rows.filter((row) => Array.isArray(row.tiers) && row.tiers.length > 0)
  if (withTiers.length === 0) return null
  const byMin = new Map<number, PrintQtyTier>()
  for (const row of withTiers) {
    for (const tier of row.tiers) {
      const min = Number(tier.min_qty)
      if (!Number.isFinite(min)) continue
      const price = Number(tier.unit_price) || 0
      const prev = byMin.get(min)
      if (!prev || (prev.unit_price <= 0 && price > 0)) {
        byMin.set(min, {
          min_qty: min,
          max_qty: tier.max_qty == null ? undefined : Number(tier.max_qty),
          unit_price: price > 0 ? price : (prev?.unit_price ?? 0),
        })
      }
    }
  }
  return [...byMin.values()].sort((a, b) => a.min_qty - b.min_qty)
}

function collapseDerivedQtyTiers(
  tiers: Array<{ min_qty: number; max_qty?: number; unit_price: number }>,
): PrintQtyTier[] {
  const byMin = new Map<number, PrintQtyTier>()
  for (const tier of tiers) {
    const min = Number(tier.min_qty)
    if (!Number.isFinite(min)) continue
    const price = Number(tier.unit_price) || 0
    const prev = byMin.get(min)
    if (prev && prev.unit_price > 0 && price <= 0) continue
    byMin.set(min, {
      min_qty: min,
      max_qty: tier.max_qty == null ? undefined : Number(tier.max_qty),
      unit_price: price > 0 ? price : (prev?.unit_price ?? 0),
    })
  }
  return [...byMin.values()].sort((a, b) => a.min_qty - b.min_qty)
}

export function printVariantKey(
  color_mode: string | undefined,
  sides_mode: string | undefined,
): string {
  const color = color_mode === 'bw' ? 'bw' : 'color'
  const sides = sides_mode === 'duplex' || sides_mode === 'duplex_bw_back' ? sides_mode : 'single'
  return `${color}|${sides}`
}

export function firstMaterialIdWithSheetDims(
  allMaterials: WarehouseMaterialSheetDims[] | undefined,
  allowedIds: number[] | undefined,
): number | undefined {
  if (!allMaterials?.length || !allowedIds?.length) return undefined
  for (const rawId of allowedIds) {
    const id = Number(rawId)
    if (!Number.isFinite(id)) continue
    const m = allMaterials.find((x) => Number(x.id) === id)
    const sw = m != null ? Number(m.sheet_width) : 0
    const sh = m != null ? Number(m.sheet_height) : 0
    if (sw > 0 && sh > 0) return id
  }
  return undefined
}

export function isPerSheetPrintTech(
  printTechs: PrintTechForDerive[],
  technologyCode: string,
): boolean {
  const tech = printTechs.find((t) => samePrintTechnology(t.code, technologyCode))
  return tech?.pricing_mode === 'per_sheet'
}

export function remainingPrintModesForTechnology(
  size: SimplifiedSizeConfig,
  technologyCode: string,
): PrintModeForDerive[] {
  const remainingForTech = (size.print_prices || []).filter((row) =>
    samePrintTechnology(row.technology_code, technologyCode),
  )
  const modes: PrintModeForDerive[] = []
  const seenModes = new Set<string>()
  for (const row of remainingForTech) {
    const key = printVariantKey(row.color_mode, row.sides_mode)
    if (seenModes.has(key)) continue
    seenModes.add(key)
    const [color_mode, sides_mode] = key.split('|') as [
      'color' | 'bw',
      'single' | 'duplex' | 'duplex_bw_back',
    ]
    modes.push({ color_mode, sides_mode })
  }
  return modes
}

export function printModeLabel(mode: PrintModeForDerive): string {
  const color = mode.color_mode === 'color' ? 'цвет' : 'ч/б'
  const sides = mode.sides_mode === 'duplex' || mode.sides_mode === 'duplex_bw_back' ? 'двусторонне' : 'односторонне'
  return `${color}, ${sides}`
}

export function mergeDerivedPrintPrices(
  size: SimplifiedSizeConfig,
  technologyCode: string,
  derivedRows: SimplifiedPrintPrice[],
  itemsPerSheet?: number,
): SimplifiedSizeConfig {
  const remainingForTech = (size.print_prices || []).filter((row) =>
    samePrintTechnology(row.technology_code, technologyCode),
  )
  const otherTechnologies = (size.print_prices || []).filter(
    (row) => !samePrintTechnology(row.technology_code, technologyCode),
  )
  const derivedByKey = new Map(
    derivedRows.map((row) => [printVariantKey(row.color_mode, row.sides_mode), row] as const),
  )
  const nextForTech = remainingForTech.map((row) =>
    derivedByKey.get(printVariantKey(row.color_mode, row.sides_mode)) ?? row,
  )
  const next: SimplifiedSizeConfig = {
    ...size,
    print_prices: [...otherTechnologies, ...nextForTech],
  }
  if (itemsPerSheet != null && itemsPerSheet > 0) {
    next.min_qty = itemsPerSheet
  }
  return next
}

function typeUsesSheetPrintPrices(
  typeConfig: SimplifiedTypeConfig | undefined,
  config: SimplifiedConfig,
): boolean {
  if (config.material_driven_printing === true) return true
  const uv = typeConfig?.uv_print ?? config.uv_print
  const roll = typeConfig?.roll_m2 ?? config.roll_m2
  if (uv?.mode === 'flatbed_m2') return false
  if (roll?.mode === 'roll_wide_m2') return false
  return true
}

function uniqueTechnologyCodes(size: SimplifiedSizeConfig, onlyTech?: string): string[] {
  if (onlyTech) return [onlyTech]
  const codes: string[] = []
  const seen = new Set<string>()
  const push = (code: string | undefined) => {
    const trimmed = String(code || '').trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    codes.push(trimmed)
  }
  push(size.default_print?.technology_code)
  for (const row of size.print_prices || []) push(row.technology_code)
  return codes
}

export type DeriveRequestParams = {
  technology_code: string
  width_mm: number
  height_mm: number
  color_mode: 'color' | 'bw'
  sides_mode: 'single' | 'duplex'
  material_id?: number
  cut_margin_mm?: number
  cut_gap_mm?: number
  items_per_sheet_override?: number
}

export type DeriveFetchResult = {
  ok: boolean
  status: number
  data?: {
    items_per_sheet?: number
    tiers?: Array<{ min_qty: number; max_qty?: number; unit_price: number }>
    message?: string
    error?: string
  }
  error?: string
}

const DERIVE_BATCH_CHUNK_SIZE = 200

export function deriveRequestKey(params: DeriveRequestParams): string {
  const opt = (v: number | undefined) => (v == null || !Number.isFinite(Number(v)) ? '' : String(Number(v)))
  const sides = params.sides_mode === 'duplex' ? 'duplex' : 'single'
  return [
    String(params.technology_code || '').trim().toLowerCase(),
    String(Number(params.width_mm)),
    String(Number(params.height_mm)),
    params.color_mode === 'bw' ? 'bw' : 'color',
    sides,
    opt(params.material_id),
    opt(params.cut_margin_mm),
    opt(params.cut_gap_mm),
    opt(params.items_per_sheet_override),
  ].join('|')
}

function buildDeriveRequestParams(
  size: SimplifiedSizeConfig,
  technologyCode: string,
  mode: PrintModeForDerive,
  layoutMaterialId?: number,
): DeriveRequestParams {
  return {
    technology_code: technologyCode,
    width_mm: size.width_mm,
    height_mm: size.height_mm,
    color_mode: mode.color_mode,
    sides_mode: mode.sides_mode === 'duplex' || mode.sides_mode === 'duplex_bw_back' ? 'duplex' : 'single',
    ...(layoutMaterialId != null ? { material_id: layoutMaterialId } : {}),
    ...(size.cut_margin_mm != null ? { cut_margin_mm: size.cut_margin_mm } : {}),
    ...(size.cut_gap_mm != null ? { cut_gap_mm: size.cut_gap_mm } : {}),
    ...(size.items_per_sheet_override != null
      ? { items_per_sheet_override: size.items_per_sheet_override }
      : {}),
  }
}

function collectSizeDeriveRequests(options: {
  size: SimplifiedSizeConfig
  printTechs: PrintTechForDerive[]
  allMaterials?: WarehouseMaterialSheetDims[]
  allowedMaterialIds?: number[]
  technologyCode?: string
}): DeriveRequestParams[] {
  const { size, printTechs, allMaterials, allowedMaterialIds, technologyCode } = options
  if (!(size.width_mm > 0 && size.height_mm > 0)) return []
  const techs = uniqueTechnologyCodes(size, technologyCode).filter((code) =>
    isPerSheetPrintTech(printTechs, code),
  )
  if (techs.length === 0) return []
  const layoutMaterialId = firstMaterialIdWithSheetDims(allMaterials, allowedMaterialIds)
  const requests: DeriveRequestParams[] = []
  for (const tech of techs) {
    for (const mode of remainingPrintModesForTechnology(size, tech)) {
      requests.push(buildDeriveRequestParams(size, tech, mode, layoutMaterialId))
    }
  }
  return requests
}

export async function fetchDerivedPrintPricesBatch(
  requests: DeriveRequestParams[],
): Promise<Map<string, DeriveFetchResult>> {
  const uniqueByKey = new Map<string, DeriveRequestParams>()
  for (const req of requests) {
    const key = deriveRequestKey(req)
    if (!uniqueByKey.has(key)) uniqueByKey.set(key, req)
  }

  const results = new Map<string, DeriveFetchResult>()
  const entries = [...uniqueByKey.entries()]
  if (entries.length === 0) return results

  let useFallbackGet = false
  for (let i = 0; i < entries.length; i += DERIVE_BATCH_CHUNK_SIZE) {
    const chunk = entries.slice(i, i + DERIVE_BATCH_CHUNK_SIZE)
    if (!useFallbackGet) {
      try {
        const resp = await api.post('/pricing/print-prices/derive-batch', {
          items: chunk.map(([, req]) => req),
        })
        const raw = resp.data as { data?: unknown } | undefined
        const list = Array.isArray(raw?.data) ? raw.data : []
        for (let j = 0; j < chunk.length; j += 1) {
          const [key] = chunk[j]
          const item = list[j] as { status?: number; ok?: boolean; data?: DeriveFetchResult['data'] } | undefined
          if (!item) {
            results.set(key, { ok: false, status: 500, error: 'Пустой ответ пакетного расчёта' })
            continue
          }
          const status = Number(item.status ?? (item.ok ? 200 : 500))
          const ok = Boolean(item.ok ?? (status >= 200 && status < 300))
          results.set(key, {
            ok,
            status,
            data: item.data,
            ...(!ok ? { error: item.data?.error || item.data?.message || `HTTP ${status}` } : {}),
          })
        }
        continue
      } catch (e: unknown) {
        const status = (e as { response?: { status?: number } })?.response?.status
        if (status === 404) {
          useFallbackGet = true
        } else {
          const msg = e instanceof Error ? e.message : String(e)
          for (const [key] of chunk) {
            results.set(key, { ok: false, status: status ?? 500, error: msg })
          }
          continue
        }
      }
    }

    // Fallback при отсутствии batch-эндпоинта (rolling deploy / rollback): дедуплицированные GET
    for (const [key, req] of chunk) {
      try {
        const r = await api.get('/pricing/print-prices/derive', { params: req })
        const raw = r.data as ({ data?: unknown } & Record<string, unknown>) | undefined
        const data = (raw != null && raw.data !== undefined ? raw.data : raw) as DeriveFetchResult['data']
        results.set(key, { ok: true, status: 200, data })
      } catch (e: unknown) {
        const status = (e as { response?: { status?: number } })?.response?.status ?? 500
        const msg = e instanceof Error ? e.message : String(e)
        results.set(key, { ok: false, status, error: msg })
      }
    }
  }

  return results
}

export async function deriveSizePrintPricesFromCentral(options: {
  size: SimplifiedSizeConfig
  printTechs: PrintTechForDerive[]
  allMaterials?: WarehouseMaterialSheetDims[]
  allowedMaterialIds?: number[]
  technologyCode?: string
  prefetched?: Map<string, DeriveFetchResult>
}): Promise<{
  size: SimplifiedSizeConfig
  problems: string[]
  filledModes: number
  skipped?: string
}> {
  const { size, printTechs, allMaterials, allowedMaterialIds, technologyCode, prefetched } = options
  if (!(size.width_mm > 0 && size.height_mm > 0)) {
    return { size, problems: [], filledModes: 0, skipped: 'нет размера изделия' }
  }

  const techs = uniqueTechnologyCodes(size, technologyCode).filter((code) =>
    isPerSheetPrintTech(printTechs, code),
  )
  if (techs.length === 0) {
    return { size, problems: [], filledModes: 0, skipped: 'нет листовой технологии печати' }
  }

  const layoutMaterialId = firstMaterialIdWithSheetDims(allMaterials, allowedMaterialIds)
  const fetched =
    prefetched ?? (await fetchDerivedPrintPricesBatch(collectSizeDeriveRequests(options)))

  let nextSize = size
  const problems: string[] = []
  let filledModes = 0

  for (const tech of techs) {
    const modes = remainingPrintModesForTechnology(nextSize, tech)
    if (modes.length === 0) {
      problems.push(`${tech}: нет оставшихся режимов печати`)
      continue
    }

    const derivedRows: SimplifiedPrintPrice[] = []
    let itemsPerSheet: number | undefined

    for (const mode of modes) {
      const req = buildDeriveRequestParams(nextSize, tech, mode, layoutMaterialId)
      const res = fetched.get(deriveRequestKey(req))
      if (!res || !res.ok) {
        problems.push(`${tech} (${printModeLabel(mode)}): ${res?.error || 'Ошибка расчёта'}`)
        continue
      }
      const data = res.data
      if (data?.items_per_sheet != null) itemsPerSheet = data.items_per_sheet
      const tiers = data?.tiers ?? []
      const pricedTiers = tiers.filter((tier) => Number(tier.unit_price) > 0)
      if (pricedTiers.length > 0) {
        derivedRows.push({
          technology_code: tech,
          color_mode: mode.color_mode,
          sides_mode: mode.sides_mode,
          tiers: collapseDerivedQtyTiers(tiers.map((t) => ({
            min_qty: Number(t.min_qty),
            max_qty: t.max_qty == null ? undefined : Number(t.max_qty),
            unit_price: Number(t.unit_price) || 0,
          }))),
        })
      } else {
        const hint = data?.message || data?.error || 'Нет диапазонов тиража для этой комбинации в центральных ценах печати.'
        problems.push(`${tech} (${printModeLabel(mode)}): ${hint}`)
      }
    }

    if (derivedRows.length > 0) {
      nextSize = mergeDerivedPrintPrices(nextSize, tech, derivedRows, itemsPerSheet)
      filledModes += derivedRows.length
    }
  }

  if (filledModes === 0 && !problems.length) {
    return { size, problems, filledModes: 0, skipped: 'нет параметров печати для заполнения' }
  }

  return { size: nextSize, problems, filledModes }
}

export async function deriveAllProductPrintPricesFromCentral(options: {
  config: SimplifiedConfig
  printTechs: PrintTechForDerive[]
  allMaterials?: WarehouseMaterialSheetDims[]
}): Promise<{
  config: SimplifiedConfig
  filledSizes: number
  skippedSizes: number
  problems: string[]
}> {
  const { printTechs, allMaterials } = options
  let config = options.config
  const problems: string[] = []
  let filledSizes = 0
  let skippedSizes = 0

  const typed = Array.isArray(config.types) && config.types.length > 0 && config.typeConfigs
  if (typed) {
    const allRequests: DeriveRequestParams[] = []
    for (const type of config.types || []) {
      const typeConfig = config.typeConfigs?.[String(type.id)]
      if (!typeConfig || !typeUsesSheetPrintPrices(typeConfig, config)) continue
      for (const size of typeConfig.sizes || []) {
        allRequests.push(
          ...collectSizeDeriveRequests({
            size,
            printTechs,
            allMaterials,
            allowedMaterialIds: getEffectiveAllowedMaterialIds(typeConfig, size),
          }),
        )
      }
    }
    const prefetched = await fetchDerivedPrintPricesBatch(allRequests)

    const nextTypeConfigs = { ...config.typeConfigs }
    for (const type of config.types || []) {
      const typeKey = String(type.id)
      const typeConfig = nextTypeConfigs[typeKey]
      if (!typeConfig) continue
      if (!typeUsesSheetPrintPrices(typeConfig, config)) {
        skippedSizes += (typeConfig.sizes || []).length
        continue
      }
      const nextSizes: SimplifiedSizeConfig[] = []
      for (const size of typeConfig.sizes || []) {
        const result = await deriveSizePrintPricesFromCentral({
          size,
          printTechs,
          allMaterials,
          allowedMaterialIds: getEffectiveAllowedMaterialIds(typeConfig, size),
          prefetched,
        })
        const label = `${type.name || typeKey} / ${size.label || size.id}`
        if (result.filledModes > 0) {
          filledSizes += 1
          nextSizes.push(result.size)
        } else {
          skippedSizes += 1
          nextSizes.push(size)
        }
        for (const problem of result.problems) problems.push(`${label}: ${problem}`)
        if (
          result.skipped
          && result.filledModes === 0
          && result.skipped !== 'нет листовой технологии печати'
        ) {
          problems.push(`${label}: ${result.skipped}`)
        }
      }
      nextTypeConfigs[typeKey] = { ...typeConfig, sizes: nextSizes }
    }
    config = { ...config, typeConfigs: nextTypeConfigs }
    return { config, filledSizes, skippedSizes, problems }
  }

  if (!typeUsesSheetPrintPrices(undefined, config)) {
    return { config, filledSizes: 0, skippedSizes: (config.sizes || []).length, problems }
  }

  const allRequests: DeriveRequestParams[] = []
  for (const size of config.sizes || []) {
    allRequests.push(
      ...collectSizeDeriveRequests({
        size,
        printTechs,
        allMaterials,
        allowedMaterialIds: size.allowed_material_ids,
      }),
    )
  }
  const prefetched = await fetchDerivedPrintPricesBatch(allRequests)

  const nextSizes: SimplifiedSizeConfig[] = []
  for (const size of config.sizes || []) {
    const result = await deriveSizePrintPricesFromCentral({
      size,
      printTechs,
      allMaterials,
      allowedMaterialIds: size.allowed_material_ids,
      prefetched,
    })
    const label = String(size.label || size.id)
    if (result.filledModes > 0) {
      filledSizes += 1
      nextSizes.push(result.size)
    } else {
      skippedSizes += 1
      nextSizes.push(size)
    }
    for (const problem of result.problems) problems.push(`${label}: ${problem}`)
    if (
      result.skipped
      && result.filledModes === 0
      && result.skipped !== 'нет листовой технологии печати'
    ) {
      problems.push(`${label}: ${result.skipped}`)
    }
  }

  return { config: { ...config, sizes: nextSizes }, filledSizes, skippedSizes, problems }
}
