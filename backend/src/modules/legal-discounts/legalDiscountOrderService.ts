import { Database } from 'sqlite';
import { getDb } from '../../config/database';
import { computeItemLineTotal } from '../../utils/orderAmounts';
import { logger } from '../../utils/logger';
import {
  materialDirectCost,
  materialUsesFromParams,
  printDirectCost,
  printUsageFromParams,
  type MaterialUse,
  type PrintCostRates,
} from '../../services/earningsDirectCost';
import { getDesignTemplatesByIds } from '../../services/designTemplateService';
import { PriceTypeService } from '../pricing/services/priceTypeService';
import {
  calculateOrderLegalDiscounts,
  findMatchingTier,
  findNextTier,
  isScaleEffective,
  round4,
} from './legalDiscountEngine';
import {
  dbTableColumns,
  dbTableExists,
  isLegalDiscountsReady,
  LegalDiscountRepository,
} from './legalDiscountRepository';
import {
  CustomerLegalDiscountSummary,
  EngineOrderItemInput,
  EnginePriceTypeInfo,
  OrderDiscountBreakdown,
  RecalculateOrderDiscountResult,
  TurnoverSnapshot,
} from './types';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseParams(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function numberOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function loadPrintRates(db: Database): Promise<PrintCostRates[]> {
  try {
    const cols = await dbTableColumns(db, 'print_prices');
    if (!cols.has('cost_per_impression')) return [];
    const found = await db.all<Array<Record<string, unknown>>>(
      `SELECT technology_code, counter_unit, m2_pricing_kind, sheet_width_mm, sheet_height_mm,
              cost_per_impression, cost_bw_per_meter, cost_color_per_meter,
              cost_color_per_m2, cost_white_per_m2, cost_varnish_per_m2
         FROM print_prices
        WHERE COALESCE(is_active, 1) = 1`,
    );
    return (found || []).map((row) => ({
      technologyCode: String(row.technology_code ?? ''),
      counterUnit: String(row.counter_unit ?? ''),
      m2PricingKind: row.m2_pricing_kind != null ? String(row.m2_pricing_kind) : null,
      sheetWidthMm: Number(row.sheet_width_mm) || null,
      sheetHeightMm: Number(row.sheet_height_mm) || null,
      costPerImpression: numberOrNull(row.cost_per_impression),
      costBwPerMeter: numberOrNull(row.cost_bw_per_meter),
      costColorPerMeter: numberOrNull(row.cost_color_per_meter),
      costColorPerM2: numberOrNull(row.cost_color_per_m2),
      costWhitePerM2: numberOrNull(row.cost_white_per_m2),
      costVarnishPerM2: numberOrNull(row.cost_varnish_per_m2),
    }));
  } catch {
    return [];
  }
}

export async function loadItemDirectCosts(
  db: Database,
  items: Array<{
    id: number;
    quantity: number;
    sheets?: number | null;
    sides?: number | null;
    params: Record<string, unknown>;
  }>,
): Promise<Map<number, number | null>> {
  const result = new Map<number, number | null>();
  if (items.length === 0) return result;

  const allUses: MaterialUse[] = [];
  const designTemplateIds = new Set<number>();
  for (const item of items) {
    const qty = Number(item.quantity) || 0;
    allUses.push(...materialUsesFromParams(item.params, qty));
    const dtId = Number(item.params.designTemplateId);
    if (Number.isFinite(dtId) && dtId > 0) designTemplateIds.add(dtId);
  }

  const purchasePrices = new Map<number, number | null>();
  const materialIds = [...new Set(allUses.map((u) => u.materialId))];
  if (materialIds.length > 0 && (await dbTableExists(db, 'materials'))) {
    const matCols = await dbTableColumns(db, 'materials');
    if (matCols.has('purchase_price')) {
      const rows = await db.all<Array<{ id: number; purchase_price?: number | null }>>(
        `SELECT id, purchase_price FROM materials WHERE id IN (${materialIds.map(() => '?').join(',')})`,
        materialIds,
      );
      for (const row of rows || []) {
        purchasePrices.set(Number(row.id), numberOrNull(row.purchase_price));
      }
    }
  }

  let templates = new Map<number, { usage_fee?: number | null }>();
  if (designTemplateIds.size > 0) {
    try {
      templates = await getDesignTemplatesByIds([...designTemplateIds]);
    } catch {
      templates = new Map();
    }
  }

  const printRates = await loadPrintRates(db);

  for (const item of items) {
    const qty = Number(item.quantity) || 0;
    const uses = materialUsesFromParams(item.params, qty);
    const matCost = materialDirectCost(uses, purchasePrices);
    const printCost = printDirectCost(
      printUsageFromParams(item.params, qty, Number(item.sheets) || 0, Number(item.sides) || 1),
      printRates,
    );

    let fee = 0;
    const designTemplateId = Number(item.params.designTemplateId);
    if (Number.isFinite(designTemplateId) && designTemplateId > 0) {
      const feeFromParams = Number(item.params.designUsageFee ?? item.params.usage_fee);
      if (Number.isFinite(feeFromParams) && feeFromParams >= 0) {
        fee = feeFromParams;
      } else {
        const usageFee = Number(templates.get(designTemplateId)?.usage_fee) || 0;
        if (usageFee > 0 && qty > 0) fee = usageFee;
      }
    }

    const total = round4(matCost + printCost + fee);
    result.set(item.id, total > 0 ? total : null);
  }
  return result;
}

async function loadPriceTypesMap(): Promise<Map<string, EnginePriceTypeInfo>> {
  const map = new Map<string, EnginePriceTypeInfo>();
  try {
    const list = await PriceTypeService.list(false);
    for (const pt of list) {
      map.set(pt.key.trim().toLowerCase(), {
        key: pt.key.trim().toLowerCase(),
        multiplier: pt.multiplier,
        applyTarget: pt.applyTarget,
        legalDiscountPolicy: pt.legalDiscountPolicy,
        isUrgent: pt.isUrgent,
      });
    }
  } catch {
    // Fallback handled inside calculateOrderLegalDiscounts
  }
  return map;
}

interface RawOrderItemRow {
  id: number;
  type: string;
  params: string;
  price: number;
  quantity: number;
  sheets?: number | null;
  sides?: number | null;
}

async function restoreOrderItemsBasePrices(db: Database, orderId: number): Promise<void> {
  const rows = await db.all<RawOrderItemRow[]>(
    'SELECT id, type, params, price, quantity FROM items WHERE orderId = ?',
    orderId,
  );
  for (const row of rows || []) {
    const params = parseParams(row.params);
    const hasLegalMeta =
      params.legalDiscount !== undefined ||
      params.baseTotalCost !== undefined ||
      params.baseUnitPrice !== undefined;
    if (!hasLegalMeta) continue;

    const meta = parseParams(params.legalDiscount);
    const baseTotal = numberOrNull(params.baseTotalCost);
    const baseUnit = numberOrNull(params.baseUnitPrice);
    const hadStored = meta.hadStoredTotalCost === true;

    delete params.legalDiscount;
    delete params.baseTotalCost;
    delete params.baseUnitPrice;
    if (baseTotal !== null) {
      if (meta.hadStoredTotalCost === false) {
        delete params.storedTotalCost;
      } else if (hadStored || params.storedTotalCost !== undefined) {
        params.storedTotalCost = baseTotal;
      }
    }

    const restoredPrice =
      baseUnit !== null
        ? baseUnit
        : baseTotal !== null
          ? round4(baseTotal / Math.max(1, Number(row.quantity) || 1))
          : Number(row.price);

    await db.run(
      'UPDATE items SET price = ?, params = ? WHERE id = ? AND orderId = ?',
      restoredPrice,
      JSON.stringify(params),
      row.id,
      orderId,
    );
  }
}

async function buildOrderCalculationContext(
  db: Database,
  orderId: number,
  referenceDate: Date,
): Promise<
  | { skipReason: string }
  | {
      order: Record<string, unknown>;
      customer: { id: number; type: string; legal_group_id: number | null };
      rawItems: RawOrderItemRow[];
      parsedItems: Array<RawOrderItemRow & { parsedParams: Record<string, unknown> }>;
      breakdown: OrderDiscountBreakdown;
    }
> {
  const orderCols = await dbTableColumns(db, 'orders');
  const selectFields = [
    'id',
    'customer_id',
    'status',
    orderCols.has('discount_percent') ? 'COALESCE(discount_percent, 0) AS discount_percent' : '0 AS discount_percent',
    orderCols.has('is_cancelled') ? 'COALESCE(is_cancelled, 0) AS is_cancelled' : '0 AS is_cancelled',
    orderCols.has('is_internal') ? 'COALESCE(is_internal, 0) AS is_internal' : '0 AS is_internal',
    orderCols.has('payment_channel') ? 'payment_channel' : 'NULL AS payment_channel',
    orderCols.has('bonus_spent') ? 'COALESCE(bonus_spent, 0) AS bonus_spent' : '0 AS bonus_spent',
    orderCols.has('discount_source') ? "COALESCE(discount_source, 'none') AS discount_source" : "'none' AS discount_source",
    orderCols.has('discount_locked') ? 'COALESCE(discount_locked, 0) AS discount_locked' : '0 AS discount_locked',
    orderCols.has('prepaymentAmount') ? 'COALESCE(prepaymentAmount, 0) AS prepaymentAmount' : '0 AS prepaymentAmount',
    orderCols.has('prepaymentStatus') ? 'prepaymentStatus' : 'NULL AS prepaymentStatus',
  ];
  const order = await db.get<Record<string, unknown>>(
    `SELECT ${selectFields.join(', ')} FROM orders WHERE id = ?`,
    orderId,
  );
  if (!order) return { skipReason: 'order_not_found' };

  const customerId = numberOrNull(order.customer_id);
  if (!customerId) return { skipReason: 'not_legal_customer' };

  const customerCols = await dbTableColumns(db, 'customers');
  const customer = await db.get<{ id: number; type: string; legal_group_id?: number | null }>(
    `SELECT id, type, ${customerCols.has('legal_group_id') ? 'legal_group_id' : 'NULL AS legal_group_id'}
     FROM customers WHERE id = ?`,
    customerId,
  );
  if (!customer || String(customer.type || '').toLowerCase() !== 'legal') {
    return { skipReason: 'not_legal_customer' };
  }

  const legalGroupId = numberOrNull(customer.legal_group_id);
  const [globalSettings, profile, priceTypesByKey] = await Promise.all([
    LegalDiscountRepository.getGlobalSettings(db),
    LegalDiscountRepository.findActiveProfileForCustomer(db, customerId, legalGroupId, referenceDate),
    loadPriceTypesMap(),
  ]);

  const orderAmountScale = profile?.orderAmountScaleId
    ? await LegalDiscountRepository.getScaleById(db, profile.orderAmountScaleId)
    : await LegalDiscountRepository.getDefaultActiveScale(db, 'order_amount', referenceDate);

  const turnoverScale = profile?.turnoverScaleId
    ? await LegalDiscountRepository.getScaleById(db, profile.turnoverScaleId)
    : await LegalDiscountRepository.getDefaultActiveScale(db, 'cumulative_turnover', referenceDate);

  let turnoverSnapshot: TurnoverSnapshot | undefined;
  if (turnoverScale && isScaleEffective(turnoverScale, referenceDate)) {
    turnoverSnapshot = await LegalDiscountRepository.computeTurnoverSnapshot(db, {
      customerId,
      legalGroupId,
      scale: turnoverScale,
      excludeOrderId: orderId,
      referenceDate,
    });
  }

  const [contractRules, promoRules, isFirstLegalOrder] = await Promise.all([
    profile ? LegalDiscountRepository.listContractRules(db, profile.id) : Promise.resolve([]),
    LegalDiscountRepository.listPromoRules(db, { activeOnly: true }),
    LegalDiscountRepository.isFirstLegalOrderForCustomer(db, customerId, orderId),
  ]);

  const rawItems = (await db.all<RawOrderItemRow[]>(
    'SELECT id, type, params, price, quantity, sheets, sides FROM items WHERE orderId = ? ORDER BY id ASC',
    orderId,
  )) || [];
  const parsedItems = rawItems.map((row) => ({ ...row, parsedParams: parseParams(row.params) }));

  // Батч-загрузка productId -> categoryId из products для матчинга правил договора/акций
  const productIds = new Set<number>();
  for (const item of parsedItems) {
    const specs = parseParams(item.parsedParams.specifications);
    const pid = numberOrNull(item.parsedParams.productId ?? specs.productId);
    if (pid != null && pid > 0) productIds.add(pid);
    else {
      const fromType = numberOrNull(item.type);
      if (fromType != null && fromType > 0) productIds.add(fromType);
    }
  }
  const categoryByProductId = new Map<number, number>();
  if (productIds.size > 0 && (await dbTableExists(db, 'products'))) {
    const ids = [...productIds];
    const prodRows = await db.all<Array<{ id: number; category_id?: number | null }>>(
      `SELECT id, category_id FROM products WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    for (const pr of prodRows || []) {
      const cid = numberOrNull(pr.category_id);
      if (cid != null && cid > 0) categoryByProductId.set(Number(pr.id), cid);
    }
  }

  const directCosts = await loadItemDirectCosts(
    db,
    parsedItems.map((item) => ({
      id: item.id,
      quantity: Number(item.quantity) || 1,
      sheets: item.sheets,
      sides: item.sides,
      params: item.parsedParams,
    })),
  );

  const engineItems: EngineOrderItemInput[] = parsedItems.map((item) => {
    const qty = Math.max(1, Number(item.quantity) || 1);
    const specs = parseParams(item.parsedParams.specifications);
    const storedBaseTotal = numberOrNull(item.parsedParams.baseTotalCost);
    const storedBaseUnit = numberOrNull(item.parsedParams.baseUnitPrice);
    const baseTotalCost =
      storedBaseTotal !== null
        ? storedBaseTotal
        : computeItemLineTotal({
            price: item.price,
            quantity: qty,
            params: item.parsedParams,
          });
    const baseUnitPrice = storedBaseUnit !== null ? storedBaseUnit : Number(item.price) || 0;
    const rawPid =
      numberOrNull(item.parsedParams.productId ?? specs.productId) ??
      (numberOrNull(item.type) && numberOrNull(item.type)! > 0 ? numberOrNull(item.type) : null);
    const rawCid =
      numberOrNull(item.parsedParams.categoryId ?? specs.categoryId) ??
      (rawPid != null ? categoryByProductId.get(rawPid) ?? null : null);
    const subtypeRaw =
      item.parsedParams.subtypeKey ??
      item.parsedParams.subtype_key ??
      item.parsedParams.typeId ??
      specs.subtypeKey ??
      specs.typeId ??
      null;
    const serviceId = numberOrNull(item.parsedParams.serviceId ?? item.parsedParams.operationId ?? specs.serviceId);

    return {
      id: item.id,
      type: item.type,
      quantity: qty,
      baseTotalCost: round2(baseTotalCost),
      baseUnitPrice,
      params: item.parsedParams,
      directCost: directCosts.get(item.id) ?? null,
      productId: rawPid,
      categoryId: rawCid,
      subtypeKey: subtypeRaw != null && String(subtypeRaw).trim() ? String(subtypeRaw).trim() : null,
      serviceId,
    };
  });

  const totalBaseForCtx = engineItems.reduce((sum, item) => sum + Math.max(0, item.baseTotalCost), 0);
  const prepaymentAmount = Math.max(0, Number(order.prepaymentAmount || 0));
  const prepayStatus = String(order.prepaymentStatus || '').trim().toLowerCase();
  const isPaid =
    prepayStatus === 'paid' ||
    prepayStatus === 'bank' ||
    prepayStatus === 'successful' ||
    (totalBaseForCtx > 0 && prepaymentAmount >= totalBaseForCtx);
  const prepaymentPercent =
    totalBaseForCtx > 0 ? round2(Math.min(100, (prepaymentAmount / totalBaseForCtx) * 100)) : 0;

  const breakdown = calculateOrderLegalDiscounts({
    customerId,
    legalGroupId,
    items: engineItems,
    profile,
    orderAmountScale,
    turnoverScale,
    turnoverSnapshot,
    priceTypesByKey,
    settings: globalSettings,
    referenceDate,
    contractRules,
    promoRules,
    orderContext: {
      isPaid,
      prepaymentPercent,
      isFirstLegalOrder,
    },
  });

  return {
    order,
    customer: { id: customer.id, type: customer.type, legal_group_id: legalGroupId },
    rawItems,
    parsedItems,
    breakdown,
  };
}

async function recordDiscountActivity(
  db: Database,
  payload: {
    orderId: number;
    eventType: string;
    message: string;
    userId?: number | null;
    meta?: Record<string, unknown>;
  },
): Promise<void> {
  if (!(await dbTableExists(db, 'order_activity_events'))) return;
  await db.run(
    `INSERT INTO order_activity_events (order_id, event_type, message, user_id, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`,
    payload.orderId,
    payload.eventType,
    payload.message,
    payload.userId ?? null,
    payload.meta ? JSON.stringify(payload.meta) : null,
  );
}

export const LegalDiscountOrderService = {
  async recalculateOrderLegalDiscount(
    orderId: number,
    options?: { force?: boolean; db?: Database; referenceDate?: Date },
  ): Promise<RecalculateOrderDiscountResult> {
    const db = options?.db ?? (await getDb());
    if (!(await isLegalDiscountsReady(db))) {
      return { applied: false, reason: 'not_initialized' };
    }

    const orderCols = await dbTableColumns(db, 'orders');
    if (!orderCols.has('discount_source') || !orderCols.has('discount_locked')) {
      return { applied: false, reason: 'not_initialized' };
    }

    const order = await db.get<Record<string, unknown>>(
      `SELECT id, customer_id, status,
              ${orderCols.has('discount_percent') ? 'COALESCE(discount_percent, 0)' : '0'} AS discount_percent,
              ${orderCols.has('is_cancelled') ? 'COALESCE(is_cancelled, 0)' : '0'} AS is_cancelled,
              ${orderCols.has('is_internal') ? 'COALESCE(is_internal, 0)' : '0'} AS is_internal,
              ${orderCols.has('payment_channel') ? 'payment_channel' : 'NULL'} AS payment_channel,
              ${orderCols.has('bonus_spent') ? 'COALESCE(bonus_spent, 0)' : '0'} AS bonus_spent,
              COALESCE(discount_source, 'none') AS discount_source,
              COALESCE(discount_locked, 0) AS discount_locked
       FROM orders WHERE id = ?`,
      orderId,
    );
    if (!order) return { applied: false, reason: 'order_not_found' };

    if (Number(order.discount_locked) === 1) {
      return { applied: false, reason: 'locked' };
    }

    const discountPercent = Number(order.discount_percent || 0);
    const discountSource = String(order.discount_source || 'none');
    if (
      !options?.force &&
      (discountPercent < 0 || discountSource === 'manual' || discountSource === 'approved_override')
    ) {
      return { applied: false, reason: 'manual_override' };
    }

    if (
      Number(order.is_cancelled) === 1 ||
      Number(order.is_internal) === 1 ||
      String(order.payment_channel || '').toLowerCase() === 'internal'
    ) {
      return { applied: false, reason: 'excluded_order' };
    }

    if (Number(order.bonus_spent || 0) > 0) {
      return { applied: false, reason: 'bonus_spent_present' };
    }

    const referenceDate = options?.referenceDate ?? new Date();
    const ctx = await buildOrderCalculationContext(db, orderId, referenceDate);

    if ('skipReason' in ctx) {
      if (ctx.skipReason === 'not_legal_customer') {
        await restoreOrderItemsBasePrices(db, orderId);
        const sets = ["discount_source = 'none'"];
        if (orderCols.has('discount_breakdown_json')) {
          sets.push('discount_breakdown_json = NULL');
        }
        await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, orderId);
      }
      return { applied: false, reason: ctx.skipReason };
    }

    const { parsedItems, breakdown } = ctx;
    const breakdownByItemId = new Map(breakdown.items.map((i) => [i.itemId, i]));

    if (breakdown.totalDiscountAmount > 0) {
      for (const item of parsedItems) {
        const itemBreakdown = breakdownByItemId.get(item.id);
        if (!itemBreakdown) continue;

        const nextParams: Record<string, unknown> = { ...item.parsedParams };
        const alreadyHasBase = nextParams.baseTotalCost !== undefined;
        const prevMeta = parseParams(nextParams.legalDiscount);
        const hadStoredTotalCost = alreadyHasBase
          ? Boolean(prevMeta.hadStoredTotalCost)
          : nextParams.storedTotalCost !== undefined && nextParams.storedTotalCost !== null;
        const baseUnitPrice =
          alreadyHasBase && numberOrNull(nextParams.baseUnitPrice) !== null
            ? Number(nextParams.baseUnitPrice)
            : Number(item.price) || 0;

        nextParams.baseTotalCost = itemBreakdown.baseTotalCost;
        nextParams.baseUnitPrice = baseUnitPrice;
        nextParams.storedTotalCost = itemBreakdown.finalTotalCost;
        nextParams.legalDiscount = {
          ...itemBreakdown,
          hadStoredTotalCost,
        };

        const qty = Math.max(1, Number(item.quantity) || 1);
        const newUnitPrice = round4(itemBreakdown.finalTotalCost / qty);

        await db.run(
          'UPDATE items SET price = ?, params = ? WHERE id = ? AND orderId = ?',
          newUnitPrice,
          JSON.stringify(nextParams),
          item.id,
          orderId,
        );
      }

      const sets: string[] = ["discount_source = 'auto_legal'"];
      const params: unknown[] = [];
      if (orderCols.has('discount_breakdown_json')) {
        sets.push('discount_breakdown_json = ?');
        params.push(JSON.stringify(breakdown));
      }
      // НЕ трогаем prepaymentAmount и prepaymentUpdatedAt!
      // discount_percent оставляем 0 для авто-скидок (при явном force после ручной положительной скидки сбрасываем).
      if (options?.force && discountSource === 'manual' && discountPercent > 0 && orderCols.has('discount_percent')) {
        sets.push('discount_percent = 0');
      }
      params.push(orderId);
      await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, params);

      return { applied: true, breakdown };
    }

    // totalDiscountAmount === 0 — восстанавливаем базовые цены и сохраняем breakdown
    await restoreOrderItemsBasePrices(db, orderId);
    const sets: string[] = ["discount_source = 'none'"];
    const params: unknown[] = [];
    if (orderCols.has('discount_breakdown_json')) {
      sets.push('discount_breakdown_json = ?');
      params.push(JSON.stringify(breakdown));
    }
    if (options?.force && discountSource === 'manual' && discountPercent > 0 && orderCols.has('discount_percent')) {
      sets.push('discount_percent = 0');
    }
    params.push(orderId);
    await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, params);

    return { applied: false, reason: 'no_discount', breakdown };
  },

  async previewOrderLegalDiscount(
    orderId: number,
    options?: { db?: Database; referenceDate?: Date },
  ): Promise<OrderDiscountBreakdown | null> {
    const db = options?.db ?? (await getDb());
    if (!(await isLegalDiscountsReady(db))) return null;
    const ctx = await buildOrderCalculationContext(db, orderId, options?.referenceDate ?? new Date());
    if ('skipReason' in ctx) return null;
    return ctx.breakdown;
  },

  async lockOrderDiscount(
    orderIds: number[],
    reason: string,
    actorUserId?: number | null,
    options?: { db?: Database },
  ): Promise<void> {
    const uniqueIds = [...new Set(orderIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return;
    const db = options?.db ?? (await getDb());
    const orderCols = await dbTableColumns(db, 'orders');
    if (!orderCols.has('discount_locked')) return;

    const ph = uniqueIds.map(() => '?').join(',');
    const toLock = await db.all<Array<{ id: number }>>(
      `SELECT id FROM orders WHERE id IN (${ph}) AND COALESCE(discount_locked, 0) = 0`,
      uniqueIds,
    );
    if (!toLock || toLock.length === 0) return;

    await db.run(
      `UPDATE orders SET discount_locked = 1 WHERE id IN (${ph}) AND COALESCE(discount_locked, 0) = 0`,
      uniqueIds,
    );

    for (const row of toLock) {
      try {
        await recordDiscountActivity(db, {
          orderId: Number(row.id),
          eventType: 'discount_locked',
          message: `Скидка заказа зафиксирована (${reason})`,
          userId: actorUserId ?? null,
          meta: { reason, locked: true },
        });
      } catch (err) {
        logger.warn('[lockOrderDiscount] не удалось записать событие активности', {
          orderId: row.id,
          error: (err as Error).message,
        });
      }
    }
  },

  async setOrderDiscountLock(
    orderId: number,
    args: {
      locked: boolean;
      reason?: string;
      actor: { id: number; role?: string };
      db?: Database;
    },
  ): Promise<{ orderId: number; locked: boolean }> {
    const db = args.db ?? (await getDb());
    const orderCols = await dbTableColumns(db, 'orders');
    if (!orderCols.has('discount_locked')) {
      const err = new Error('Колонка discount_locked не инициализирована (запустите миграции)');
      (err as any).status = 500;
      throw err;
    }

    const order = await db.get<{ id: number; discount_locked: number }>(
      'SELECT id, COALESCE(discount_locked, 0) AS discount_locked FROM orders WHERE id = ?',
      orderId,
    );
    if (!order) {
      const err = new Error('Заказ не найден');
      (err as any).status = 404;
      throw err;
    }

    if (!args.locked) {
      if (args.actor.role !== 'admin') {
        const err = new Error('Снять замок скидки может только администратор');
        (err as any).status = 403;
        throw err;
      }
      const cleanReason = String(args.reason ?? '').trim();
      if (!cleanReason) {
        const err = new Error('Укажите причину снятия замка скидки');
        (err as any).status = 400;
        throw err;
      }
      await db.run('UPDATE orders SET discount_locked = 0 WHERE id = ?', orderId);
      await recordDiscountActivity(db, {
        orderId,
        eventType: 'discount_unlocked',
        message: `Замок скидки снят администратором: ${cleanReason}`,
        userId: args.actor.id,
        meta: { reason: cleanReason, locked: false },
      });
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'order_discount_lock',
        entityId: orderId,
        action: 'unlock',
        oldValue: { locked: true },
        newValue: { locked: false },
        userId: args.actor.id,
        reason: cleanReason,
      });
      return { orderId, locked: false };
    }

    const cleanReason = String(args.reason ?? '').trim() || 'manual_lock';
    await db.run('UPDATE orders SET discount_locked = 1 WHERE id = ?', orderId);
    await recordDiscountActivity(db, {
      orderId,
      eventType: 'discount_locked',
      message: `Скидка заказа зафиксирована: ${cleanReason}`,
      userId: args.actor.id,
      meta: { reason: cleanReason, locked: true },
    });
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'order_discount_lock',
      entityId: orderId,
      action: 'lock',
      oldValue: { locked: false },
      newValue: { locked: true },
      userId: args.actor.id,
      reason: cleanReason,
    });
    return { orderId, locked: true };
  },

  async getCustomerLegalDiscountSummary(
    customerId: number,
    options?: { db?: Database; referenceDate?: Date },
  ): Promise<CustomerLegalDiscountSummary> {
    const db = options?.db ?? (await getDb());
    const customerCols = await dbTableColumns(db, 'customers');
    const customer = await db.get<{ id: number; type: string; legal_group_id?: number | null }>(
      `SELECT id, type, ${customerCols.has('legal_group_id') ? 'legal_group_id' : 'NULL AS legal_group_id'}
       FROM customers WHERE id = ?`,
      customerId,
    );
    if (!customer) {
      const err = new Error('Клиент не найден');
      (err as any).status = 404;
      throw err;
    }

    const globalSettings = await LegalDiscountRepository.getGlobalSettings(db);
    const isLegal = String(customer.type || '').toLowerCase() === 'legal';
    if (!isLegal || !(await isLegalDiscountsReady(db))) {
      return {
        customerId,
        isLegal,
        legalGroup: null,
        activeProfile: null,
        globalSettings,
        orderAmountScale: null,
        turnoverScale: null,
        turnoverSnapshot: null,
        currentTurnoverTier: null,
        nextTurnoverTier: null,
        amountToNextTier: null,
      };
    }

    const referenceDate = options?.referenceDate ?? new Date();
    const legalGroupId = numberOrNull(customer.legal_group_id);
    const [legalGroup, activeProfile] = await Promise.all([
      legalGroupId ? LegalDiscountRepository.getGroupById(db, legalGroupId) : Promise.resolve(null),
      LegalDiscountRepository.findActiveProfileForCustomer(db, customerId, legalGroupId, referenceDate),
    ]);

    const orderAmountScale = activeProfile?.orderAmountScaleId
      ? await LegalDiscountRepository.getScaleById(db, activeProfile.orderAmountScaleId)
      : await LegalDiscountRepository.getDefaultActiveScale(db, 'order_amount', referenceDate);

    const turnoverScale = activeProfile?.turnoverScaleId
      ? await LegalDiscountRepository.getScaleById(db, activeProfile.turnoverScaleId)
      : await LegalDiscountRepository.getDefaultActiveScale(db, 'cumulative_turnover', referenceDate);

    let turnoverSnapshot: TurnoverSnapshot | null = null;
    let currentTurnoverTier = null;
    let nextTurnoverTier = null;
    let amountToNextTier: number | null = null;

    if (turnoverScale && isScaleEffective(turnoverScale, referenceDate)) {
      turnoverSnapshot = await LegalDiscountRepository.computeTurnoverSnapshot(db, {
        customerId,
        legalGroupId,
        scale: turnoverScale,
        referenceDate,
      });
      currentTurnoverTier = findMatchingTier(turnoverScale.tiers, turnoverSnapshot.effectiveTurnover);
      nextTurnoverTier = findNextTier(turnoverScale.tiers, turnoverSnapshot.effectiveTurnover);
      if (nextTurnoverTier) {
        amountToNextTier = round2(Math.max(0, nextTurnoverTier.minThreshold - turnoverSnapshot.effectiveTurnover));
      }
    }

    const contractRules = activeProfile
      ? await LegalDiscountRepository.listContractRules(db, activeProfile.id)
      : [];

    return {
      customerId,
      isLegal,
      legalGroup,
      activeProfile,
      globalSettings,
      orderAmountScale,
      turnoverScale,
      turnoverSnapshot,
      currentTurnoverTier,
      nextTurnoverTier,
      amountToNextTier,
      contractRules,
    };
  },
};
