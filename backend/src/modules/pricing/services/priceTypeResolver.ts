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
      const k = String(item).trim();
      if (k) out.push(k);
    } else if (item && typeof item === 'object') {
      const obj = item as { key?: unknown; id?: unknown; value?: unknown };
      const k = String(obj.key ?? obj.id ?? obj.value ?? '').trim();
      if (k) out.push(k);
    }
  }
  return out;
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
  const visibleCatalogKeys = params.catalog
    .filter((pt) => isPriceTypeVisibleForContext(pt, ctx))
    .map((pt) => pt.key);
  const visibleSet = new Set(visibleCatalogKeys);

  const productKeys = cleanKeys(params.productAllowed);
  const subtypeKeys = cleanKeys(params.subtypeAllowed);

  let result: string[];
  if (productKeys.length > 0) {
    result = productKeys.filter((k) => visibleSet.has(k));
  } else {
    result = visibleCatalogKeys;
  }

  if (subtypeKeys.length > 0) {
    const subSet = new Set(subtypeKeys);
    result = result.filter((k) => subSet.has(k));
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
