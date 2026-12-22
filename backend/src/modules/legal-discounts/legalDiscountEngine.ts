import { isDesignOnlyItem } from '../../services/tnDocumentRows';
import { defaultLegalDiscountPolicyForKey } from '../pricing/repositories/priceTypeRepository';
import {
  CalculateOrderDiscountsInput,
  DateRange,
  DiscountCandidate,
  EngineOrderItemInput,
  EnginePriceTypeInfo,
  ItemDiscountReason,
  LegalContractPriceRule,
  LegalDiscountProfile,
  LegalDiscountScale,
  LegalDiscountScaleTier,
  LegalPromoRule,
  OrderDiscountBreakdown,
  OrderDiscountBreakdownItem,
  PromoStackingMode,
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

const SCOPE_SPECIFICITY: Record<LegalContractPriceRule['scopeType'], number> = {
  product_subtype: 4,
  product: 3,
  service: 2,
  category: 1,
};

export function findMatchingContractRule(
  rules: LegalContractPriceRule[] | undefined,
  item: EngineOrderItemInput,
): LegalContractPriceRule | null {
  if (!rules || rules.length === 0) return null;
  const qty = Math.max(1, Number(item.quantity) || 1);
  const subtype = item.subtypeKey ? String(item.subtypeKey).trim().toLowerCase() : null;

  const matched = rules.filter((rule) => {
    if (!rule.isActive) return false;
    if (rule.minQuantity != null && qty < rule.minQuantity) return false;
    if (rule.maxQuantity != null && qty > rule.maxQuantity) return false;
    if (rule.scopeType === 'product_subtype') {
      if (item.productId == null || Number(item.productId) !== rule.scopeId) return false;
      const ruleSub = rule.subtypeKey ? String(rule.subtypeKey).trim().toLowerCase() : null;
      return Boolean(ruleSub && subtype && ruleSub === subtype);
    }
    if (rule.scopeType === 'product') {
      return item.productId != null && Number(item.productId) === rule.scopeId;
    }
    if (rule.scopeType === 'service') {
      return item.serviceId != null && Number(item.serviceId) === rule.scopeId;
    }
    if (rule.scopeType === 'category') {
      return item.categoryId != null && Number(item.categoryId) === rule.scopeId;
    }
    return false;
  });

  if (matched.length === 0) return null;
  matched.sort((a, b) => {
    const specDiff = SCOPE_SPECIFICITY[b.scopeType] - SCOPE_SPECIFICITY[a.scopeType];
    if (specDiff !== 0) return specDiff;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.id - a.id;
  });
  return matched[0];
}

function isPromoEffective(promo: LegalPromoRule, referenceDate: Date): boolean {
  if (!promo.isActive) return false;
  if (promo.maxUses != null && promo.usesCount >= promo.maxUses) return false;
  return isDateWithinWindow(referenceDate, promo.validFrom, promo.validTo);
}

function matchesCustomerFilter(
  promo: LegalPromoRule,
  customerId: number | null,
  legalGroupId: number | null,
): boolean {
  const cIds = promo.conditions?.customerIds;
  const gIds = promo.conditions?.legalGroupIds;
  if (Array.isArray(cIds) && cIds.length > 0) {
    if (customerId == null || !cIds.includes(customerId)) return false;
  }
  if (Array.isArray(gIds) && gIds.length > 0) {
    if (legalGroupId == null || !gIds.includes(legalGroupId)) return false;
  }
  return true;
}

function applyPercentWithMode(
  currentPercent: number,
  addPercent: number,
  mode: PromoStackingMode,
  capPercent: number,
): number {
  const cap = Math.max(0, capPercent);
  const cur = Math.max(0, currentPercent);
  const add = Math.max(0, addPercent);
  if (add <= 0) return round2(Math.min(cap, cur));
  if (mode === 'exclusive') return round2(Math.min(cap, add));
  if (mode === 'additive_on_top') return round2(Math.min(cap, cur + add));
  if (mode === 'cascade') {
    const raw = (1 - (1 - cur / 100) * (1 - add / 100)) * 100;
    return round2(Math.min(cap, Math.max(0, raw)));
  }
  return round2(Math.min(cap, Math.max(cur, add)));
}

function applyMarginGuard(args: {
  baseTotalCost: number;
  candidateFinal: number;
  minAllowedPrice: number | null;
  marginMode: 'clamp' | 'require_approval' | 'warn_only';
}): {
  finalTotalCost: number;
  marginClamped: boolean;
  marginWarning: boolean;
  requiresApproval: boolean;
} {
  let finalTotalCost = args.candidateFinal;
  let marginClamped = false;
  let marginWarning = false;
  let requiresApproval = false;

  if (
    args.candidateFinal < args.baseTotalCost &&
    args.minAllowedPrice != null &&
    args.candidateFinal < args.minAllowedPrice
  ) {
    const floor = Math.min(args.baseTotalCost, args.minAllowedPrice);
    if (args.marginMode === 'clamp') {
      finalTotalCost = floor;
      marginClamped = true;
    } else if (args.marginMode === 'require_approval') {
      finalTotalCost = floor;
      marginClamped = true;
      marginWarning = true;
      requiresApproval = true;
    } else {
      finalTotalCost = args.candidateFinal;
      marginWarning = true;
    }
  }
  return { finalTotalCost, marginClamped, marginWarning, requiresApproval };
}

export function calculateOrderLegalDiscounts(
  input: CalculateOrderDiscountsInput,
): OrderDiscountBreakdown {
  const referenceDate = input.referenceDate ?? new Date();
  const activeProfile = isProfileEffective(input.profile, referenceDate) ? input.profile : null;
  const contractRules = activeProfile ? (input.contractRules ?? []) : [];
  const promoRules = (input.promoRules ?? []).filter(
    (p) =>
      isPromoEffective(p, referenceDate) &&
      matchesCustomerFilter(p, input.customerId, input.legalGroupId),
  );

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

  // Шаг A: проверяем применимость каждой позиции + матчинг спецправила договора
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
    const contractRule = findMatchingContractRule(contractRules, item);

    if (contractRule?.ruleKind === 'exclude') {
      return {
        item,
        priceType,
        contractRule,
        eligible: false as const,
        skipReason: 'contract_rule_excluded' as const,
      };
    }
    if (excludeDesign && designOnly) {
      return { item, priceType, contractRule, eligible: false as const, skipReason: 'excluded_design' as const };
    }
    if (excludeUrgent && priceType.isUrgent) {
      return { item, priceType, contractRule, eligible: false as const, skipReason: 'excluded_urgent' as const };
    }
    if (priceType.legalDiscountPolicy === 'forbidden') {
      return { item, priceType, contractRule, eligible: false as const, skipReason: 'policy_forbidden' as const };
    }
    return { item, priceType, contractRule, eligible: true as const, skipReason: null };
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

  // Условные и акционные правила уровня заказа (если договор не exclusive)
  const additivePromos: LegalPromoRule[] = [];
  const orderCtx = input.orderContext ?? {};
  if (stackingMode !== 'exclusive') {
    for (const promo of promoRules) {
      if (promo.ruleType === 'item_volume') continue;
      if (promo.discountPercent <= 0) continue;
      const cond = promo.conditions ?? {};
      let matched = false;
      if (promo.ruleType === 'prepayment') {
        if (cond.minPrepaymentPercent != null) {
          matched = (orderCtx.prepaymentPercent ?? 0) >= cond.minPrepaymentPercent;
        } else {
          matched = Boolean(orderCtx.isPaid);
        }
      } else if (promo.ruleType === 'promo_period') {
        matched = eligibleBaseSubtotal >= (cond.minOrderSubtotal ?? 0);
      } else if (promo.ruleType === 'first_legal_order') {
        matched = Boolean(orderCtx.isFirstLegalOrder) && eligibleBaseSubtotal >= (cond.minOrderSubtotal ?? 0);
      }
      if (!matched) continue;

      if (promo.stackingMode === 'additive_on_top') {
        additivePromos.push(promo);
      } else {
        candidates.push({
          kind: 'promo_rule',
          label: `Акция: ${promo.name}`,
          percent: round2(Math.max(0, promo.discountPercent)),
          applied: false,
          meta: { promoId: promo.id, ruleType: promo.ruleType, stackingMode: promo.stackingMode },
        });
      }
    }
  }

  // Шаг C: совмещаем кандидатов + additive_on_top акции с потолком
  const combined = combineDiscountCandidates(candidates, stackingMode, maxDiscountCapPercent);
  let chosenOrderDiscountPercent = combined.percent;
  for (const candidate of candidates) {
    candidate.applied = combined.appliedKinds.has(candidate.kind);
  }
  for (const promo of additivePromos) {
    chosenOrderDiscountPercent = round2(
      Math.min(maxDiscountCapPercent, chosenOrderDiscountPercent + promo.discountPercent),
    );
    candidates.push({
      kind: 'promo_rule',
      label: `Акция (+): ${promo.name}`,
      percent: round2(Math.max(0, promo.discountPercent)),
      applied: true,
      meta: { promoId: promo.id, ruleType: promo.ruleType, stackingMode: 'additive_on_top' },
    });
  }

  const itemVolumePromos =
    stackingMode === 'exclusive'
      ? []
      : promoRules.filter((p) => p.ruleType === 'item_volume' && p.discountPercent > 0);

  // Шаг D & E: применяем к каждой позиции + спецпрайсы + item_volume + Margin Guard
  let hasMarginClamp = false;
  let hasMarginWarning = false;
  let requiresApproval = false;

  const itemBreakdowns: OrderDiscountBreakdownItem[] = itemEligibility.map(
    ({ item, priceType, contractRule, eligible, skipReason }) => {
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
          contractRuleId: contractRule?.id ?? null,
          promoRuleIds: [],
        };
      }

      const appliedPromoIds: number[] = [];
      let candidateFinal = baseTotalCost;
      let requestedPercent = chosenOrderDiscountPercent;
      let reason: ItemDiscountReason = 'no_discount';
      let isFixedOverride = false;

      if (contractRule?.ruleKind === 'fixed_unit_price' && contractRule.value != null && contractRule.value >= 0) {
        isFixedOverride = true;
        candidateFinal = Math.min(baseTotalCost, round2(contractRule.value * Math.max(1, item.quantity)));
        requestedPercent =
          baseTotalCost > 0 ? round2(((baseTotalCost - candidateFinal) / baseTotalCost) * 100) : 0;
        reason = 'contract_fixed_price';
      } else if (contractRule?.ruleKind === 'price_type_override' && contractRule.priceTypeKey) {
        isFixedOverride = true;
        const overrideInfo = getPriceTypeInfo(contractRule.priceTypeKey, input.priceTypesByKey);
        const standardTotal = estimateStandardTotalCost(item, priceType);
        let overrideTotal = standardTotal;
        if (overrideInfo.applyTarget === 'print_only') {
          const bd = readRecord(item.params.pricingBreakdown);
          const rawPrintCost = Number(bd.printCost ?? item.params.printCost);
          if (Number.isFinite(rawPrintCost) && rawPrintCost > 0 && rawPrintCost <= baseTotalCost + 0.01) {
            const basePrint =
              priceType.multiplier > 0 ? rawPrintCost / priceType.multiplier : rawPrintCost;
            overrideTotal = round2(standardTotal - basePrint + basePrint * overrideInfo.multiplier);
          } else {
            overrideTotal = round2(standardTotal * overrideInfo.multiplier);
          }
        } else {
          overrideTotal = round2(standardTotal * overrideInfo.multiplier);
        }
        candidateFinal = Math.min(baseTotalCost, Math.max(0, overrideTotal));
        requestedPercent =
          baseTotalCost > 0 ? round2(((baseTotalCost - candidateFinal) / baseTotalCost) * 100) : 0;
        reason = 'contract_price_type_override';
      } else {
        let itemPercent = chosenOrderDiscountPercent;
        if (contractRule?.ruleKind === 'percent_discount' && contractRule.value != null) {
          const rulePct = Math.max(0, contractRule.value);
          if (contractRule.stackable) {
            itemPercent = applyPercentWithMode(
              itemPercent,
              rulePct,
              stackingMode === 'cascade' ? 'cascade' : 'max',
              maxDiscountCapPercent,
            );
          } else {
            itemPercent = round2(Math.min(maxDiscountCapPercent, rulePct));
          }
          reason = 'contract_rule_percent';
        }

        // Позиционные акции item_volume
        for (const promo of itemVolumePromos) {
          const cond = promo.conditions ?? {};
          if (cond.minQuantity != null && item.quantity < cond.minQuantity) continue;
          if (cond.minItemSubtotal != null && baseTotalCost < cond.minItemSubtotal) continue;
          if (Array.isArray(cond.productIds) && cond.productIds.length > 0) {
            if (item.productId == null || !cond.productIds.includes(Number(item.productId))) continue;
          }
          if (Array.isArray(cond.categoryIds) && cond.categoryIds.length > 0) {
            if (item.categoryId == null || !cond.categoryIds.includes(Number(item.categoryId))) continue;
          }
          const nextPercent = applyPercentWithMode(
            itemPercent,
            promo.discountPercent,
            promo.stackingMode,
            maxDiscountCapPercent,
          );
          if (nextPercent > itemPercent || promo.stackingMode === 'exclusive') {
            itemPercent = nextPercent;
            appliedPromoIds.push(promo.id);
            if (reason === 'no_discount') reason = 'item_volume_promo';
          }
        }

        requestedPercent = itemPercent;
        if (itemPercent <= 0 || baseTotalCost <= 0) {
          return {
            itemId: item.id,
            applied: false,
            requestedPercent: itemPercent,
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
            contractRuleId: contractRule?.id ?? null,
            promoRuleIds: [],
          };
        }

        if (priceType.legalDiscountPolicy === 'best_of' && contractRule?.ruleKind !== 'percent_discount') {
          const standardTotal = estimateStandardTotalCost(item, priceType);
          const standardDiscounted = round2(standardTotal * (1 - itemPercent / 100));
          if (baseTotalCost <= standardDiscounted) {
            return {
              itemId: item.id,
              applied: false,
              requestedPercent: itemPercent,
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
              contractRuleId: contractRule?.id ?? null,
              promoRuleIds: [],
            };
          }
          candidateFinal = standardDiscounted;
          reason = 'best_of_legal_discount_won';
        } else {
          candidateFinal = round2(baseTotalCost * (1 - itemPercent / 100));
          if (reason === 'no_discount') reason = 'applied';
        }
      }

      // Margin Guard ВСЕГДА выполняется последним слоем!
      const guard = applyMarginGuard({
        baseTotalCost,
        candidateFinal,
        minAllowedPrice,
        marginMode,
      });
      if (guard.marginClamped) hasMarginClamp = true;
      if (guard.marginWarning) hasMarginWarning = true;
      if (guard.requiresApproval) requiresApproval = true;

      const discountAmount = round2(Math.max(0, baseTotalCost - guard.finalTotalCost));
      const effectivePercent =
        baseTotalCost > 0 ? round2((discountAmount / baseTotalCost) * 100) : 0;

      return {
        itemId: item.id,
        applied: discountAmount > 0,
        requestedPercent,
        effectivePercent,
        discountAmount,
        baseTotalCost,
        finalTotalCost: round2(baseTotalCost - discountAmount),
        priceTypeKey: priceType.key,
        policy: priceType.legalDiscountPolicy,
        reason: discountAmount > 0 ? reason : isFixedOverride ? 'no_discount' : 'no_discount',
        directCost,
        minAllowedPrice,
        marginClamped: guard.marginClamped,
        marginWarning: guard.marginWarning,
        requiresApproval: guard.requiresApproval,
        contractRuleId: contractRule?.id ?? null,
        promoRuleIds: appliedPromoIds,
      };
    },
  );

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
