import { getDb } from '../../db'
import { UnifiedPricingService } from '../pricing/services/unifiedPricingService'
import { PriceTypeService } from '../pricing/services/priceTypeService'
import {
  extractProductAllowedPriceTypes,
  isPriceTypeVisibleForContext,
  resolveAllowedPriceTypeKeys,
} from '../pricing/services/priceTypeResolver'
import type {
  PriceTypeChannel,
  PriceTypeCustomerType,
  PriceTypeDTO,
} from '../pricing/dtos/priceType.dto'
import { PricingServiceRepository } from '../pricing/repositories/serviceRepository'
import {
  collectMaterialIdsFromSimplified,
  collectServiceIdsFromSimplified,
  normalizeConfigDataForPersistence,
  parseParameterOptions,
} from '../products/routes/helpers'
import { logger } from '../../utils/logger'
import { parseOrderLookupId } from '../orders/utils/orderSearchQuery'
import { findReplyExamples } from './replyExamples'
import { AiReplyExamplesService } from './replyExamplesService'

export interface GeminiFunctionDeclaration {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface CrmToolExecutionContext {
  mode?: 'manager' | 'client'
  channel?: PriceTypeChannel
  customerType?: PriceTypeCustomerType
  includeLegalOnly?: boolean
}

interface ResolvedToolContext {
  mode: 'manager' | 'client'
  channel: PriceTypeChannel
  customerType?: PriceTypeCustomerType
  includeLegalOnly: boolean
}

function resolveToolContext(ctx?: CrmToolExecutionContext): ResolvedToolContext {
  const mode: 'manager' | 'client' = ctx?.mode === 'client' ? 'client' : 'manager'
  const channel: PriceTypeChannel = ctx?.channel ?? (mode === 'client' ? 'website' : 'crm')
  const customerType: PriceTypeCustomerType | undefined =
    ctx?.customerType ?? (mode === 'client' ? 'individual' : undefined)
  const includeLegalOnly =
    ctx?.includeLegalOnly ?? (mode === 'manager' && customerType !== 'individual')
  return { mode, channel, customerType, includeLegalOnly }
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
      'Получить список активных типов цен с множителями, сроками готовности (slaLabel, slaLabelCrm, slaLabelWebsite), флагами isUrgent, legalOnly, showOnWebsite и политикой скидок юрлиц legalDiscountPolicy (с учётом текущего канала).',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'calculate_price_matrix',
    description:
      'Рассчитать точную цену продукта через официальный калькулятор CRM (UnifiedPricingService) по разрешённым для текущего канала типам цен. В режиме MANAGER возвращает все разрешённые тарифы CRM, в режиме CLIENT — только до 2 публичных тарифов сайта (без legalOnly). Всегда используй этот инструмент для любых цифр цены — никогда не выдумывай цены самостоятельно.',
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
            'Опциональный фильтр ключей типов цен (например ["online", "standard", "urgent"]). Если у продукта задан allowed_price_types, используется именно он (пересечённый с каналом).',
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
          description: 'Тема или категория запроса (например: "визитки", "наклейки", "кружки", "футболки", "журнал", "предоплата", "уточнение", "статус заказа")',
        },
        limit: {
          type: 'INTEGER',
          description: 'Сколько примеров вернуть (по умолчанию 2, максимум 4)',
        },
      },
      required: ['topic'],
    },
  },
  {
    name: 'get_order_status',
    description:
      'Найти заказ в CRM по номеру (например: "WEB-16843", "ORD-1234", "16843", "site-ord-16843"), проверить его текущий статус и получить последнюю предполагаемую дату готовности (в формате DD.MM) из позиций заказа.',
    parameters: {
      type: 'OBJECT',
      properties: {
        orderNumber: {
          type: 'STRING',
          description: 'Номер заказа, который назвал клиент (например "WEB-16843")',
        },
      },
      required: ['orderNumber'],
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

function getEffectiveMultiplier(
  pt: PriceTypeDTO,
  productMultipliers?: Record<string, number> | null,
): { multiplier: number; isOverride: boolean } {
  if (productMultipliers && typeof productMultipliers === 'object') {
    const lowerKey = pt.key.trim().toLowerCase()
    for (const [k, rawVal] of Object.entries(productMultipliers)) {
      if (k.trim().toLowerCase() === lowerKey) {
        const num = Number(rawVal)
        if (Number.isFinite(num) && num > 0) {
          return { multiplier: num, isOverride: true }
        }
      }
    }
  }
  return { multiplier: pt.multiplier, isOverride: false }
}

function getChannelSlaLabel(pt: PriceTypeDTO, channel: PriceTypeChannel): string | null {
  if (channel === 'website' || channel === 'mini_app') {
    return pt.slaLabelWebsite ?? pt.slaLabelCrm ?? null
  }
  return pt.slaLabelCrm ?? pt.slaLabelWebsite ?? null
}

function formatPriceTypeMeta(
  pt: PriceTypeDTO,
  ctx: ResolvedToolContext,
  productMultipliers?: Record<string, number> | null,
) {
  const { multiplier, isOverride } = getEffectiveMultiplier(pt, productMultipliers)
  const slaLabel = getChannelSlaLabel(pt, ctx.channel)
  return {
    key: pt.key,
    name: pt.name,
    multiplier,
    ...(isOverride ? { globalMultiplier: pt.multiplier, isProductMultiplierOverride: true } : {}),
    productionDays: pt.productionDays,
    ...(slaLabel ? { slaLabel } : {}),
    slaLabelCrm: pt.slaLabelCrm ?? null,
    slaLabelWebsite: pt.slaLabelWebsite ?? null,
    isUrgent: pt.isUrgent,
    applyTarget: pt.applyTarget,
    legalDiscountPolicy: pt.legalDiscountPolicy,
    showInCrm: pt.showInCrm,
    showOnWebsite: pt.showOnWebsite,
    showInMiniapp: pt.showInMiniapp,
    legalOnly: pt.legalOnly,
    description: pt.description,
  }
}

export function selectClientQuotes<T extends {
  priceTypeKey: string
  finalPrice?: unknown
  isUrgent?: boolean
  showOnWebsite?: boolean
  legalOnly?: boolean
}>(quotes: T[]): Array<T & { role: 'base_fast' | 'promo_online' }> {
  const websiteSafe = quotes.filter(
    (q) =>
      typeof q.finalPrice === 'number' &&
      Number.isFinite(q.finalPrice) &&
      q.showOnWebsite !== false &&
      q.legalOnly !== true,
  )
  if (websiteSafe.length === 0) return []
  if (websiteSafe.length === 1) {
    const only = websiteSafe[0]
    const role = only.priceTypeKey.toLowerCase() === 'standard' || only.isUrgent
      ? 'base_fast'
      : 'promo_online'
    return [{ ...only, role }]
  }

  // Как на сайте printcore.by:
  // 1) Базовая/срочная цена: standard (0% скидки, на сайте «1–3 ч»), иначе urgent, иначе максимальная цена
  const fastQuote =
    websiteSafe.find((q) => q.priceTypeKey.toLowerCase() === 'standard') ??
    websiteSafe.find((q) => q.isUrgent === true) ??
    websiteSafe.reduce((a, b) => (Number(a.finalPrice) >= Number(b.finalPrice) ? a : b))

  // 2) Самая выгодная промо-цена среди оставшихся публичных тарифов
  const promoCandidates = websiteSafe.filter(
    (q) => q.priceTypeKey.toLowerCase() !== fastQuote.priceTypeKey.toLowerCase(),
  )
  if (promoCandidates.length === 0) {
    return [{ ...fastQuote, role: 'base_fast' }]
  }
  const cheapestQuote = promoCandidates.reduce((a, b) =>
    Number(a.finalPrice) <= Number(b.finalPrice) ? a : b,
  )
  return [
    { ...fastQuote, role: 'base_fast' },
    { ...cheapestQuote, role: 'promo_online' },
  ]
}

async function execGetProductSchema(args: Record<string, unknown>, ctx: ResolvedToolContext) {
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

  const priceTypes = await PriceTypeService.list(true)
  const productAllowedRaw = extractProductAllowedPriceTypes(templateRow?.constraints, simplified)
  const productAllowedPriceTypes = resolveAllowedPriceTypeKeys({
    catalog: priceTypes,
    productAllowed: productAllowedRaw,
    channel: ctx.channel,
    customerType: ctx.customerType,
    includeLegalOnly: ctx.includeLegalOnly,
  })
  const productMultipliers =
    simplified?.price_type_multipliers && typeof simplified.price_type_multipliers === 'object'
      ? (simplified.price_type_multipliers as Record<string, number>)
      : null

  let simplifiedSummary: Record<string, unknown> | null = null
  if (simplified) {
    const types = Array.isArray(simplified.types)
      ? simplified.types.map((t: any) => {
          const subtypeRaw = simplified.typeConfigs?.[String(t.id)]?.allowed_price_types
          const subtypeAllowed = Array.isArray(subtypeRaw)
            ? resolveAllowedPriceTypeKeys({
                catalog: priceTypes,
                productAllowed: productAllowedRaw,
                subtypeAllowed: subtypeRaw,
                channel: ctx.channel,
                customerType: ctx.customerType,
                includeLegalOnly: ctx.includeLegalOnly,
              })
            : undefined
          return {
            type_id: t.id,
            name: t.name,
            allowed_price_types: subtypeAllowed,
            plotter_enabled: simplified.typeConfigs?.[String(t.id)]?.plotter?.enabled === true,
            sizes: Array.isArray(simplified.typeConfigs?.[String(t.id)]?.sizes)
              ? simplified.typeConfigs[String(t.id)].sizes.map(summarizeSize)
              : [],
          }
        })
      : undefined

    simplifiedSummary = {
      types,
      sizes: Array.isArray(simplified.sizes) ? simplified.sizes.map(summarizeSize) : undefined,
      multi_page: simplified.pages ? { min: simplified.pages.min, max: simplified.pages.max, step: simplified.pages.step } : undefined,
      ...(productMultipliers && Object.keys(productMultipliers).length > 0
        ? { price_type_multipliers: productMultipliers }
        : {}),
    }
  }

  const parameters = await db.all<any[]>(
    `SELECT name, label, type, options, is_required, min_value, max_value
     FROM product_parameters WHERE product_id = ? ORDER BY sort_order ASC`,
    [productId],
  )

  const allowedLowerSet = new Set(productAllowedPriceTypes.map((k) => k.toLowerCase()))
  const filteredActivePriceTypes = priceTypes.filter((pt) =>
    allowedLowerSet.has(pt.key.toLowerCase()),
  )

  return {
    product: {
      id: product.id,
      name: product.name,
      category: product.category_name,
      calculator_type: product.calculator_type,
      description: product.description,
    },
    channel: ctx.channel,
    allowed_price_types: productAllowedPriceTypes,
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
    activePriceTypes: filteredActivePriceTypes.map((pt) =>
      formatPriceTypeMeta(pt, ctx, productMultipliers),
    ),
  }
}

async function execListPriceTypes(ctx: ResolvedToolContext) {
  const list = await PriceTypeService.list(true)
  const visible = list.filter((pt) =>
    isPriceTypeVisibleForContext(pt, {
      channel: ctx.channel,
      customerType: ctx.customerType,
      includeLegalOnly: ctx.includeLegalOnly,
    }),
  )
  return {
    channel: ctx.channel,
    priceTypes: visible.map((pt) => formatPriceTypeMeta(pt, ctx)),
  }
}

async function execCalculatePriceMatrix(args: Record<string, unknown>, ctx: ResolvedToolContext) {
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
  const catalogByLower = new Map(activePriceTypes.map((pt) => [pt.key.toLowerCase(), pt]))

  // Читаем allowed_price_types и price_type_multipliers продукта/подтипа через единый PriceTypeResolver
  let productAllowedRaw: string[] = []
  let subtypeAllowedRaw: string[] | null = null
  let productMultipliers: Record<string, number> | null = null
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
      const simplified = normCfg?.simplified ?? null
      if (simplified?.price_type_multipliers && typeof simplified.price_type_multipliers === 'object') {
        productMultipliers = simplified.price_type_multipliers as Record<string, number>
      }
      productAllowedRaw = extractProductAllowedPriceTypes(tpl.constraints, simplified)

      let effectiveTypeId = (baseConfig as any).type_id ?? (baseConfig as any).typeId
      // Если модель не передала type_id, но у продукта всего 1 подтип — берём его автоматически
      if (effectiveTypeId == null && Array.isArray(simplified?.types) && simplified.types.length === 1) {
        effectiveTypeId = simplified.types[0]?.id
      }
      if (effectiveTypeId != null && simplified?.typeConfigs) {
        const rawSub = simplified.typeConfigs[String(effectiveTypeId)]?.allowed_price_types
        if (Array.isArray(rawSub)) {
          subtypeAllowedRaw = rawSub
        }
      }
    }
  } catch (err) {
    logger.warn('Failed to resolve allowed_price_types for calculate_price_matrix', {
      productId,
      error: (err as Error).message,
    })
  }

  const resolvedAllowedKeys = resolveAllowedPriceTypeKeys({
    catalog: activePriceTypes,
    productAllowed: productAllowedRaw,
    subtypeAllowed: subtypeAllowedRaw,
    channel: ctx.channel,
    customerType: ctx.customerType,
    includeLegalOnly: ctx.includeLegalOnly,
  })
  const resolvedAllowedLower = new Set(resolvedAllowedKeys.map((k) => k.toLowerCase()))

  const hasExplicitProductPool = productAllowedRaw.length > 0 || (subtypeAllowedRaw != null && subtypeAllowedRaw.length > 0)
  let effectiveKeys: string[]
  if (hasExplicitProductPool) {
    // Когда у продукта/подтипа задан allowed_price_types — ВСЕГДА считаем ровно его (в рамках канала),
    // чтобы модель не могла случайно потерять 'special'/'promo' или запросить скрытый/legal_only тариф.
    effectiveKeys = resolvedAllowedKeys
  } else if (Array.isArray(args.priceTypes) && args.priceTypes.length > 0) {
    const requestedFiltered = args.priceTypes
      .map((k) => String(k).trim().toLowerCase())
      .filter((k) => k && resolvedAllowedLower.has(k))
      .map((k) => catalogByLower.get(k)?.key ?? k)
    effectiveKeys = requestedFiltered.length > 0 ? [...new Set(requestedFiltered)] : resolvedAllowedKeys
  } else {
    effectiveKeys = resolvedAllowedKeys
  }

  const selectedTypes: PriceTypeDTO[] = effectiveKeys
    .map((key) => catalogByLower.get(key.toLowerCase()))
    .filter((pt): pt is PriceTypeDTO => Boolean(pt))

  if (selectedTypes.length === 0) {
    return {
      productId,
      quantity,
      channel: ctx.channel,
      allowed_price_types: resolvedAllowedKeys,
      configurationUsed: baseConfig,
      tariffGuide: {
        rule:
          ctx.mode === 'client'
            ? 'Для этого продукта нет публично доступных тарифов на сайте. Не выдумывай цену — уточни детали и передай расчёт менеджеру.'
            : 'Для выбранного контекста не найдено активных тарифов в справочнике price_types.',
      },
      quotes: [],
    }
  }

  const quotes: Array<Record<string, unknown>> = []
  for (const pt of selectedTypes.slice(0, 12)) {
    const { multiplier, isOverride } = getEffectiveMultiplier(pt, productMultipliers)
    const slaLabel = getChannelSlaLabel(pt, ctx.channel)
    const metaFields = {
      priceTypeKey: pt.key,
      priceTypeName: pt.name,
      multiplier,
      ...(isOverride ? { globalMultiplier: pt.multiplier, isProductMultiplierOverride: true } : {}),
      productionDays: pt.productionDays,
      ...(slaLabel ? { slaLabel } : {}),
      slaLabelCrm: pt.slaLabelCrm ?? null,
      slaLabelWebsite: pt.slaLabelWebsite ?? null,
      isUrgent: pt.isUrgent,
      applyTarget: pt.applyTarget,
      legalDiscountPolicy: pt.legalDiscountPolicy,
      showInCrm: pt.showInCrm,
      showOnWebsite: pt.showOnWebsite,
      legalOnly: pt.legalOnly,
    }
    try {
      const cfg = {
        ...baseConfig,
        quantity,
        priceType: pt.key,
        price_type: pt.key,
      }
      const res = await UnifiedPricingService.calculatePrice(productId, cfg, quantity)
      quotes.push({
        ...metaFields,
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
        ...metaFields,
        error: err instanceof Error ? err.message : 'Ошибка расчёта',
      })
    }
  }

  const finalQuotes =
    ctx.mode === 'client'
      ? selectClientQuotes(
          quotes as Array<{
            priceTypeKey: string
            finalPrice?: unknown
            isUrgent?: boolean
            showOnWebsite?: boolean
            legalOnly?: boolean
          }>,
        )
      : quotes

  return {
    productId,
    quantity,
    channel: ctx.channel,
    allowed_price_types: resolvedAllowedKeys,
    configurationUsed: baseConfig,
    tariffGuide: {
      rule:
        ctx.mode === 'client'
          ? 'Показывай клиенту ТОЛЬКО цены из массива quotes (только публичные тарифы сайта, без B2B/legalOnly: role="base_fast" — базовая/срочная цена, role="promo_online" — самая выгодная через сайт printcore.by). Срок бери из slaLabel, finalPrice переписывай точно без округлений.'
          : 'В режиме MANAGER возвращены ВСЕ разрешённые для CRM тарифы (включая legalOnly при наличии). Указывай сроки по slaLabelCrm / slaLabelWebsite, отмечай legalOnly и legalDiscountPolicy.',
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
      excerpt: string | null
      content_plain: string | null
      content_json: string | null
      category_name: string | null
    }>>(
      `SELECT a.id, a.title, a.excerpt, a.content_plain, a.content_json, c.name AS category_name
       FROM kb_articles a
       LEFT JOIN kb_categories c ON c.id = a.category_id
       WHERE a.status = 'published'
         AND (
           LOWER(a.title) LIKE LOWER(?)
           OR LOWER(COALESCE(a.excerpt, '')) LIKE LOWER(?)
           OR LOWER(COALESCE(a.content_plain, '')) LIKE LOWER(?)
           OR LOWER(COALESCE(a.content_json, '')) LIKE LOWER(?)
         )
       ORDER BY a.updated_at DESC
       LIMIT 5`,
      [like, like, like, like],
    )

    return {
      articles: rows.map((r) => {
        let excerpt = r.excerpt || ''
        let body = r.content_plain || ''
        if (!body && r.content_json) {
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

async function execGetOrderStatus(args: Record<string, unknown>, ctx: ResolvedToolContext) {
  const rawQuery = String(args.orderNumber ?? '').trim()
  if (!rawQuery) {
    return { found: false, message: 'Не передан номер заказа' }
  }
  const lookup = parseOrderLookupId(rawQuery)
  if (!lookup) {
    return { found: false, orderNumber: rawQuery, message: `Не удалось распознать номер заказа: ${rawQuery}` }
  }

  const db = await getDb()
  const placeholders = lookup.candidates.map(() => '?').join(', ')
  const order = await db.get<any>(
    `SELECT o.id, o.number, o.status, o.source, o.created_at, o.updated_at,
            os.name AS status_name
     FROM orders o
     LEFT JOIN order_statuses os ON os.id = o.status
     WHERE o.id = ? OR o.number IN (${placeholders})
     ORDER BY CASE WHEN o.number IN (${placeholders}) THEN 0 ELSE 1 END, o.id DESC
     LIMIT 1`,
    [lookup.numericId, ...lookup.candidates, ...lookup.candidates],
  )

  if (!order) {
    return { found: false, orderNumber: rawQuery, message: `Заказ ${rawQuery} не найден в CRM` }
  }

  const statusName = String(order.status_name || `Статус #${order.status}`)
  const isCancelled = /отмен/i.test(statusName)
  const isReady = !isCancelled && /готов|выдан|завершен|завершён|выполнен|доставлен/i.test(statusName)
  const readiness: 'ready' | 'in_progress' | 'cancelled' = isCancelled
    ? 'cancelled'
    : isReady
      ? 'ready'
      : 'in_progress'

  let latestReadyDateIso: string | null = null
  let latestReadyDateFormatted: string | null = null
  let itemsCount = 0

  if (ctx.mode === 'manager' || readiness === 'in_progress') {
    const items = await db.all<Array<{ id: number; type: string; params: string | null }>>(
      `SELECT id, type, params FROM items WHERE orderId = ?`,
      [order.id],
    )
    itemsCount = items.length

    const readyDates: Array<{ iso: string; ts: number }> = []
    for (const item of items) {
      const parsed = parseJsonSafe(item.params)
      const rawDate = parsed?.readyDate ?? parsed?.ready_date ?? parsed?.estimatedDelivery ?? null
      if (typeof rawDate === 'string' && rawDate.trim()) {
        const iso = rawDate.trim()
        const ts = Date.parse(iso)
        if (Number.isFinite(ts)) {
          readyDates.push({ iso, ts })
        }
      }
    }

    readyDates.sort((a, b) => b.ts - a.ts)
    const latest = readyDates[0] ?? null
    latestReadyDateIso = latest?.iso ?? null

    if (latest) {
      const d = new Date(latest.ts)
      const dd = String(d.getDate()).padStart(2, '0')
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      latestReadyDateFormatted = `${dd}.${mm}`
    }
  }

  const orderNumber = String(order.number || rawQuery)
  const replyHint =
    readiness === 'ready'
      ? 'Заказ готов. Сообщи только, что заказ готов. Не называй состав заказа, сумму, контакты, количество позиций, внутренние статусы и детали выдачи.'
      : readiness === 'cancelled'
        ? 'Заказ отменён. Сообщи об этом коротко и нейтрально без внутренних причин и деталей, предложи уточнить у оператора при необходимости.'
        : latestReadyDateFormatted
          ? `Заказ ещё не готов. Сообщи только примерную дату готовности (${latestReadyDateFormatted}) в коротком формате: "Здравствуйте!\\n\\nПримерная дата готовности это ${latestReadyDateFormatted}\\nЖдите пожалуйста уведомление о готовности на почту." Без состава заказа, сумм и других деталей.`
          : 'Заказ ещё не готов, дата готовности пока не указана. Вежливо напиши, что уточнишь срок, без лишних деталей по заказу.'

  if (ctx.mode === 'client') {
    return {
      found: true,
      orderNumber,
      readiness,
      isReady,
      latestReadyDateFormatted: readiness === 'in_progress' ? latestReadyDateFormatted : null,
      replyHint,
    }
  }

  return {
    found: true,
    orderId: Number(order.id),
    orderNumber,
    statusId: Number(order.status),
    statusName,
    readiness,
    isReady,
    latestReadyDateIso,
    latestReadyDateFormatted,
    itemsCount,
    replyHint,
  }
}

export async function executeCrmTool(
  name: string,
  rawArgs: unknown,
  ctx?: CrmToolExecutionContext,
): Promise<{ ok: boolean; result: unknown; summary: string }> {
  const args =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {}
  const resolvedCtx = resolveToolContext(ctx)

  try {
    switch (name) {
      case 'search_products': {
        const res = await execSearchProducts(args)
        return { ok: true, result: res, summary: `Найдено продуктов: ${res.totalMatched}` }
      }
      case 'get_product_schema': {
        const res = await execGetProductSchema(args, resolvedCtx)
        const ok = !('error' in res)
        return {
          ok,
          result: res,
          summary: ok ? `Схема: ${(res as any).product?.name ?? args.productId}` : String((res as any).error),
        }
      }
      case 'list_price_types': {
        const res = await execListPriceTypes(resolvedCtx)
        return { ok: true, result: res, summary: `Типов цен: ${res.priceTypes.length}` }
      }
      case 'calculate_price_matrix': {
        const res = await execCalculatePriceMatrix(args, resolvedCtx)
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
      case 'get_order_status': {
        const res = await execGetOrderStatus(args, resolvedCtx)
        const ok = (res as any).found === true
        const readinessLabel =
          (res as any).readiness === 'ready'
            ? 'готов'
            : (res as any).readiness === 'cancelled'
              ? 'отменён'
              : 'в работе'
        const statusDisplay = (res as any).statusName || readinessLabel
        return {
          ok,
          result: res,
          summary: ok
            ? `Заказ ${(res as any).orderNumber}: ${statusDisplay}${(res as any).latestReadyDateFormatted ? ` (до ${(res as any).latestReadyDateFormatted})` : ''}`
            : String((res as any).message || 'Заказ не найден'),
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
