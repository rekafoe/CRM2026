/** Общие хелперы для заказов с сайта / Mini App (items + params). */

const INTERNAL_PARAM_KEYS = new Set([
  'layoutHumanLabel',
  'crmNoLayoutDeclared',
  '_crmPendingNoLayoutPayload',
  '_crmCalculationSnapshot',
  'crmCalculateConfiguration',
  // Служебные ценовые/авторские поля: клиент не может блокировать пересчёт или подменять гонорар.
  'priceLockedByCalculator',
  'storedTotalCost',
  'designUsageFee',
  'usage_fee',
  'pricingMeta',
  // editorDraftToken — контракт checkout редактора; нужен до prepareWebsiteItemsWithEditorDrafts
  'designEditorMode',
]);

const HIDDEN_SUMMARY_LABELS = new Set([
  'productionrendersource',
  'poligrafyslug',
  'poligrafytypeidparam',
  'typeid',
  'pricetype',
  'ordermode',
  'productid',
  'layouthumanlabel',
]);

function isNoLayoutDeclared(params: Record<string, unknown>): boolean {
  if (params.no_layout === true || params.layout_missing === true) return true;
  if (params.crmNoLayoutDeclared === true) return true;
  const specs = params.specifications;
  if (specs && typeof specs === 'object' && !Array.isArray(specs)) {
    if ((specs as Record<string, unknown>).artwork_provided === false) return true;
  }
  return false;
}

function humanizeParamValue(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const fin = value as { enabled?: boolean; type?: string; density?: string };
    if (fin.enabled === false) return 'нет';
    const parts = [fin.type, fin.density].filter((part) => typeof part === 'string' && part.trim()).map(String);
    return parts.length > 0 ? parts.join(', ') : null;
  }
  const display = Array.isArray(value) ? value.map(String).join(', ') : String(value).trim();
  if (!display || display === '[object Object]') return null;
  return display;
}

function sanitizeParameterSummary(
  summary: unknown,
  params: Record<string, unknown>
): Array<{ label: string; value: string }> {
  if (!Array.isArray(summary)) return [];

  const cleaned = summary
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const label = String((row as { label?: unknown }).label ?? '').trim();
      const value = humanizeParamValue((row as { value?: unknown }).value);
      if (!label || value == null) return null;
      if (label === 'layoutHumanLabel') return null;
      if (label === 'Дополнительная отделка' && value === '[object Object]') return null;
      const labelNorm = label.toLowerCase();
      if (HIDDEN_SUMMARY_LABELS.has(labelNorm)) return null;
      // Служебные ключи латиницей (camelCase) не показываем оператору
      if (/^[a-z][a-zA-Z0-9_]*$/.test(label)) return null;
      return { label, value };
    })
    .filter((row): row is { label: string; value: string } => row != null);

  const hasLayout = cleaned.some((row) => row.label.toLowerCase() === 'макет');
  if (!hasLayout && isNoLayoutDeclared(params)) {
    const layoutLabel =
      typeof params.layoutHumanLabel === 'string' && params.layoutHumanLabel.trim()
        ? params.layoutHumanLabel.trim()
        : 'Не приложён (заказ без файла)';
    cleaned.push({ label: 'Макет', value: layoutLabel });
  }

  return cleaned;
}

function sanitizeWebsiteDescription(
  description: unknown,
  parameterSummary: Array<{ label: string; value: string }>
): string {
  let text = typeof description === 'string' ? description.trim() : '';
  if (!text) return text;

  text = text
    .replace(/;?\s*layoutHumanLabel:\s*[^;]+/gi, '')
    .replace(/;?\s*Дополнительная отделка:\s*\[object Object\]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/;\s*;/g, ';')
    .replace(/\s*;\s*$/g, '')
    .trim();

  if (!text && parameterSummary.length > 0) {
    return parameterSummary.map((p) => `${p.label}: ${p.value}`).join('; ');
  }
  return text;
}

function stripClientReservationIds(components: unknown): unknown {
  if (!Array.isArray(components)) return components;
  return components.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const { reservationId: _drop, ...rest } = row as Record<string, unknown>;
    return rest;
  });
}

const CALC_CONFIG_SKIP_SPEC_KEYS = new Set([
  'print_without_material',
  'orderPricingContext',
  'quantity',
  'product_id',
  'productId',
  'pricingType',
]);

function mergePricingConfigIntoSpecifications(next: Record<string, unknown>): void {
  const rawCfg = next.crmCalculateConfiguration;
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) return;
  const cfg = rawCfg as Record<string, unknown>;
  const existingSpecs =
    next.specifications && typeof next.specifications === 'object' && !Array.isArray(next.specifications)
      ? { ...(next.specifications as Record<string, unknown>) }
      : {};

  for (const [key, value] of Object.entries(cfg)) {
    if (value === undefined || CALC_CONFIG_SKIP_SPEC_KEYS.has(key)) continue;
    if (key === 'finishing') {
      if (!Array.isArray(existingSpecs.finishing) && Array.isArray(value)) {
        existingSpecs.finishing = value;
      }
      continue;
    }
    if (
      (key === 'paperType' || key === 'paperDensity') &&
      (existingSpecs[key] != null || existingSpecs.material_id != null)
    ) {
      continue;
    }
    if (existingSpecs[key] === undefined) {
      existingSpecs[key] = value;
    }
  }

  next.specifications = existingSpecs;
}

export function sanitizeWebsiteItemParams(params: Record<string, unknown>): Record<string, unknown> {
  const next = { ...params };

  // Переносим безопасные поля расчёта (print_technology, finishing, size_id и др.)
  // в specifications до удаления crmCalculateConfiguration, чтобы OrderPricingService.recalculateOrderPrices
  // пересчитывал позицию по той же конфигурации, что и калькулятор сайта.
  mergePricingConfigIntoSpecifications(next);

  for (const key of Object.keys(next)) {
    if (INTERNAL_PARAM_KEYS.has(key)) {
      delete next[key];
    }
  }

  // Клиентский reservationId не доверяем: deleteItem/qty↓ отменяют по id из params.
  if (Array.isArray(next.components)) {
    next.components = stripClientReservationIds(next.components);
  }

  // print_without_material — только CRM; с сайта иначе reprice/warehouse без носителя ($0).
  delete next.print_without_material;
  if (next.specifications && typeof next.specifications === 'object' && !Array.isArray(next.specifications)) {
    const specs = { ...(next.specifications as Record<string, unknown>) };
    delete specs.print_without_material;
    next.specifications = specs;
  }
  if (next.configuration && typeof next.configuration === 'object' && !Array.isArray(next.configuration)) {
    const nested = { ...(next.configuration as Record<string, unknown>) };
    delete nested.print_without_material;
    next.configuration = nested;
  }

  const parameterSummary = sanitizeParameterSummary(next.parameterSummary, next);
  if (parameterSummary.length > 0) {
    next.parameterSummary = parameterSummary;
  } else {
    delete next.parameterSummary;
  }

  if (typeof next.description === 'string') {
    next.description = sanitizeWebsiteDescription(next.description, parameterSummary);
  }

  if (isNoLayoutDeclared(next)) {
    next.no_layout = true;
  }

  return next;
}

export function normalizeItemParams(params: unknown): Record<string, unknown> {
  if (params == null) return {};
  if (typeof params === 'object' && !Array.isArray(params)) {
    return sanitizeWebsiteItemParams({ ...(params as Record<string, unknown>) });
  }
  if (typeof params === 'string') {
    const s = params.trim();
    if (!s) return {};
    try {
      const parsed = JSON.parse(s) as unknown;
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? sanitizeWebsiteItemParams({ ...(parsed as Record<string, unknown>) })
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function normalizeWebsiteItems(
  items: any[]
): Array<{
  type: string;
  params: Record<string, unknown>;
  price: number;
  quantity: number;
  totalCost?: number;
  components?: Array<{ materialId: number; qtyPerItem: number }>;
  priceType?: string;
  price_type?: string;
}> {
  // components с сайта/Mini App намеренно отбрасываем: складское списание
  // должно идти только через серверный BOM / pricing (см. AutoMaterialDeductionService).
  return items.map((it: any) => ({
    type: String(it?.type ?? ''),
    params: normalizeItemParams(it?.params),
    price: Number(it?.price) || 0,
    quantity: Math.max(1, parseInt(String(it?.quantity), 10) || 1),
    ...(it?.totalCost != null && Number.isFinite(Number(it.totalCost))
      ? { totalCost: Math.round(Number(it.totalCost) * 100) / 100 }
      : {}),
    ...(it?.priceType != null && { priceType: it.priceType }),
    ...(it?.price_type != null && { price_type: it.price_type }),
  }));
}
