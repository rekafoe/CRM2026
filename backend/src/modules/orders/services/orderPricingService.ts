/**
 * Пересчёт цен позиций заказа с учётом тиражной скидки по группам (Σ sheetsNeeded).
 */

import { getDb } from '../../../config/database';
import { logger } from '../../../utils/logger';
import {
  configurationFromItemParams,
  isSimplifiedProduct,
  quoteLines,
  type PricingLineInput,
  type PricingGroupSummary,
} from '../../pricing/services/pricingGroupService';

export interface OrderPricingGroupView {
  groupKey: string;
  totalSheets: number;
  totalTierVolume: number;
  lineIds: number[];
  tierMinQty: number | null;
}

export class OrderPricingService {
  static extractPricingLineFromItem(item: {
    id: number;
    quantity: number;
    params: string | Record<string, unknown> | null;
  }): PricingLineInput | null {
    let params: Record<string, unknown> = {};
    try {
      params =
        typeof item.params === 'string'
          ? JSON.parse(item.params || '{}')
          : (item.params && typeof item.params === 'object' ? { ...item.params } : {});
    } catch {
      return null;
    }

    if (
      params.customProduct === true ||
      params.postprintProduct === true ||
      params.plotterBareProduct === true ||
      params.productType === 'custom'
    ) {
      return null;
    }

    const { productId, configuration, sheetsNeeded } = configurationFromItemParams(params);
    if (productId == null) return null;

    // Simplified kit products (no material_id) are not "groupable" for sheet-tier pooling,
    // but must still be extracted so quoteLines / recalculateOrderPrices can set server price.
    return {
      lineId: item.id,
      productId,
      quantity: Math.max(1, Number(item.quantity) || 1),
      configuration,
      sheetsNeeded,
    };
  }

  static async getPricingGroupsForOrder(orderId: number): Promise<OrderPricingGroupView[]> {
    const db = await getDb();
    const items = (await db.all(
      'SELECT id, quantity, params FROM items WHERE orderId = ? ORDER BY id ASC',
      orderId
    )) as Array<{ id: number; quantity: number; params: string | null }>;

    const lines: PricingLineInput[] = [];
    for (const item of items) {
      const line = this.extractPricingLineFromItem(item);
      if (line) {
        const simplified = await isSimplifiedProduct(line.productId);
        if (simplified) lines.push(line);
      }
    }

    if (lines.length === 0) return [];

    const quoted = await quoteLines(lines);
    return quoted.groups.map((g: PricingGroupSummary) => ({
      groupKey: g.groupKey,
      totalSheets: g.totalSheets,
      totalTierVolume: g.totalTierVolume,
      lineIds: g.lineIds.map((id) => Number(id)),
      tierMinQty: g.tierMinQty,
    }));
  }

  /**
   * Пересчитать цены всех simplified-позиций заказа.
   * Groupable линии получают тиражный override; kit без material_id — индивидуальный расчёт.
   * Позиции без productId / custom / postprint / plotterBare не меняются.
   */
  static async recalculateOrderPrices(orderId: number): Promise<{
    updatedCount: number;
    cartTotal: number;
    groups: OrderPricingGroupView[];
  }> {
    const db = await getDb();
    const items = (await db.all(
      'SELECT id, quantity, params, price FROM items WHERE orderId = ? ORDER BY id ASC',
      orderId
    )) as Array<{ id: number; quantity: number; params: string | null; price: number }>;

    const lines: PricingLineInput[] = [];
    const itemById = new Map<number, (typeof items)[0]>();

    for (const item of items) {
      itemById.set(item.id, item);
      const line = this.extractPricingLineFromItem(item);
      if (!line) continue;
      try {
        if (await isSimplifiedProduct(line.productId)) {
          lines.push(line);
        }
      } catch {
        // skip
      }
    }

    if (lines.length === 0) {
      return { updatedCount: 0, cartTotal: 0, groups: [] };
    }

    const quoted = await quoteLines(lines);
    let updatedCount = 0;
    let effectiveCartTotal = 0;

    for (const q of quoted.lines) {
      if (q.skipped || q.error || q.finalPrice <= 0) {
        if (q.error) {
          logger.warn('[OrderPricingService] позиция не пересчитана', {
            orderId,
            itemId: q.lineId,
            error: q.error,
          });
        }
        continue;
      }

      const itemId = Number(q.lineId);
      const existing = itemById.get(itemId);
      if (!existing) continue;

      let paramsObj: Record<string, unknown> = {};
      try {
        paramsObj = JSON.parse(existing.params || '{}');
      } catch {
        paramsObj = {};
      }

      if (paramsObj.priceLockedByCalculator === true) {
        const lockedTotal = Number(paramsObj.storedTotalCost);
        effectiveCartTotal +=
          Number.isFinite(lockedTotal) && lockedTotal > 0 ? lockedTotal : q.finalPrice;
        continue;
      }

      const designUsageFee = await this.resolveAuthoritativeDesignUsageFee(db, paramsObj);
      const qty = Math.max(1, Number(existing.quantity) || 1);
      const lineTotal = Math.round((q.finalPrice + designUsageFee) * 100) / 100;
      const unitPrice = Math.round((lineTotal / qty) * 10000) / 10000;

      paramsObj.pricingMeta = q.pricingMeta;
      paramsObj.sheetsNeeded = q.sheetsNeeded;
      if (paramsObj.specifications && typeof paramsObj.specifications === 'object') {
        (paramsObj.specifications as Record<string, unknown>).sheetsNeeded = q.sheetsNeeded;
      }
      if (Array.isArray(q.operations) && q.operations.length > 0) {
        paramsObj.services = q.operations.map((op) => ({
          operationId: Number(op.operationId) || 0,
          operationName: String(op.operationName ?? ''),
          operationType: op.operationType ?? 'print',
          priceUnit: op.priceUnit ?? 'per_sheet',
          unitPrice: Number(op.unitPrice) || 0,
          quantity: Number(op.quantity) || 1,
          totalCost: Number(op.totalCost) || 0,
        }));
      }
      paramsObj.storedTotalCost = lineTotal;
      effectiveCartTotal += lineTotal;

      await db.run(
        'UPDATE items SET price = ?, params = ? WHERE id = ? AND orderId = ?',
        [unitPrice, JSON.stringify(paramsObj), itemId, orderId]
      );
      updatedCount += 1;
    }

    const groups = await this.getPricingGroupsForOrder(orderId);
    const cartTotal = Math.round(effectiveCartTotal * 100) / 100;

    logger.info('[OrderPricingService] пересчёт завершён', {
      orderId,
      updatedCount,
      cartTotal,
      groupsCount: groups.length,
    });

    return {
      updatedCount,
      cartTotal,
      groups,
    };
  }

  /**
   * Плата за шаблон редактора (Y — разово на позицию, не × qty).
   * Берётся авторитетно из design_templates.usage_fee, fallback — params.designUsageFee.
   */
  private static async resolveAuthoritativeDesignUsageFee(
    db: Awaited<ReturnType<typeof getDb>>,
    paramsObj: Record<string, unknown>
  ): Promise<number> {
    const designTemplateId = Number(paramsObj.designTemplateId);
    if (!Number.isFinite(designTemplateId) || designTemplateId <= 0) {
      return 0;
    }
    try {
      const row = (await db.get(
        'SELECT usage_fee FROM design_templates WHERE id = ?',
        designTemplateId
      )) as { usage_fee?: number | null } | undefined;
      if (row) {
        const fee = Number(row.usage_fee);
        return Number.isFinite(fee) && fee > 0 ? Math.round(fee * 100) / 100 : 0;
      }
    } catch {
      // В облегчённой тестовой БД таблицы design_templates может не быть — используем params fallback.
    }
    const feeFromParams = Number(paramsObj.designUsageFee ?? paramsObj.usage_fee);
    return Number.isFinite(feeFromParams) && feeFromParams > 0
      ? Math.round(feeFromParams * 100) / 100
      : 0;
  }
}
