import { isDesignOnlyItem } from '../../services/tnDocumentRows';
import { defaultLegalDiscountPolicyForKey } from '../pricing/repositories/priceTypeRepository';
import {
  CalculateOrderDiscountsInput,
  DateRange,
  DiscountCandidate,
  EngineOrderItemInput,
  EnginePriceTypeInfo,
  ItemDiscountReason,
  LegalDiscountProfile,
  LegalDiscountScale,
  LegalDiscountScaleTier,
  OrderDiscountBreakdown,
  OrderDiscountBreakdownItem,
  StackingMode,
  TurnoverPeriodKind,
} from './types';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function formatDateYmd(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatSqlDateTime(date: Date): string {
  return `${formatDateYmd(date)} 00:00:00`;
}

export function isDateWithinWindow(
  date: Date,
  validFrom: string | null | undefined,
  validTo: string | null | undefined,
): boolean {
  const ymd = formatDateYmd(date);
  if (validFrom && String(validFrom).trim()) {
    const fromYmd = String(validFrom).trim().slice(0, 10);
    if (ymd < fromYmd) return false;
  }
  if (validTo && String(validTo).trim()) {
    const toYmd = String(validTo).trim().slice(0, 10);
    if (ymd > toYmd) return false;
  }
  return true;
}

export function isProfileEffective(profile: LegalDiscountProfile | null, referenceDate: Date): boolean {
  if (!profile) return false;
  if (profile.status !== 'active') return false;
  return isDateWithinWindow(referenceDate, profile.validFrom, profile.validTo);
}

export function isScaleEffective(scale: LegalDiscountScale | null, referenceDate: Date): boolean {
  if (!scale) return false;
  if (!scale.isActive) return false;
  return isDateWithinWindow(referenceDate, scale.validFrom, scale.validTo);
}

/**
 * Вычисляет диапазоны [startIso, endIso) для текущего и предыдущего периодов.
 * Используются строки UTC `YYYY-MM-DD HH:MM:SS`, совместимые с SQLite `datetime(...)`.
 */
export function resolvePeriodDateRanges(
  periodKind: TurnoverPeriodKind,
  referenceDate: Date = new Date(),
): { currentRange: DateRange; previousRange: DateRange | null } {
  const year = referenceDate.getUTCFullYear();
  const month = referenceDate.getUTCMonth();
  const day = referenceDate.getUTCDate();

  if (periodKind === 'all_time') {
    return { currentRange: { startIso: null, endIso: null }, previousRange: null };
  }

  if (periodKind === 'calendar_month') {
    const start = new Date(Date.UTC(year, month, 1));
    const end = new Date(Date.UTC(year, month + 1, 1));
    const prevStart = new Date(Date.UTC(year, month - 1, 1));
    return {
      currentRange: { startIso: formatSqlDateTime(start), endIso: formatSqlDateTime(end) },
      previousRange: { startIso: formatSqlDateTime(prevStart), endIso: formatSqlDateTime(start) },
    };
  }

  if (periodKind === 'calendar_quarter') {
    const quarterStartMonth = Math.floor(month / 3) * 3;
    const start = new Date(Date.UTC(year, quarterStartMonth, 1));
    const end = new Date(Date.UTC(year, quarterStartMonth + 3, 1));
    const prevStart = new Date(Date.UTC(year, quarterStartMonth - 3, 1));
    return {
      currentRange: { startIso: formatSqlDateTime(start), endIso: formatSqlDateTime(end) },
      previousRange: { startIso: formatSqlDateTime(prevStart), endIso: formatSqlDateTime(start) },
    };
  }

  if (periodKind === 'year') {
    const start = new Date(Date.UTC(year, 0, 1));
    const end = new Date(Date.UTC(year + 1, 0, 1));
    const prevStart = new Date(Date.UTC(year - 1, 0, 1));
    return {
      currentRange: { startIso: formatSqlDateTime(start), endIso: formatSqlDateTime(end) },
      previousRange: { startIso: formatSqlDateTime(prevStart), endIso: formatSqlDateTime(start) },
    };
  }

  const days = periodKind === 'rolling_30d' ? 30 : 90;
  const end = new Date(Date.UTC(year, month, day + 1));
  const start = new Date(end.getTime() - days * 86400 * 1000);
  const prevStart = new Date(start.getTime() - days * 86400 * 1000);
  return {
    currentRange: { startIso: formatSqlDateTime(start), endIso: formatSqlDateTime(end) },
    previousRange: { startIso: formatSqlDateTime(prevStart), endIso: formatSqlDateTime(start) },
  };
}

export function sortTiers(tiers: LegalDiscountScaleTier[]): LegalDiscountScaleTier[] {
  return [...tiers].sort((a, b) => {
    if (a.minThreshold !== b.minThreshold) return a.minThreshold - b.minThreshold;
    return a.sortOrder - b.sortOrder;
  });
}

export function findMatchingTier(
  tiers: LegalDiscountScaleTier[],
  value: number,
): LegalDiscountScaleTier | null {
  if (!Array.isArray(tiers) || tiers.length === 0) return null;
  const amount = Number.isFinite(value) ? value : 0;
  const sorted = sortTiers(tiers);
  let matched: LegalDiscountScaleTier | null = null;
  for (const tier of sorted) {
    const meetsMin = amount >= tier.minThreshold;
    const meetsMax = tier.maxThreshold == null || amount < tier.maxThreshold;
    if (meetsMin && meetsMax) {
      matched = tier;
    }
  }
  return matched;
}

export function findNextTier(
  tiers: LegalDiscountScaleTier[],
  value: number,
): LegalDiscountScaleTier | null {
  if (!Array.isArray(tiers) || tiers.length === 0) return null;
  const amount = Number.isFinite(value) ? value : 0;
  const sorted = sortTiers(tiers);
  return sorted.find((tier) => tier.minThreshold > amount) ?? null;
}

export function combineDiscountCandidates(
  candidates: DiscountCandidate[],
  stackingMode: StackingMode,
  capPercent: number,
): { percent: number; appliedKinds: Set<DiscountCandidate['kind']> } {
  const cap = Math.max(0, Number.isFinite(capPercent) ? capPercent : 25);
  const appliedKinds = new Set<DiscountCandidate['kind']>();

  if (stackingMode === 'exclusive') {
    const profileCandidate = candidates.find((c) => c.kind === 'profile_base');
    if (profileCandidate) {
      const clamped = round2(Math.min(cap, Math.max(0, profileCandidate.percent)));
      if (clamped > 0) appliedKinds.add(profileCandidate.kind);
      return { percent: clamped, appliedKinds };
    }
    return { percent: 0, appliedKinds };
  }

  const positive = candidates.filter((c) => c.percent > 0);
  if (positive.length === 0) {
    return { percent: 0, appliedKinds };
  }

  if (stackingMode === 'cascade') {
    let remaining = 1;
    for (const c of positive) {
      const p = Math.min(100, Math.max(0, c.percent));
      remaining *= 1 - p / 100;
      appliedKinds.add(c.kind);
    }
    const raw = (1 - remaining) * 100;
    return { percent: round2(Math.min(cap, Math.max(0, raw))), appliedKinds };
  }

  // 'max' (default)
  let best = positive[0];
  for (let i = 1; i < positive.length; i += 1) {
    if (positive[i].percent > best.percent) {
      best = positive[i];
    }
  }
  appliedKinds.add(best.kind);
  return { percent: round2(Math.min(cap, Math.max(0, best.percent))), appliedKinds };
}

export function extractItemPriceTypeKey(item: {
  params?: Record<string, unknown> | null;
}): string {
  const params = readRecord(item.params);
  const specs = readRecord(params.specifications);
  const candidates = [
    params.priceType,
    params.price_type,
    params.pricingType,
    params.urgency,
    specs.priceType,
    specs.price_type,
    specs.urgency,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim().toLowerCase();
    }
  }
  return 'standard';
}

function getPriceTypeInfo(
  key: string,
  priceTypesByKey: Map<string, EnginePriceTypeInfo>,
): EnginePriceTypeInfo {
  const normalized = key.trim().toLowerCase() || 'standard';
  const found = priceTypesByKey.get(normalized);
  if (found) return found;
  return {
    key: normalized,
    multiplier: 1,
    applyTarget: 'print_only',
    legalDiscountPolicy: defaultLegalDiscountPolicyForKey(normalized),
    isUrgent: normalized === 'urgent',
  };
}

function estimateStandardTotalCost(
  item: EngineOrderItemInput,
  priceType: EnginePriceTypeInfo,
): number {
  const baseTotal = round2(Math.max(0, item.baseTotalCost));
  const explicitStandard = Number(item.params.standardTotalCost);
  if (Number.isFinite(explicitStandard) && explicitStandard > 0) {
    return round2(explicitStandard);
  }
  const multiplier = Number(priceType.multiplier);
  if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier === 1) {
    return baseTotal;
  }
  if (priceType.applyTarget === 'print_only') {
    const breakdown = readRecord(item.params.pricingBreakdown);
    const rawPrintCost = Number(breakdown.printCost ?? item.params.printCost);
    if (Number.isFinite(rawPrintCost) && rawPrintCost > 0 && rawPrintCost <= baseTotal + 0.01) {
      const clampedPrint = Math.min(rawPrintCost, baseTotal);
      return round2(baseTotal - clampedPrint + clampedPrint / multiplier);
    }
  }
  if (multiplier < 1) {
    return round2(baseTotal / multiplier);
  }
  return baseTotal;
}

export function calculateOrderLegalDiscounts(
  input: CalculateOrderDiscountsInput,
): OrderDiscountBreakdown {
  const referenceDate = input.referenceDate ?? new Date();
  const activeProfile = isProfileEffective(input.profile, referenceDate) ? input.profile : null;

  const excludeUrgent = activeProfile ? activeProfile.excludeUrgent : true;
  const excludeDesign = activeProfile ? activeProfile.excludeDesign : true;
  const stackingMode: StackingMode = activeProfile?.stackingMode ?? input.settings.stackingMode;

  const profileCap =
    activeProfile?.maxTotalDiscountPercent != null && Number.isFinite(activeProfile.maxTotalDiscountPercent)
      ? Math.max(0, activeProfile.maxTotalDiscountPercent)
      : input.settings.maxDiscountPercent;
  const maxDiscountCapPercent = round2(Math.min(input.settings.maxDiscountPercent, profileCap));

  const minMarkupPercent =
    activeProfile?.minMarkupPercent != null && Number.isFinite(activeProfile.minMarkupPercent)
      ? Math.max(0, activeProfile.minMarkupPercent)
      : Math.max(0, input.settings.minMarkupPercent);
  const marginMode = activeProfile?.marginMode ?? input.settings.marginMode;

  // Шаг A: проверяем применимость каждой позиции
  const itemEligibility = input.items.map((item) => {
    const priceTypeKey = extractItemPriceTypeKey(item);
    const priceType = getPriceTypeInfo(priceTypeKey, input.priceTypesByKey);
    const designOnly = isDesignOnlyItem({
      orderId: 0,
      price: item.baseUnitPrice,
      quantity: item.quantity,
      params: item.params,
      type: item.type,
    });

    if (excludeDesign && designOnly) {
      return { item, priceType, eligible: false as const, skipReason: 'excluded_design' as const };
    }
    if (excludeUrgent && priceType.isUrgent) {
      return { item, priceType, eligible: false as const, skipReason: 'excluded_urgent' as const };
    }
    if (priceType.legalDiscountPolicy === 'forbidden') {
      return { item, priceType, eligible: false as const, skipReason: 'policy_forbidden' as const };
    }
    return { item, priceType, eligible: true as const, skipReason: null };
  });

  const totalBaseSubtotal = round2(
    input.items.reduce((sum, item) => sum + Math.max(0, item.baseTotalCost), 0),
  );
  const eligibleBaseSubtotal = round2(
    itemEligibility
      .filter((entry) => entry.eligible)
      .reduce((sum, entry) => sum + Math.max(0, entry.item.baseTotalCost), 0),
  );

  // Шаг B: собираем кандидатов скидки уровня заказа
  const candidates: DiscountCandidate[] = [];
  if (activeProfile) {
    candidates.push({
      kind: 'profile_base',
      label: activeProfile.contractNumber
        ? `Договор №${activeProfile.contractNumber}`
        : 'Индивидуальный профиль юрлица',
      percent: round2(Math.max(0, activeProfile.baseDiscountPercent)),
      applied: false,
      meta: { profileId: activeProfile.id },
    });
  }

  if (isScaleEffective(input.orderAmountScale, referenceDate) && input.orderAmountScale) {
    const tier = findMatchingTier(input.orderAmountScale.tiers, eligibleBaseSubtotal);
    if (tier && tier.discountPercent > 0) {
      candidates.push({
        kind: 'order_amount_scale',
        label: tier.label || `Шкала суммы заказа: ${input.orderAmountScale.name}`,
        percent: round2(Math.max(0, tier.discountPercent)),
        applied: false,
        meta: {
          scaleId: input.orderAmountScale.id,
          scaleName: input.orderAmountScale.name,
          eligibleBaseSubtotal,
          minThreshold: tier.minThreshold,
        },
      });
    }
  }

  if (
    isScaleEffective(input.turnoverScale, referenceDate) &&
    input.turnoverScale &&
    input.turnoverSnapshot
  ) {
    const tier = findMatchingTier(input.turnoverScale.tiers, input.turnoverSnapshot.effectiveTurnover);
    if (tier && tier.discountPercent > 0) {
      candidates.push({
        kind: 'cumulative_turnover_scale',
        label: tier.label || `Накопительная шкала: ${input.turnoverScale.name}`,
        percent: round2(Math.max(0, tier.discountPercent)),
        applied: false,
        meta: {
          scaleId: input.turnoverScale.id,
          scaleName: input.turnoverScale.name,
          effectiveTurnover: input.turnoverSnapshot.effectiveTurnover,
          periodKind: input.turnoverSnapshot.periodKind,
          minThreshold: tier.minThreshold,
        },
      });
    }
  }

  // Шаг C: совмещаем кандидатов
  const combined = combineDiscountCandidates(candidates, stackingMode, maxDiscountCapPercent);
  const chosenOrderDiscountPercent = combined.percent;
  for (const candidate of candidates) {
    candidate.applied = combined.appliedKinds.has(candidate.kind);
  }

  // Шаг D & E: применяем к каждой позиции + Margin Guard
  let hasMarginClamp = false;
  let hasMarginWarning = false;
  let requiresApproval = false;

  const itemBreakdowns: OrderDiscountBreakdownItem[] = itemEligibility.map(({ item, priceType, eligible, skipReason }) => {
    const baseTotalCost = round2(Math.max(0, item.baseTotalCost));
    const directCost =
      item.directCost != null && Number.isFinite(item.directCost) && item.directCost > 0
        ? round4(item.directCost)
        : null;
    const minAllowedPrice =
      directCost != null ? round2(directCost * (1 + minMarkupPercent / 100)) : null;

    if (!eligible || skipReason) {
      return {
        itemId: item.id,
        applied: false,
        requestedPercent: 0,
        effectivePercent: 0,
        discountAmount: 0,
        baseTotalCost,
        finalTotalCost: baseTotalCost,
        priceTypeKey: priceType.key,
        policy: priceType.legalDiscountPolicy,
        reason: skipReason ?? 'no_discount',
        directCost,
        minAllowedPrice,
        marginClamped: false,
        marginWarning: false,
        requiresApproval: false,
      };
    }

    if (chosenOrderDiscountPercent <= 0 || baseTotalCost <= 0) {
      return {
        itemId: item.id,
        applied: false,
        requestedPercent: chosenOrderDiscountPercent,
        effectivePercent: 0,
        discountAmount: 0,
        baseTotalCost,
        finalTotalCost: baseTotalCost,
        priceTypeKey: priceType.key,
        policy: priceType.legalDiscountPolicy,
        reason: 'no_discount',
        directCost,
        minAllowedPrice,
        marginClamped: false,
        marginWarning: false,
        requiresApproval: false,
      };
    }

    let candidateFinal = baseTotalCost;
    let reason: ItemDiscountReason = 'applied';

    if (priceType.legalDiscountPolicy === 'best_of') {
      const standardTotal = estimateStandardTotalCost(item, priceType);
      const standardDiscounted = round2(standardTotal * (1 - chosenOrderDiscountPercent / 100));
      if (baseTotalCost <= standardDiscounted) {
        return {
          itemId: item.id,
          applied: false,
          requestedPercent: chosenOrderDiscountPercent,
          effectivePercent: 0,
          discountAmount: 0,
          baseTotalCost,
          finalTotalCost: baseTotalCost,
          priceTypeKey: priceType.key,
          policy: priceType.legalDiscountPolicy,
          reason: 'best_of_kept_price_type',
          directCost,
          minAllowedPrice,
          marginClamped: false,
          marginWarning: false,
          requiresApproval: false,
        };
      }
      candidateFinal = standardDiscounted;
      reason = 'best_of_legal_discount_won';
    } else {
      candidateFinal = round2(baseTotalCost * (1 - chosenOrderDiscountPercent / 100));
      reason = 'applied';
    }

    let finalTotalCost = candidateFinal;
    let marginClamped = false;
    let marginWarning = false;
    let itemRequiresApproval = false;

    if (candidateFinal < baseTotalCost && minAllowedPrice != null && candidateFinal < minAllowedPrice) {
      const floor = Math.min(baseTotalCost, minAllowedPrice);
      if (marginMode === 'clamp') {
        finalTotalCost = floor;
        marginClamped = true;
        hasMarginClamp = true;
      } else if (marginMode === 'require_approval') {
        finalTotalCost = floor;
        marginClamped = true;
        marginWarning = true;
        itemRequiresApproval = true;
        hasMarginClamp = true;
        hasMarginWarning = true;
        requiresApproval = true;
      } else {
        // warn_only
        finalTotalCost = candidateFinal;
        marginWarning = true;
        hasMarginWarning = true;
      }
    }

    const discountAmount = round2(Math.max(0, baseTotalCost - finalTotalCost));
    const effectivePercent =
      baseTotalCost > 0 ? round2((discountAmount / baseTotalCost) * 100) : 0;

    return {
      itemId: item.id,
      applied: discountAmount > 0,
      requestedPercent: chosenOrderDiscountPercent,
      effectivePercent,
      discountAmount,
      baseTotalCost,
      finalTotalCost: round2(baseTotalCost - discountAmount),
      priceTypeKey: priceType.key,
      policy: priceType.legalDiscountPolicy,
      reason: discountAmount > 0 ? reason : 'no_discount',
      directCost,
      minAllowedPrice,
      marginClamped,
      marginWarning,
      requiresApproval: itemRequiresApproval,
    };
  });

  const totalFinalSubtotal = round2(
    itemBreakdowns.reduce((sum, item) => sum + item.finalTotalCost, 0),
  );
  const totalDiscountAmount = round2(Math.max(0, totalBaseSubtotal - totalFinalSubtotal));
  const effectiveOrderPercent =
    totalBaseSubtotal > 0 ? round2((totalDiscountAmount / totalBaseSubtotal) * 100) : 0;

  return {
    version: 1,
    calculatedAt: referenceDate.toISOString(),
    source: totalDiscountAmount > 0 ? 'auto_legal' : 'none',
    customerId: input.customerId,
    legalGroupId: input.legalGroupId,
    profileId: activeProfile?.id ?? null,
    contractNumber: activeProfile?.contractNumber ?? null,
    stackingMode,
    maxDiscountCapPercent,
    minMarkupPercent,
    marginMode,
    candidates,
    chosenOrderDiscountPercent,
    eligibleBaseSubtotal,
    totalBaseSubtotal,
    totalFinalSubtotal,
    totalDiscountAmount,
    effectiveOrderPercent,
    requiresApproval,
    hasMarginClamp,
    hasMarginWarning,
    turnoverSnapshot: input.turnoverSnapshot,
    items: itemBreakdowns,
  };
}
