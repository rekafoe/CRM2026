import { Item } from '../../models/Item'

export type ItemRow = {
  id: number
  orderId: number
  type: string
  params: string | Record<string, unknown>
  price: number
  quantity: number
  printerId?: number | null
  printer_id?: number | null
  sides: number
  sheets: number
  waste: number
  clicks: number
  executor_user_id?: number | null
}

export const itemRowSelect =
  'id, orderId, type, params, price, quantity, printerId, sides, sheets, waste, clicks, executor_user_id'

export function mapItemRowToItem(row: ItemRow): Item {
  let parsedParams: Item['params']
  try {
    const raw = typeof row.params === 'string' ? JSON.parse(row.params) : row.params
    // Сохраняем все поля из raw, включая specifications, materials, services и т.д.
    parsedParams = {
      ...(raw as any),
      description: (raw as any)?.description ?? 'Без описания',
    }
  } catch {
    parsedParams = { description: 'Ошибка данных' }
  }
  // Сначала из колонки (с учётом разного регистра), затем из params — на проде колонка может не возвращаться
  const rawRow = row as Record<string, unknown>
  let rowPrinterId: unknown = rawRow.printerId ?? rawRow.printer_id ?? rawRow.PRINTERID
  if (rowPrinterId == null) {
    const key = Object.keys(rawRow).find((k) => k.toLowerCase() === 'printerid')
    if (key) rowPrinterId = rawRow[key]
  }
  if (rowPrinterId == null && parsedParams && typeof (parsedParams as any).printerId === 'number') {
    rowPrinterId = (parsedParams as any).printerId
  }
  const printerId =
    rowPrinterId != null && Number.isFinite(Number(rowPrinterId)) ? Number(rowPrinterId) : undefined
  return {
    id: row.id,
    orderId: row.orderId,
    type: row.type,
    params: parsedParams,
    price: row.price,
    quantity: row.quantity ?? 1,
    printerId,
    sides: row.sides,
    sheets: row.sheets,
    waste: row.waste,
    clicks: row.clicks,
    executor_user_id: row.executor_user_id ?? undefined,
  }
}

const LIGHT_LIST_HEAVY_KEYS = new Set([
  'designState',
  'design_state',
  'photoBatch',
  'photo_batch',
  'pages',
  'fabricJSON',
  'fabricJson',
  'previewDataUrl',
  'previewImage',
  'previewUrl',
  'thumbnails',
  'uploadedFiles',
  'layout',
  'canvasJson',
  'elements',
  'objects',
  'images',
  'assets',
  'layers',
])

const LIGHT_LIST_PRESERVED_STRING_KEYS = new Set([
  'description',
  'productName',
  'name',
  'title',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stripHeavyFieldsFromRecord(
  record: Record<string, unknown>,
  maxStringLength: number,
  preserveStringKeys: Set<string> | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (LIGHT_LIST_HEAVY_KEYS.has(key)) continue
    if (typeof value === 'string') {
      const preserved = preserveStringKeys?.has(key) ?? false
      if (!preserved && (value.startsWith('data:image/') || value.length > maxStringLength)) {
        continue
      }
      out[key] = value
      continue
    }
    if (key === 'specifications' && isPlainObject(value)) {
      out[key] = stripHeavyFieldsFromRecord(value, 1000, null)
      continue
    }
    out[key] = value
  }
  return out
}

/**
 * Облегчённая копия позиции для list-эндпоинтов (light=1):
 * вырезает тяжёлые designState/photoBatch/data:image и длинные строки,
 * но сохраняет все поля, нужные для расчёта SLA (orderReadySla) и сумм (orderAmounts).
 */
export function stripHeavyItemParamsForLightList(item: Item): Item {
  const rawParams = (item as { params?: unknown }).params
  if (!isPlainObject(rawParams)) {
    return item
  }
  const lightParams = stripHeavyFieldsFromRecord(
    rawParams,
    2000,
    LIGHT_LIST_PRESERVED_STRING_KEYS,
  ) as Item['params']
  return {
    ...item,
    params: lightParams,
  }
}


