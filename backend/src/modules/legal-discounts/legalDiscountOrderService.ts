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
import { UserInboxNotificationService } from '../../services/userInboxNotificationService';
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
  DiscountApprovalRequest,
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
      const tpl = templates.get(designTemplateId);
      if (tpl) {
        const usageFee = Number(tpl.usage_fee) || 0;
        if (usageFee > 0 && qty > 0) fee = usageFee;
      } else {
        const feeFromParams = Number(item.params.designUsageFee ?? item.params.usage_fee);
        if (Number.isFinite(feeFromParams) && feeFromParams >= 0) {
          fee = feeFromParams;
        }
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
        const sets: string[] = [];
        if (discountSource !== 'customer_personal') {
          sets.push("discount_source = 'none'");
        }
        if (orderCols.has('discount_breakdown_json')) {
          sets.push('discount_breakdown_json = NULL');
        }
        if (sets.length > 0) {
          await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, orderId);
        }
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
      // discount_percent оставляем 0 для авто-скидок (при перекрытии customer_personal или явном force после ручной положительной скидки сбрасываем).
      if (
        orderCols.has('discount_percent') &&
        discountPercent > 0 &&
        (discountSource === 'customer_personal' || (options?.force && discountSource === 'manual'))
      ) {
        sets.push('discount_percent = 0');
      }
      params.push(orderId);
      await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, params);

      return { applied: true, breakdown };
    }

    // totalDiscountAmount === 0 — восстанавливаем базовые цены и сохраняем breakdown
    await restoreOrderItemsBasePrices(db, orderId);
    const sets: string[] = [];
    if (discountSource !== 'customer_personal') {
      sets.push("discount_source = 'none'");
    }
    const params: unknown[] = [];
    if (orderCols.has('discount_breakdown_json')) {
      sets.push('discount_breakdown_json = ?');
      params.push(JSON.stringify(breakdown));
    }
    if (options?.force && discountSource === 'manual' && discountPercent > 0 && orderCols.has('discount_percent')) {
      sets.push('discount_percent = 0');
    }
    if (sets.length > 0) {
      params.push(orderId);
      await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, params);
    }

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
      const effectiveLimit = await LegalDiscountRepository.resolveEffectiveRoleLimit(db, args.actor);
      if (args.actor.role !== 'admin' && !effectiveLimit.canUnlockOrderDiscount) {
        const err = new Error('Снять замок скидки может только администратор или уполномоченный сотрудник');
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

  async restoreOrderBasePrices(orderId: number, options?: { db?: Database }): Promise<void> {
    const db = options?.db ?? (await getDb());
    await restoreOrderItemsBasePrices(db, orderId);
  },

  // ===== Approval Requests (Phase 3) =====
  async requestDiscountApproval(
    orderId: number,
    args: {
      requestedDiscountPercent: number;
      reason: string;
      actor: { id: number; role?: string; name?: string };
      expiresHours?: number;
      db?: Database;
    },
  ): Promise<DiscountApprovalRequest> {
    const db = args.db ?? (await getDb());
    if (!(await dbTableExists(db, 'discount_approval_requests'))) {
      const err = new Error('Таблица согласований не инициализирована (запустите миграции)');
      (err as any).status = 500;
      throw err;
    }

    const reqPct = round2(Number(args.requestedDiscountPercent));
    if (!Number.isFinite(reqPct) || reqPct <= 0 || reqPct > 50) {
      const err = new Error('Запрашиваемая скидка должна быть от 0.1% до 50%');
      (err as any).status = 400;
      throw err;
    }
    const cleanReason = String(args.reason ?? '').trim();
    if (cleanReason.length < 3) {
      const err = new Error('Укажите причину запроса скидки (минимум 3 символа)');
      (err as any).status = 400;
      throw err;
    }

    const orderCols = await dbTableColumns(db, 'orders');
    const order = await db.get<Record<string, unknown>>(
      `SELECT id,
              ${orderCols.has('number') ? 'number' : 'NULL'} AS number,
              customer_id,
              ${orderCols.has('discount_percent') ? 'COALESCE(discount_percent, 0)' : '0'} AS discount_percent,
              ${orderCols.has('discount_locked') ? 'COALESCE(discount_locked, 0)' : '0'} AS discount_locked,
              ${orderCols.has('discount_breakdown_json') ? 'discount_breakdown_json' : 'NULL'} AS discount_breakdown_json,
              ${orderCols.has('is_cancelled') ? 'COALESCE(is_cancelled, 0)' : '0'} AS is_cancelled
       FROM orders WHERE id = ?`,
      orderId,
    );
    if (!order) {
      const err = new Error('Заказ не найден');
      (err as any).status = 404;
      throw err;
    }
    if (Number(order.is_cancelled) === 1) {
      const err = new Error('Нельзя запросить скидку на отменённый заказ');
      (err as any).status = 400;
      throw err;
    }
    if (Number(order.discount_locked) === 1) {
      const err = new Error('Скидка заказа зафиксирована. Сначала снимите замок.');
      (err as any).status = 409;
      throw err;
    }

    const existingPending = await db.get<{ id: number }>(
      "SELECT id FROM discount_approval_requests WHERE order_id = ? AND status = 'pending' LIMIT 1",
      orderId,
    );
    if (existingPending) {
      const err = new Error('По этому заказу уже есть активная заявка на согласование');
      (err as any).status = 409;
      throw err;
    }

    const items = (await db.all<RawOrderItemRow[]>(
      'SELECT id, type, params, price, quantity FROM items WHERE orderId = ?',
      orderId,
    )) || [];
    const orderSubtotal = round2(
      items.reduce((sum, row) => {
        const p = parseParams(row.params);
        const baseTotal = numberOrNull(p.baseTotalCost);
        if (baseTotal !== null) return sum + baseTotal;
        return sum + computeItemLineTotal({ price: row.price, quantity: row.quantity, params: p });
      }, 0),
    );

    let autoDiscountPercent = 0;
    if (typeof order.discount_breakdown_json === 'string' && order.discount_breakdown_json.trim()) {
      try {
        const bd = JSON.parse(order.discount_breakdown_json);
        autoDiscountPercent = Number(bd?.effectiveOrderPercent ?? bd?.chosenOrderDiscountPercent ?? 0) || 0;
      } catch {
        autoDiscountPercent = 0;
      }
    }

    const estimatedDiscountAmount = round2((orderSubtotal * reqPct) / 100);
    const expiresHours = Math.max(1, Number(args.expiresHours ?? 48) || 48);
    const expiresAt = new Date(Date.now() + expiresHours * 3600 * 1000).toISOString();

    const res = await db.run(
      `INSERT INTO discount_approval_requests (
        order_id, customer_id, requested_by_user_id,
        current_discount_percent, auto_discount_percent, requested_discount_percent,
        order_subtotal, estimated_discount_amount, reason, status, expires_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, datetime('now'), datetime('now'))`,
      orderId,
      numberOrNull(order.customer_id),
      args.actor.id,
      Number(order.discount_percent || 0),
      round2(autoDiscountPercent),
      reqPct,
      orderSubtotal,
      estimatedDiscountAmount,
      cleanReason,
      expiresAt,
    );
    const createdId = Number(res.lastID);
    const created = await LegalDiscountRepository.getApprovalRequestById(db, createdId);
    if (!created) throw new Error('Не удалось создать заявку на согласование');

    await recordDiscountActivity(db, {
      orderId,
      eventType: 'discount_approval_requested',
      message: `Запрос согласования скидки ${reqPct}%: ${cleanReason}`,
      userId: args.actor.id,
      meta: { requestId: createdId, requestedDiscountPercent: reqPct },
    });
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'approval_request',
      entityId: createdId,
      action: 'create',
      newValue: created,
      userId: args.actor.id,
      reason: cleanReason,
    });

    try {
      const approverIds = await LegalDiscountRepository.findApproverUserIds(db);
      const orderLabel = order.number ? String(order.number) : `#${orderId}`;
      await UserInboxNotificationService.createMany({
        userIds: approverIds,
        type: 'discount_approval_requested',
        title: `Запрос скидки ${reqPct}%`,
        message: `Заказ ${orderLabel}: запрошена скидка ${reqPct}% (~${estimatedDiscountAmount.toFixed(2)} BYN). Причина: ${cleanReason}`,
        payload: { requestId: createdId, orderId, requestedDiscountPercent: reqPct },
        actorUserId: args.actor.id,
      });
    } catch (notifyErr) {
      logger.warn('[requestDiscountApproval] не удалось отправить уведомление', {
        orderId,
        error: (notifyErr as Error).message,
      });
    }

    return created;
  },

  async decideDiscountApproval(
    requestId: number,
    args: {
      decision: 'approved' | 'rejected';
      comment?: string;
      actor: { id: number; role?: string };
      db?: Database;
    },
  ): Promise<DiscountApprovalRequest> {
    const db = args.db ?? (await getDb());
    const limit = await LegalDiscountRepository.resolveEffectiveRoleLimit(db, args.actor);
    if (args.actor.role !== 'admin' && !limit.canApprove) {
      const err = new Error('У вас нет прав для согласования скидок');
      (err as any).status = 403;
      throw err;
    }

    const req = await LegalDiscountRepository.getApprovalRequestById(db, requestId);
    if (!req) {
      const err = new Error('Заявка на согласование не найдена');
      (err as any).status = 404;
      throw err;
    }
    if (req.status !== 'pending') {
      const err = new Error(`Заявка уже обработана (статус: ${req.status})`);
      (err as any).status = 409;
      throw err;
    }
    if (req.expiresAt && new Date(req.expiresAt).getTime() < Date.now()) {
      await db.run(
        "UPDATE discount_approval_requests SET status = 'expired', updated_at = datetime('now') WHERE id = ?",
        requestId,
      );
      const err = new Error('Срок действия заявки истёк');
      (err as any).status = 400;
      throw err;
    }

    const comment = String(args.comment ?? '').trim() || null;
    await db.run(
      `UPDATE discount_approval_requests
       SET status = ?, approver_user_id = ?, decision_comment = ?,
           decided_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`,
      args.decision,
      args.actor.id,
      comment,
      requestId,
    );

    if (args.decision === 'approved') {
      // Восстанавливаем базовые цены позиций, чтобы согласованная скидка не задваивалась с позиционной авто-скидкой
      await restoreOrderItemsBasePrices(db, req.orderId);
      const orderCols = await dbTableColumns(db, 'orders');
      const sets: string[] = ['discount_percent = ?'];
      const params: unknown[] = [req.requestedDiscountPercent];
      if (orderCols.has('discount_source')) {
        sets.push("discount_source = 'approved_override'");
      }
      if (orderCols.has('updated_at')) {
        sets.push("updated_at = datetime('now')");
      }
      params.push(req.orderId);
      // НЕ трогаем prepaymentAmount и prepaymentUpdatedAt!
      await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, params);

      await recordDiscountActivity(db, {
        orderId: req.orderId,
        eventType: 'discount_approval_approved',
        message: `Согласована скидка ${req.requestedDiscountPercent}%${comment ? `: ${comment}` : ''}`,
        userId: args.actor.id,
        meta: { requestId, approvedPercent: req.requestedDiscountPercent },
      });
    } else {
      await recordDiscountActivity(db, {
        orderId: req.orderId,
        eventType: 'discount_approval_rejected',
        message: `Запрос скидки ${req.requestedDiscountPercent}% отклонён${comment ? `: ${comment}` : ''}`,
        userId: args.actor.id,
        meta: { requestId },
      });
    }

    const updated = await LegalDiscountRepository.getApprovalRequestById(db, requestId);
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'approval_request',
      entityId: requestId,
      action: args.decision,
      oldValue: { status: req.status },
      newValue: updated,
      userId: args.actor.id,
      reason: comment,
    });

    try {
      const orderLabel = req.orderNumber || `#${req.orderId}`;
      await UserInboxNotificationService.create({
        userId: req.requestedByUserId,
        type: 'discount_approval_decided',
        title:
          args.decision === 'approved'
            ? `Скидка ${req.requestedDiscountPercent}% согласована`
            : `Скидка ${req.requestedDiscountPercent}% отклонена`,
        message: `Заказ ${orderLabel}: ${args.decision === 'approved' ? 'одобрено' : 'отклонено'}${comment ? `. Комментарий: ${comment}` : ''}`,
        payload: { requestId, orderId: req.orderId, decision: args.decision },
        actorUserId: args.actor.id,
      });
    } catch (notifyErr) {
      logger.warn('[decideDiscountApproval] не удалось уведомить инициатора', {
        requestId,
        error: (notifyErr as Error).message,
      });
    }

    return updated!;
  },

  async cancelDiscountApproval(
    requestId: number,
    args: { actor: { id: number; role?: string }; db?: Database },
  ): Promise<DiscountApprovalRequest> {
    const db = args.db ?? (await getDb());
    const req = await LegalDiscountRepository.getApprovalRequestById(db, requestId);
    if (!req) {
      const err = new Error('Заявка на согласование не найдена');
      (err as any).status = 404;
      throw err;
    }
    if (req.status !== 'pending') {
      const err = new Error(`Нельзя отменить заявку в статусе ${req.status}`);
      (err as any).status = 409;
      throw err;
    }
    const limit = await LegalDiscountRepository.resolveEffectiveRoleLimit(db, args.actor);
    if (
      req.requestedByUserId !== args.actor.id &&
      args.actor.role !== 'admin' &&
      !limit.canApprove
    ) {
      const err = new Error('Отозвать заявку может её автор или согласующий');
      (err as any).status = 403;
      throw err;
    }
    await db.run(
      "UPDATE discount_approval_requests SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?",
      requestId,
    );
    const updated = await LegalDiscountRepository.getApprovalRequestById(db, requestId);
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'approval_request',
      entityId: requestId,
      action: 'cancel',
      oldValue: { status: req.status },
      newValue: updated,
      userId: args.actor.id,
    });
    return updated!;
  },
};
