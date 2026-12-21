import { getDb } from '../../db'
import { UnifiedPricingService } from '../pricing/services/unifiedPricingService'
import { PriceTypeService } from '../pricing/services/priceTypeService'
import { PricingServiceRepository } from '../pricing/repositories/serviceRepository'
import {
  collectMaterialIdsFromSimplified,
  collectServiceIdsFromSimplified,
  normalizeConfigDataForPersistence,
  parseParameterOptions,
} from '../products/routes/helpers'
import { logger } from '../../utils/logger'
import { findReplyExamples } from './replyExamples'
import { AiReplyExamplesService } from './replyExamplesService'

export interface GeminiFunctionDeclaration {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export const CRM_TOOL_DECLARATIONS: GeminiFunctionDeclaration[] = [
  {
    name: 'search_products',
    description:
      'Поиск продуктов в каталоге CRM по названию или ключевому слову (например: "визитки", "листовки", "наклейки", "баннер", "блокнот"). Если query пустой — возвращает список активных продуктов.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Поисковый запрос на русском языке (опционально)',
        },
        limit: {
          type: 'INTEGER',
          description: 'Максимум результатов (по умолчанию 15)',
        },
      },
    },
  },
  {
    name: 'get_product_schema',
    description:
      'Получить полную схему параметров продукта из CRM: подтипы (type_id), доступные размеры (size_id), материалы (material_id), технологии и режимы печати, отделку (finishing service_id/variant_id) и активные типы цен. Вызывай перед расчётом, чтобы знать точные ID и какие параметры нужно уточнить у клиента.',
    parameters: {
      type: 'OBJECT',
      properties: {
        productId: {
          type: 'INTEGER',
          description: 'ID продукта из search_products',
        },
      },
      required: ['productId'],
    },
  },
  {
    name: 'list_price_types',
    description:
      'Получить список всех активных типов цен (например: standard, online, urgent, promo, special) с множителями и сроками производства в днях.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'calculate_price_matrix',
    description:
      'Рассчитать точную цену продукта через официальный калькулятор CRM (UnifiedPricingService) сразу по нескольким типам цен (или по всем активным). Всегда используй этот инструмент для любых цифр цены — никогда не выдумывай цены самостоятельно.',
    parameters: {
      type: 'OBJECT',
      properties: {
        productId: {
          type: 'INTEGER',
          description: 'ID продукта',
        },
        quantity: {
          type: 'INTEGER',
          description: 'Тираж (количество штук)',
        },
        configuration: {
          type: 'OBJECT',
          description:
            'Конфигурация параметров продукта из get_product_schema: size_id, type_id, trim_size ({width, height}), material_id, base_material_id, print_technology, print_color_mode (color|bw), print_sides_mode (single|duplex|duplex_bw_back), sides (1|2), cutting (boolean — ОБЯЗАТЕЛЬНО ставь true для листовой продукции с резкой: визитки, листовки, флаеры, открытки, бирки, сертификаты, если не указано "без резки" и не используется плоттерная резка), pages (integer), finishing ([{service_id, variant_id?, price_unit?, units_per_item?}]).',
        },
        priceTypes: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description:
            'Ключи типов цен для расчёта (например ["online", "standard", "urgent"]). Если не передано — считаются все активные типы цен.',
        },
      },
      required: ['productId', 'quantity'],
    },
  },
  {
    name: 'get_popular_order_configs',
    description:
      'Посмотреть статистику реальных прошлых заказов из CRM по названию продукта или ключевому слову: какие тиражи, материалы, параметры и цены чаще всего заказывали клиенты.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Название или ключевое слово продукта (например "визитки")',
        },
        limit: {
          type: 'INTEGER',
          description: 'Сколько примеров вернуть (по умолчанию 10)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_knowledge_base',
    description:
      'Поиск по внутренней базе знаний типографии (требования к макетам, правила срочности, доставки, предоплаты, скидок, дизайна, регламенты).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Поисковый запрос',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_reply_examples',
    description:
      'Получить 1–4 эталонных примера клиентских ответов PrintCore (тон, структура, уточняющие вопросы, подача тиражной вилки и ссылки на сайт) по категории или теме запроса. В примерах нет цен — цены ВСЕГДА считать через calculate_price_matrix.',
    parameters: {
      type: 'OBJECT',
      properties: {
        topic: {
          type: 'STRING',
          description: 'Тема или категория запроса (например: "визитки", "наклейки", "кружки", "футболки", "журнал", "предоплата", "уточнение")',
        },
        limit: {
          type: 'INTEGER',
          description: 'Сколько примеров вернуть (по умолчанию 2, максимум 4)',
        },
      },
      required: ['topic'],
    },
  },
]

function normalizeSearch(value: unknown): string {
  return String(value ?? '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е')
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractPlainTextFromTipTap(node: unknown, maxLen = 900): string {
  const parts: string[] = []
  const walk = (n: unknown): void => {
    if (!n || parts.join(' ').length >= maxLen) return
    if (typeof n === 'string') {
      parts.push(n)
      return
    }
    if (Array.isArray(n)) {
      for (const item of n) walk(item)
      return
    }
    if (typeof n === 'object') {
      const obj = n as Record<string, unknown>
      if (typeof obj.text === 'string') parts.push(obj.text)
      if (Array.isArray(obj.content)) walk(obj.content)
    }
  }
  walk(node)
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

async function execSearchProducts(args: Record<string, unknown>) {
  const db = await getDb()
  const rawQuery = String(args.query ?? '').trim()
  const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 40)

  const rows = await db.all<Array<{
    id: number
    name: string
    description: string | null
    calculator_type: string | null
    category_name: string | null
    route_key: string | null
    is_active: number
  }>>(
    `SELECT p.id, p.name, p.description, p.calculator_type, p.route_key, p.is_active,
            pc.name AS category_name
     FROM products p
     LEFT JOIN product_categories pc ON pc.id = p.category_id
     WHERE COALESCE(p.is_active, 1) = 1
     ORDER BY p.name ASC`,
  )

  const needle = normalizeSearch(rawQuery)
  const tokens = needle ? needle.split(' ').filter(Boolean) : []
  const filtered = tokens.length === 0
    ? rows
    : rows.filter((row) => {
        const hay = normalizeSearch(`${row.name} ${row.category_name ?? ''} ${row.route_key ?? ''} ${row.description ?? ''}`)
        return tokens.every((t) => hay.includes(t))
      })

  return {
    totalMatched: filtered.length,
    products: filtered.slice(0, limit).map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category_name,
      calculator_type: r.calculator_type,
      description: r.description ? String(r.description).slice(0, 200) : null,
    })),
  }
}

function parseJsonSafe(raw: unknown): any {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }
  return null
}

function normalizeAllowedPriceTypes(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const list = [...new Set(raw.map((k) => String(k ?? '').trim().toLowerCase()).filter(Boolean))]
  return list.length > 0 ? list : null
}

/**
 * Достаёт разрешённые типы цен продукта/подтипа из product_template_configs:
 * 1) simplified.typeConfigs[typeId].allowed_price_types
 * 2) simplified.allowed_price_types
 * 3) constraints.allowed_price_types
 */
function resolveAllowedPriceTypes(
  configData: any,
  constraintsRaw: unknown,
  typeId?: unknown,
): string[] | null {
  const simplified = configData?.simplified ?? null
  if (simplified && typeId != null && simplified.typeConfigs) {
    const tc = simplified.typeConfigs[String(typeId)]
    const fromType = normalizeAllowedPriceTypes(tc?.allowed_price_types)
    if (fromType) return fromType
  }
  const fromSimplified = normalizeAllowedPriceTypes(simplified?.allowed_price_types)
  if (fromSimplified) return fromSimplified
  const constraints = parseJsonSafe(constraintsRaw)
  const fromConstraints = normalizeAllowedPriceTypes(constraints?.allowed_price_types)
  if (fromConstraints) return fromConstraints
  return null
}

async function execGetProductSchema(args: Record<string, unknown>) {
  const productId = Number(args.productId)
  if (!Number.isInteger(productId) || productId <= 0) {
    return { error: 'Некорректный productId' }
  }
  const db = await getDb()
  const product = await db.get<any>(
    `SELECT p.id, p.name, p.description, p.calculator_type, pc.name AS category_name
     FROM products p
     LEFT JOIN product_categories pc ON pc.id = p.category_id
     WHERE p.id = ?`,
    [productId],
  )
  if (!product) {
    return { error: `Продукт #${productId} не найден` }
  }

  const templateRow = await db.get<any>(
    `SELECT config_data, constraints FROM product_template_configs
     WHERE product_id = ? AND name = 'template' AND is_active = 1
     ORDER BY id DESC LIMIT 1`,
    [productId],
  )

  let configData: any = null
  if (templateRow?.config_data) {
    try {
      const parsed = typeof templateRow.config_data === 'string'
        ? JSON.parse(templateRow.config_data)
        : templateRow.config_data
      configData = normalizeConfigDataForPersistence(parsed)
    } catch {
      configData = null
    }
  }

  const simplified = configData?.simplified ?? null
  const materialIds = simplified ? collectMaterialIdsFromSimplified(simplified) : []
  const serviceIds = simplified ? collectServiceIdsFromSimplified(simplified) : []

  const materialsMap = new Map<number, { id: number; name: string; density: number | null; unit: string | null; paper_type: string | null }>()
  const allMatIds = [...new Set(materialIds)]
  if (allMatIds.length > 0) {
    const placeholders = allMatIds.map(() => '?').join(',')
    const matRows = await db.all<any[]>(
      `SELECT m.id, m.name, m.density, m.unit, pt.name AS paper_type
       FROM materials m
       LEFT JOIN paper_types pt ON pt.id = m.paper_type_id
       WHERE m.id IN (${placeholders})`,
      allMatIds,
    )
    for (const m of matRows) {
      materialsMap.set(Number(m.id), {
        id: Number(m.id),
        name: m.name,
        density: m.density != null ? Number(m.density) : null,
        unit: m.unit ?? null,
        paper_type: m.paper_type ?? null,
      })
    }
  }

  const linkedMaterials = await db.all<any[]>(
    `SELECT m.id, m.name, m.density, m.unit, pt.name AS paper_type
     FROM product_materials pm
     JOIN materials m ON m.id = pm.material_id
     LEFT JOIN paper_types pt ON pt.id = m.paper_type_id
     WHERE pm.product_id = ?
     ORDER BY m.name ASC`,
    [productId],
  )
  for (const m of linkedMaterials) {
    if (!materialsMap.has(Number(m.id))) {
      materialsMap.set(Number(m.id), {
        id: Number(m.id),
        name: m.name,
        density: m.density != null ? Number(m.density) : null,
        unit: m.unit ?? null,
        paper_type: m.paper_type ?? null,
      })
    }
  }

  const servicesSummary: Array<{ id: number; name: string; operation_type?: string; variants?: Array<{ id: number; name: string }> }> = []
  if (serviceIds.length > 0) {
    try {
      const allServices = await PricingServiceRepository.listServices()
      const idSet = new Set(serviceIds.map(Number))
      for (const s of allServices) {
        if (!idSet.has(Number(s.id))) continue
        let variants: Array<{ id: number; name: string }> | undefined
        try {
          const vs = await PricingServiceRepository.listServiceVariants(Number(s.id))
          if (Array.isArray(vs) && vs.length > 0) {
            variants = vs.slice(0, 20).map((v: any) => ({ id: Number(v.id), name: String(v.variantName ?? v.variant_name ?? v.name ?? '') }))
          }
        } catch {}
        servicesSummary.push({
          id: Number(s.id),
          name: String((s as any).name ?? ''),
          operation_type: (s as any).operationType ?? (s as any).operation_type,
          variants,
        })
      }
    } catch {}
  }

  const summarizeSize = (sz: any) => ({
    size_id: sz.id,
    label: sz.label,
    width_mm: sz.width_mm,
    height_mm: sz.height_mm,
    allowed_material_ids: Array.isArray(sz.allowed_material_ids) ? sz.allowed_material_ids : undefined,
    print_options: Array.isArray(sz.print_prices)
      ? sz.print_prices.map((p: any) => ({
          technology_code: p.technology_code,
          color_mode: p.color_mode,
          sides_mode: p.sides_mode,
        }))
      : undefined,
    finishing: Array.isArray(sz.finishing)
      ? sz.finishing.map((f: any) => ({
          service_id: f.service_id,
          variant_id: f.variant_id,
          required: !!f.required,
          price_unit: f.price_unit,
        }))
      : undefined,
  })

  let simplifiedSummary: Record<string, unknown> | null = null
  if (simplified) {
    const types = Array.isArray(simplified.types)
      ? simplified.types.map((t: any) => ({
          type_id: t.id,
          name: t.name,
          allowed_price_types: normalizeAllowedPriceTypes(
            simplified.typeConfigs?.[String(t.id)]?.allowed_price_types,
          ) ?? undefined,
          plotter_enabled: simplified.typeConfigs?.[String(t.id)]?.plotter?.enabled === true,
          sizes: Array.isArray(simplified.typeConfigs?.[String(t.id)]?.sizes)
            ? simplified.typeConfigs[String(t.id)].sizes.map(summarizeSize)
            : [],
        }))
      : undefined

    simplifiedSummary = {
      types,
      sizes: Array.isArray(simplified.sizes) ? simplified.sizes.map(summarizeSize) : undefined,
      multi_page: simplified.pages ? { min: simplified.pages.min, max: simplified.pages.max, step: simplified.pages.step } : undefined,
    }
  }

  const parameters = await db.all<any[]>(
    `SELECT name, label, type, options, is_required, min_value, max_value
     FROM product_parameters WHERE product_id = ? ORDER BY sort_order ASC`,
    [productId],
  )

  const priceTypes = await PriceTypeService.list(true)
  const productAllowedPriceTypes = resolveAllowedPriceTypes(configData, templateRow?.constraints)
  const filteredActivePriceTypes = productAllowedPriceTypes
    ? priceTypes.filter((pt) => productAllowedPriceTypes.includes(pt.key.toLowerCase()))
    : priceTypes

  return {
    product: {
      id: product.id,
      name: product.name,
      category: product.category_name,
      calculator_type: product.calculator_type,
      description: product.description,
    },
    allowed_price_types: productAllowedPriceTypes ?? undefined,
    simplified: simplifiedSummary,
    materials: Array.from(materialsMap.values()).slice(0, 80),
    finishingServices: servicesSummary,
    parameters: parameters.map((p) => ({
      name: p.name,
      label: p.label || p.name,
      type: p.type,
      required: !!p.is_required,
      options: parseParameterOptions(p.options),
      min: p.min_value,
      max: p.max_value,
    })),
    activePriceTypes: (filteredActivePriceTypes.length > 0 ? filteredActivePriceTypes : priceTypes).map((pt) => ({
      key: pt.key,
      name: pt.name,
      multiplier: pt.multiplier,
      productionDays: pt.productionDays,
      description: pt.description,
    })),
  }
}

async function execListPriceTypes() {
  const list = await PriceTypeService.list(true)
  return {
    priceTypes: list.map((pt) => ({
      key: pt.key,
      name: pt.name,
      multiplier: pt.multiplier,
      productionDays: pt.productionDays,
      description: pt.description,
    })),
  }
}

async function execCalculatePriceMatrix(args: Record<string, unknown>) {
  const productId = Number(args.productId)
  const quantity = Number(args.quantity)
  if (!Number.isInteger(productId) || productId <= 0) {
    return { error: 'Некорректный productId' }
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { error: 'Некорректный тираж (quantity должен быть > 0)' }
  }

  const baseConfig =
    args.configuration && typeof args.configuration === 'object' && !Array.isArray(args.configuration)
      ? ({ ...(args.configuration as Record<string, unknown>) })
      : {}

  const activePriceTypes = await PriceTypeService.list(true)

  // Читаем allowed_price_types именно этого продукта/подтипа из CRM, чтобы отдавать клиенту только разрешённые цены
  let allowedPriceTypes: string[] | null = null
  try {
    const db = await getDb()
    const tpl = await db.get<any>(
      `SELECT config_data, constraints FROM product_template_configs
       WHERE product_id = ? AND name = 'template' AND is_active = 1
       ORDER BY id DESC LIMIT 1`,
      [productId],
    )
    if (tpl) {
      const parsedCfg = parseJsonSafe(tpl.config_data)
      const normCfg = parsedCfg ? normalizeConfigDataForPersistence(parsedCfg) : null
      let effectiveTypeId = (baseConfig as any).type_id ?? (baseConfig as any).typeId
      // Если модель не передала type_id, но у продукта всего 1 подтип — берём его автоматически
      if (effectiveTypeId == null && Array.isArray(normCfg?.simplified?.types) && normCfg.simplified.types.length === 1) {
        effectiveTypeId = normCfg.simplified.types[0]?.id
      }
      allowedPriceTypes = resolveAllowedPriceTypes(normCfg, tpl.constraints, effectiveTypeId)
    }
  } catch (err) {
    logger.warn('Failed to resolve allowed_price_types for calculate_price_matrix', {
      productId,
      error: (err as Error).message,
    })
  }

  // Когда у продукта/подтипа задан allowed_price_types — ВСЕГДА считаем ровно его,
  // чтобы модель не могла случайно запросить только ['standard', 'online'] и потерять 'special'/'promo'.
  const requestedKeys = Array.isArray(args.priceTypes) && args.priceTypes.length > 0
    ? args.priceTypes.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
    : activePriceTypes.map((pt) => pt.key)

  const effectiveKeys = allowedPriceTypes ?? requestedKeys

  const selectedTypes = effectiveKeys
    .map((key) => activePriceTypes.find((pt) => pt.key.toLowerCase() === key) ?? {
      key,
      name: key,
      multiplier: 1,
      productionDays: 3,
      description: null,
    })

  if (selectedTypes.length === 0) {
    selectedTypes.push({ key: 'standard', name: 'Стандарт', multiplier: 1, productionDays: 3, description: null })
  }

  const quotes: Array<Record<string, unknown>> = []
  for (const pt of selectedTypes.slice(0, 8)) {
    try {
      const cfg = {
        ...baseConfig,
        quantity,
        priceType: pt.key,
        price_type: pt.key,
      }
      const res = await UnifiedPricingService.calculatePrice(productId, cfg, quantity)
      quotes.push({
        priceTypeKey: pt.key,
        priceTypeName: pt.name,
        productionDays: pt.productionDays,
        productName: res.productName,
        quantity: res.quantity,
        finalPrice: res.finalPrice,
        pricePerUnit: res.pricePerUnit,
        materialCost: res.materialCost,
        operationsCost: res.operationsCost,
        sheetsNeeded: res.sheetsNeeded,
        itemsPerSheet: res.itemsPerSheet,
        cutsPerSheet: res.cutsPerSheet,
        cuttingIncluded: Boolean((baseConfig as any).cutting === true || res.operations.some((o) => o.operationType === 'cut')),
        materials: res.materials.map((m) => ({
          name: m.materialName,
          quantity: m.quantity,
          unit: m.unit,
          totalCost: m.totalCost,
        })),
        operations: res.operations.map((o) => ({
          name: o.operationName,
          quantity: o.quantity,
          totalCost: o.totalCost,
        })),
        tier_prices: res.tier_prices?.slice(0, 10),
        warnings: res.warnings,
      })
    } catch (err) {
      quotes.push({
        priceTypeKey: pt.key,
        priceTypeName: pt.name,
        error: err instanceof Error ? err.message : 'Ошибка расчёта',
      })
    }
  }

  const validQuotes = quotes.filter((q) => typeof q.finalPrice === 'number' && Number.isFinite(q.finalPrice))
  let finalQuotes = quotes
  if (validQuotes.length > 2) {
    // Как на сайте printcore.by: оставляем РОВНО 2 цены:
    // 1) Срочная/базовая (standard или urgent)
    // 2) Самая выгодная промо-цена (min finalPrice — автоматически берёт special/promo вместо online)
    const fastQuote =
      validQuotes.find((q) => q.priceTypeKey === 'standard') ??
      validQuotes.find((q) => q.priceTypeKey === 'urgent') ??
      validQuotes.reduce((a, b) => (Number(a.finalPrice) >= Number(b.finalPrice) ? a : b))
    const promoCandidates = validQuotes.filter((q) => q.priceTypeKey !== fastQuote.priceTypeKey)
    const cheapestQuote = promoCandidates.reduce((a, b) =>
      Number(a.finalPrice) <= Number(b.finalPrice) ? a : b,
    )
    finalQuotes = [fastQuote, cheapestQuote]
  }

  return {
    productId,
    quantity,
    allowed_price_types: allowedPriceTypes ?? undefined,
    configurationUsed: baseConfig,
    tariffGuide: {
      rule: 'Показывай клиенту ТОЛЬКО цены из массива quotes (ровно 2 цены как на сайте printcore.by: срочная/базовая и самая выгодная через сайт printcore.by до 48 ч). Переписывай finalPrice точно без округлений и НЕ добавляй других тарифов.',
    },
    quotes: finalQuotes,
  }
}

async function execGetPopularOrderConfigs(args: Record<string, unknown>) {
  const db = await getDb()
  const query = String(args.query ?? '').trim()
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25)
  if (!query) return { examples: [] }

  const like = `%${query}%`
  const rows = await db.all<Array<{
    type: string
    params: string | null
    price: number
    quantity: number
    sides: number | null
  }>>(
    `SELECT i.type, i.params, i.price, i.quantity, i.sides
     FROM items i
     WHERE LOWER(i.type) LIKE LOWER(?) OR LOWER(COALESCE(i.params, '')) LIKE LOWER(?)
     ORDER BY i.id DESC
     LIMIT ?`,
    [like, like, limit],
  )

  return {
    count: rows.length,
    examples: rows.map((r) => {
      let parsedParams: unknown = r.params
      if (typeof r.params === 'string') {
        try {
          parsedParams = JSON.parse(r.params)
        } catch {}
      }
      return {
        type: r.type,
        quantity: r.quantity,
        price: r.price,
        sides: r.sides,
        params: parsedParams,
      }
    }),
  }
}

async function execSearchKnowledgeBase(args: Record<string, unknown>) {
  const db = await getDb()
  const query = String(args.query ?? '').trim()
  if (!query) return { articles: [] }
  const like = `%${query}%`

  try {
    const rows = await db.all<Array<{
      id: number
      title: string
      summary: string | null
      content_json: string | null
      category_name: string | null
    }>>(
      `SELECT a.id, a.title, a.summary, a.content_json, c.name AS category_name
       FROM kb_articles a
       LEFT JOIN kb_categories c ON c.id = a.category_id
       WHERE a.status = 'published'
         AND (LOWER(a.title) LIKE LOWER(?) OR LOWER(COALESCE(a.summary, '')) LIKE LOWER(?) OR LOWER(COALESCE(a.content_json, '')) LIKE LOWER(?))
       ORDER BY a.updated_at DESC
       LIMIT 5`,
      [like, like, like],
    )

    return {
      articles: rows.map((r) => {
        let excerpt = r.summary || ''
        let body = ''
        if (r.content_json) {
          try {
            body = extractPlainTextFromTipTap(JSON.parse(r.content_json), 1200)
          } catch {}
        }
        if (!excerpt) excerpt = body
        return {
          id: r.id,
          title: r.title,
          category: r.category_name,
          excerpt,
          content: body || excerpt,
        }
      }),
    }
  } catch (err) {
    logger.warn('AI chat search_knowledge_base failed', { error: (err as Error).message })
    return { articles: [] }
  }
}

export async function executeCrmTool(
  name: string,
  rawArgs: unknown,
): Promise<{ ok: boolean; result: unknown; summary: string }> {
  const args =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {}

  try {
    switch (name) {
      case 'search_products': {
        const res = await execSearchProducts(args)
        return { ok: true, result: res, summary: `Найдено продуктов: ${res.totalMatched}` }
      }
      case 'get_product_schema': {
        const res = await execGetProductSchema(args)
        const ok = !('error' in res)
        return {
          ok,
          result: res,
          summary: ok ? `Схема: ${(res as any).product?.name ?? args.productId}` : String((res as any).error),
        }
      }
      case 'list_price_types': {
        const res = await execListPriceTypes()
        return { ok: true, result: res, summary: `Типов цен: ${res.priceTypes.length}` }
      }
      case 'calculate_price_matrix': {
        const res = await execCalculatePriceMatrix(args)
        const ok = !('error' in res)
        const quotesCount = Array.isArray((res as any).quotes) ? (res as any).quotes.length : 0
        return {
          ok,
          result: res,
          summary: ok ? `Расчёт #${args.productId} × ${args.quantity} шт (${quotesCount} тарифов)` : String((res as any).error),
        }
      }
      case 'get_popular_order_configs': {
        const res = await execGetPopularOrderConfigs(args)
        return { ok: true, result: res, summary: `Найдено прошлых заказов: ${res.count}` }
      }
      case 'search_knowledge_base': {
        const res = await execSearchKnowledgeBase(args)
        return { ok: true, result: res, summary: `Статей БЗ: ${res.articles.length}` }
      }
      case 'get_reply_examples': {
        const topic = String(args.topic ?? '').trim()
        const limit = Math.min(4, Math.max(1, Number(args.limit) || 2))
        const dbExamples = await AiReplyExamplesService.findApprovedForTopic(topic, limit)
        const remaining = Math.max(0, limit - dbExamples.length)
        const staticExamples = remaining > 0 ? findReplyExamples(topic, remaining) : []
        const examples = [...dbExamples, ...staticExamples]
        return {
          ok: true,
          result: {
            note: 'Используй только стиль, структуру и формулировки (в приоритете примеры с пометкой "одобрено оператором"). Все цены и сроки бери строго из CRM (calculate_price_matrix / list_price_types / search_knowledge_base).',
            examples,
          },
          summary: `Эталонных примеров: ${examples.length}${dbExamples.length > 0 ? ` (из БД: ${dbExamples.length})` : ''}`,
        }
      }
      default:
        return { ok: false, result: { error: `Неизвестный инструмент: ${name}` }, summary: 'Неизвестный инструмент' }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Ошибка инструмента'
    logger.error('CRM AI tool execution error', { name, args, error: msg })
    return { ok: false, result: { error: msg }, summary: msg }
  }
}
