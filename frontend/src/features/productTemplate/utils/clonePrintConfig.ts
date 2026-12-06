import type { SimplifiedSizeConfig, SimplifiedTypeConfig } from '../hooks/useProductTemplate'

/**
 * Копия только блока «Печать» с другого размера (технология по умолчанию + все строки print_prices с диапазонами).
 * Габариты размера, материалы, отделка не копируются.
 */
export function clonePrintBlockFromSize(
  source: SimplifiedSizeConfig,
): Pick<SimplifiedSizeConfig, 'default_print' | 'print_prices'> {
  const print_prices = (source.print_prices || []).map((pp) => ({
    technology_code: pp.technology_code,
    color_mode: pp.color_mode,
    sides_mode: pp.sides_mode,
    tiers: (pp.tiers || []).map((t) => ({
      min_qty: t.min_qty,
      max_qty: t.max_qty,
      unit_price: t.unit_price,
    })),
  }))
  const default_print = source.default_print
    ? { ...source.default_print }
    : undefined
  return { default_print, print_prices }
}

export function cloneTypeConfigWithNewSizeIds(
  source: SimplifiedTypeConfig,
  createSizeId: () => number,
): SimplifiedTypeConfig {
  const cloned = JSON.parse(JSON.stringify(source)) as SimplifiedTypeConfig
  const sizeIdMap = new Map<string, number>()
  cloned.sizes = (cloned.sizes || []).map((size) => {
    const id = createSizeId()
    sizeIdMap.set(String(size.id), id)
    return { ...size, id }
  })
  if (cloned.initial?.size_id != null) {
    cloned.initial.size_id = sizeIdMap.get(String(cloned.initial.size_id))
  }
  return cloned
}
