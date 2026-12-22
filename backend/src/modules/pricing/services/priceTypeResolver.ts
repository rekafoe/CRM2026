import type {
  PriceTypeChannel,
  PriceTypeCustomerType,
  PriceTypeDTO,
} from '../dtos/priceType.dto';
import { PriceTypeRepository } from '../repositories/priceTypeRepository';

export interface PriceTypeVisibilityContext {
  channel: PriceTypeChannel;
  customerType?: PriceTypeCustomerType;
  includeLegalOnly?: boolean;
}

function cleanKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' || typeof item === 'number') {
      const k = String(item).trim().toLowerCase();
      if (k) out.push(k);
    } else if (item && typeof item === 'object') {
      const obj = item as { key?: unknown; id?: unknown; value?: unknown };
      const k = String(obj.key ?? obj.id ?? obj.value ?? '').trim().toLowerCase();
      if (k) out.push(k);
    }
  }
  return out;
}

function parseJsonObjectSafe(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, any>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Достаёт product-level список allowed_price_types из constraints (включая overrides)
 * или legacy simplified.allowed_price_types.
 */
export function extractProductAllowedPriceTypes(
  constraintsRaw: unknown,
  simplifiedRaw?: unknown
): string[] {
  const constraints = parseJsonObjectSafe(constraintsRaw);
  const fromConstraints = cleanKeys(constraints?.allowed_price_types);
  if (fromConstraints.length > 0) return [...new Set(fromConstraints)];

  const fromOverrides = cleanKeys(constraints?.overrides?.allowed_price_types);
  if (fromOverrides.length > 0) return [...new Set(fromOverrides)];

  const simplified = parseJsonObjectSafe(simplifiedRaw);
  const fromSimplified = cleanKeys(simplified?.allowed_price_types);
  if (fromSimplified.length > 0) return [...new Set(fromSimplified)];

  return [];
}

/**
 * Единая проверка видимости типа цены для канала и типа клиента.
 * Гарантирует, что legal_only типы никогда не попадают на публичный сайт и в Mini App.
 */
export function isPriceTypeVisibleForContext(
  pt: Pick<PriceTypeDTO, 'isActive' | 'showInCrm' | 'showOnWebsite' | 'showInMiniapp' | 'legalOnly'>,
  ctx: PriceTypeVisibilityContext
): boolean {
  if (!pt.isActive) return false;

  if (ctx.channel === 'website') {
    if (!pt.showOnWebsite) return false;
    if (pt.legalOnly && !(ctx.includeLegalOnly && ctx.customerType === 'legal')) return false;
    return true;
  }

  if (ctx.channel === 'mini_app') {
    if (!pt.showInMiniapp) return false;
    if (pt.legalOnly && !(ctx.includeLegalOnly && ctx.customerType === 'legal')) return false;
    return true;
  }

  // channel === 'crm'
  if (!pt.showInCrm) return false;
  if (pt.legalOnly && ctx.customerType !== 'legal' && !ctx.includeLegalOnly) return false;
  return true;
}

/**
 * Возвращает разрешённые ключи price_types для продукта/подтипа в заданном контексте.
 * - Берёт видимые ключи каталога (в порядке sortOrder).
 * - Сравнение ключей регистронезависимое, возвращаются канонические ключи из каталога.
 * - Если productAllowed не пуст — пересекает с видимыми ключами, сохраняя порядок productAllowed.
 * - Если subtypeAllowed не пуст — пересекает результат с subtypeAllowed.
 * - Если оба пусты — возвращает все видимые ключи каталога для данного канала.
 */
export function resolveAllowedPriceTypeKeys(params: {
  catalog: PriceTypeDTO[];
  productAllowed?: string[] | null;
  subtypeAllowed?: string[] | null;
  channel: PriceTypeChannel;
  customerType?: PriceTypeCustomerType;
  includeLegalOnly?: boolean;
}): string[] {
  const ctx: PriceTypeVisibilityContext = {
    channel: params.channel,
    customerType: params.customerType,
    includeLegalOnly: params.includeLegalOnly,
  };
  const visibleCatalog = params.catalog.filter((pt) => isPriceTypeVisibleForContext(pt, ctx));
  const canonicalByLower = new Map<string, string>();
  const visibleCatalogKeys: string[] = [];
  for (const pt of visibleCatalog) {
    const lower = pt.key.trim().toLowerCase();
    if (!canonicalByLower.has(lower)) {
      canonicalByLower.set(lower, pt.key);
      visibleCatalogKeys.push(pt.key);
    }
  }

  const productKeys = cleanKeys(params.productAllowed);
  const subtypeKeys = cleanKeys(params.subtypeAllowed);

  let result: string[];
  if (productKeys.length > 0) {
    result = [];
    for (const k of productKeys) {
      const canonical = canonicalByLower.get(k);
      if (canonical) result.push(canonical);
    }
  } else {
    result = visibleCatalogKeys;
  }

  if (subtypeKeys.length > 0) {
    const subSet = new Set(subtypeKeys);
    result = result.filter((k) => subSet.has(k.trim().toLowerCase()));
  }

  return [...new Set(result)];
}

/**
 * Фильтрует allowed_price_types внутри typeConfigs simplified-схемы под конкретный канал.
 * Не мутирует входной объект.
 */
export function filterSimplifiedPriceTypesForChannel<T>(
  simplified: T,
  productAllowed: string[] | null | undefined,
  catalog: PriceTypeDTO[],
  ctx: PriceTypeVisibilityContext
): T {
  if (!simplified || typeof simplified !== 'object') return simplified;
  const sim = simplified as Record<string, any>;
  if (!sim.typeConfigs || typeof sim.typeConfigs !== 'object') return simplified;

  const nextTypeConfigs: Record<string, any> = {};
  for (const [typeId, cfg] of Object.entries(sim.typeConfigs)) {
    if (!cfg || typeof cfg !== 'object') {
      nextTypeConfigs[typeId] = cfg;
      continue;
    }
    const rawSub = (cfg as { allowed_price_types?: unknown }).allowed_price_types;
    if (!Array.isArray(rawSub)) {
      nextTypeConfigs[typeId] = cfg;
      continue;
    }
    const subKeys = cleanKeys(rawSub);
    const filtered = resolveAllowedPriceTypeKeys({
      catalog,
      productAllowed,
      subtypeAllowed: subKeys,
      channel: ctx.channel,
      customerType: ctx.customerType,
      includeLegalOnly: ctx.includeLegalOnly,
    });
    nextTypeConfigs[typeId] = {
      ...(cfg as Record<string, unknown>),
      allowed_price_types: filtered,
    };
  }

  return {
    ...sim,
    typeConfigs: nextTypeConfigs,
  } as T;
}

export class PriceTypeResolver {
  static async resolveForContext(params: {
    productAllowed?: string[] | null;
    subtypeAllowed?: string[] | null;
    channel: PriceTypeChannel;
    customerType?: PriceTypeCustomerType;
    includeLegalOnly?: boolean;
  }): Promise<string[]> {
    const catalog = await PriceTypeRepository.list(true);
    return resolveAllowedPriceTypeKeys({
      catalog,
      ...params,
    });
  }
}
