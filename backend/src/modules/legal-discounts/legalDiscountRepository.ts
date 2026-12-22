import { Database } from 'sqlite';
import {
  isDateWithinWindow,
  resolvePeriodDateRanges,
  sortTiers,
} from './legalDiscountEngine';
import {
  LegalCustomerGroup,
  LegalDiscountGlobalSettings,
  LegalDiscountProfile,
  LegalDiscountProfileStatus,
  LegalDiscountScale,
  LegalDiscountScaleTier,
  MarginGuardMode,
  ScaleType,
  StackingMode,
  TurnoverBasis,
  TurnoverPeriodKind,
  TurnoverSnapshot,
} from './types';
import { sqlOrderTotalAfterDiscount } from '../../utils/orderAmountsSql';

const VALID_STACKING_MODES = new Set<StackingMode>(['max', 'cascade', 'exclusive']);
const VALID_MARGIN_MODES = new Set<MarginGuardMode>(['clamp', 'require_approval', 'warn_only']);
const VALID_SCALE_TYPES = new Set<ScaleType>(['order_amount', 'cumulative_turnover']);
const VALID_PERIOD_KINDS = new Set<TurnoverPeriodKind>([
  'calendar_month',
  'calendar_quarter',
  'rolling_30d',
  'rolling_90d',
  'year',
  'all_time',
]);
const VALID_TURNOVER_BASES = new Set<TurnoverBasis>([
  'completed_or_paid',
  'non_cancelled_orders',
  'completed_orders',
  'paid_orders',
]);
const VALID_PROFILE_STATUSES = new Set<LegalDiscountProfileStatus>([
  'draft',
  'active',
  'suspended',
  'expired',
]);

export const DEFAULT_GLOBAL_SETTINGS: LegalDiscountGlobalSettings = {
  stackingMode: 'max',
  maxDiscountPercent: 25,
  minMarkupPercent: 30,
  marginMode: 'clamp',
};

const SETTINGS_KEYS = {
  stackingMode: 'legal_discount_stacking_mode',
  maxDiscountPercent: 'legal_discount_max_percent',
  minMarkupPercent: 'legal_discount_min_markup_percent',
  marginMode: 'legal_discount_margin_mode',
} as const;

const tableExistsCache = new WeakMap<object, Map<string, boolean>>();
const tableColumnsCache = new WeakMap<object, Map<string, Set<string>>>();

export async function dbTableExists(db: Database, tableName: string): Promise<boolean> {
  let byTable = tableExistsCache.get(db);
  if (!byTable) {
    byTable = new Map();
    tableExistsCache.set(db, byTable);
  }
  const cached = byTable.get(tableName);
  if (cached === true) return true;
  const row = await db.get<{ name?: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    tableName,
  );
  const exists = Boolean(row?.name);
  if (exists) byTable.set(tableName, true);
  return exists;
}

export async function dbTableColumns(db: Database, tableName: string): Promise<Set<string>> {
  let byTable = tableColumnsCache.get(db);
  if (!byTable) {
    byTable = new Map();
    tableColumnsCache.set(db, byTable);
  }
  const cached = byTable.get(tableName);
  if (cached) return cached;
  const exists = await dbTableExists(db, tableName);
  if (!exists) return new Set();
  const rows = await db.all<Array<{ name: string }>>(`PRAGMA table_info(${tableName})`);
  const cols = new Set((rows || []).map((r) => r.name));
  byTable.set(tableName, cols);
  return cols;
}

export function clearLegalDiscountSchemaCache(db: Database): void {
  tableExistsCache.delete(db);
  tableColumnsCache.delete(db);
}

export async function isLegalDiscountsReady(db: Database): Promise<boolean> {
  const [hasGroups, hasScales, hasTiers, hasProfiles] = await Promise.all([
    dbTableExists(db, 'legal_customer_groups'),
    dbTableExists(db, 'legal_discount_scales'),
    dbTableExists(db, 'legal_discount_scale_tiers'),
    dbTableExists(db, 'legal_discount_profiles'),
  ]);
  return hasGroups && hasScales && hasTiers && hasProfiles;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toBool(v: unknown, fallback = false): boolean {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  return Number(v) !== 0 && String(v).toLowerCase() !== 'false';
}

function toNumOrNull(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toStrOrNull(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function mapGroupRow(row: Record<string, unknown>): LegalCustomerGroup {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    notes: toStrOrNull(row.notes),
    aggregateTurnover: toBool(row.aggregate_turnover, true),
    memberCount: row.member_count != null ? Number(row.member_count) : undefined,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapTierRow(row: Record<string, unknown>): LegalDiscountScaleTier {
  return {
    id: Number(row.id),
    scaleId: Number(row.scale_id),
    minThreshold: Number(row.min_threshold ?? 0),
    maxThreshold: toNumOrNull(row.max_threshold),
    discountPercent: Number(row.discount_percent ?? 0),
    label: toStrOrNull(row.label),
    sortOrder: Number(row.sort_order ?? 0),
  };
}

function mapScaleRow(
  row: Record<string, unknown>,
  tiers: LegalDiscountScaleTier[],
): LegalDiscountScale {
  const scaleType = String(row.scale_type ?? 'order_amount') as ScaleType;
  const periodKind = String(row.period_kind ?? 'calendar_quarter') as TurnoverPeriodKind;
  const turnoverBasis = String(row.turnover_basis ?? 'completed_or_paid') as TurnoverBasis;
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    scaleType: VALID_SCALE_TYPES.has(scaleType) ? scaleType : 'order_amount',
    periodKind: VALID_PERIOD_KINDS.has(periodKind) ? periodKind : 'calendar_quarter',
    holdPreviousPeriod: toBool(row.hold_previous_period, true),
    turnoverBasis: VALID_TURNOVER_BASES.has(turnoverBasis) ? turnoverBasis : 'completed_or_paid',
    isDefault: toBool(row.is_default, false),
    isActive: toBool(row.is_active, false),
    validFrom: toStrOrNull(row.valid_from),
    validTo: toStrOrNull(row.valid_to),
    notes: toStrOrNull(row.notes),
    tiers: sortTiers(tiers),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapProfileRow(row: Record<string, unknown>): LegalDiscountProfile {
  const status = String(row.status ?? 'active') as LegalDiscountProfileStatus;
  const stackingMode = String(row.stacking_mode ?? 'max') as StackingMode;
  const rawMarginMode = toStrOrNull(row.margin_mode) as MarginGuardMode | null;
  return {
    id: Number(row.id),
    customerId: toNumOrNull(row.customer_id),
    legalGroupId: toNumOrNull(row.legal_group_id),
    contractNumber: toStrOrNull(row.contract_number),
    contractDate: toStrOrNull(row.contract_date),
    validFrom: toStrOrNull(row.valid_from),
    validTo: toStrOrNull(row.valid_to),
    status: VALID_PROFILE_STATUSES.has(status) ? status : 'active',
    baseDiscountPercent: Number(row.base_discount_percent ?? 0),
    priceTypeKey: toStrOrNull(row.price_type_key),
    turnoverScaleId: toNumOrNull(row.turnover_scale_id),
    orderAmountScaleId: toNumOrNull(row.order_amount_scale_id),
    stackingMode: VALID_STACKING_MODES.has(stackingMode) ? stackingMode : 'max',
    maxTotalDiscountPercent: toNumOrNull(row.max_total_discount_percent),
    excludeUrgent: toBool(row.exclude_urgent, true),
    excludeDesign: toBool(row.exclude_design, true),
    allowBonuses: toBool(row.allow_bonuses, false),
    marginMode: rawMarginMode && VALID_MARGIN_MODES.has(rawMarginMode) ? rawMarginMode : null,
    minMarkupPercent: toNumOrNull(row.min_markup_percent),
    notes: toStrOrNull(row.notes),
    createdBy: toNumOrNull(row.created_by),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

export const LegalDiscountRepository = {
  // ===== Global Settings =====
  async getGlobalSettings(db: Database): Promise<LegalDiscountGlobalSettings> {
    if (!(await dbTableExists(db, 'crm_settings'))) {
      return { ...DEFAULT_GLOBAL_SETTINGS };
    }
    const keys = Object.values(SETTINGS_KEYS);
    const rows = await db.all<Array<{ setting_key: string; setting_value: string }>>(
      `SELECT setting_key, setting_value FROM crm_settings WHERE setting_key IN (${keys.map(() => '?').join(',')})`,
      keys,
    );
    const map = new Map((rows || []).map((r) => [r.setting_key, r.setting_value]));

    const rawStack = String(map.get(SETTINGS_KEYS.stackingMode) ?? '').trim() as StackingMode;
    const rawMargin = String(map.get(SETTINGS_KEYS.marginMode) ?? '').trim() as MarginGuardMode;
    const rawMax = Number(map.get(SETTINGS_KEYS.maxDiscountPercent));
    const rawMarkup = Number(map.get(SETTINGS_KEYS.minMarkupPercent));

    return {
      stackingMode: VALID_STACKING_MODES.has(rawStack)
        ? rawStack
        : DEFAULT_GLOBAL_SETTINGS.stackingMode,
      maxDiscountPercent:
        Number.isFinite(rawMax) && rawMax >= 0 && rawMax <= 100
          ? rawMax
          : DEFAULT_GLOBAL_SETTINGS.maxDiscountPercent,
      minMarkupPercent:
        Number.isFinite(rawMarkup) && rawMarkup >= 0 && rawMarkup <= 500
          ? rawMarkup
          : DEFAULT_GLOBAL_SETTINGS.minMarkupPercent,
      marginMode: VALID_MARGIN_MODES.has(rawMargin)
        ? rawMargin
        : DEFAULT_GLOBAL_SETTINGS.marginMode,
    };
  },

  async updateGlobalSettings(
    db: Database,
    patch: Partial<LegalDiscountGlobalSettings>,
  ): Promise<LegalDiscountGlobalSettings> {
    if (!(await dbTableExists(db, 'crm_settings'))) {
      throw new Error('Таблица crm_settings не найдена');
    }
    const entries: Array<[string, string]> = [];
    if (patch.stackingMode !== undefined) {
      if (!VALID_STACKING_MODES.has(patch.stackingMode)) {
        throw new Error('Некорректный stackingMode (max | cascade | exclusive)');
      }
      entries.push([SETTINGS_KEYS.stackingMode, patch.stackingMode]);
    }
    if (patch.maxDiscountPercent !== undefined) {
      const n = Number(patch.maxDiscountPercent);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        throw new Error('maxDiscountPercent должен быть от 0 до 100');
      }
      entries.push([SETTINGS_KEYS.maxDiscountPercent, String(round2(n))]);
    }
    if (patch.minMarkupPercent !== undefined) {
      const n = Number(patch.minMarkupPercent);
      if (!Number.isFinite(n) || n < 0 || n > 500) {
        throw new Error('minMarkupPercent должен быть от 0 до 500');
      }
      entries.push([SETTINGS_KEYS.minMarkupPercent, String(round2(n))]);
    }
    if (patch.marginMode !== undefined) {
      if (!VALID_MARGIN_MODES.has(patch.marginMode)) {
        throw new Error('Некорректный marginMode (clamp | require_approval | warn_only)');
      }
      entries.push([SETTINGS_KEYS.marginMode, patch.marginMode]);
    }
    for (const [key, value] of entries) {
      await db.run(
        `INSERT INTO crm_settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(setting_key) DO UPDATE SET
           setting_value = excluded.setting_value,
           updated_at = datetime('now')`,
        key,
        value,
      );
    }
    return this.getGlobalSettings(db);
  },

  // ===== Legal Customer Groups (Holdings) =====
  async listGroups(db: Database): Promise<LegalCustomerGroup[]> {
    const customerCols = await dbTableColumns(db, 'customers');
    const hasLegalGroupCol = customerCols.has('legal_group_id');
    const rows = await db.all<Array<Record<string, unknown>>>(
      hasLegalGroupCol
        ? `SELECT g.*, (SELECT COUNT(*) FROM customers c WHERE c.legal_group_id = g.id) AS member_count
           FROM legal_customer_groups g
           ORDER BY g.name ASC, g.id ASC`
        : `SELECT g.*, 0 AS member_count
           FROM legal_customer_groups g
           ORDER BY g.name ASC, g.id ASC`,
    );
    return (rows || []).map(mapGroupRow);
  },

  async getGroupById(db: Database, id: number): Promise<LegalCustomerGroup | null> {
    const customerCols = await dbTableColumns(db, 'customers');
    const hasLegalGroupCol = customerCols.has('legal_group_id');
    const row = await db.get<Record<string, unknown>>(
      hasLegalGroupCol
        ? `SELECT g.*, (SELECT COUNT(*) FROM customers c WHERE c.legal_group_id = g.id) AS member_count
           FROM legal_customer_groups g
           WHERE g.id = ?`
        : `SELECT g.*, 0 AS member_count FROM legal_customer_groups g WHERE g.id = ?`,
      id,
    );
    return row ? mapGroupRow(row) : null;
  },

  async createGroup(
    db: Database,
    input: { name: string; notes?: string | null; aggregateTurnover?: boolean },
  ): Promise<LegalCustomerGroup> {
    const name = String(input.name ?? '').trim();
    if (!name) throw new Error('Название группы компаний обязательно');
    const res = await db.run(
      `INSERT INTO legal_customer_groups (name, notes, aggregate_turnover, created_at, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
      name,
      toStrOrNull(input.notes),
      input.aggregateTurnover === false ? 0 : 1,
    );
    const created = await this.getGroupById(db, Number(res.lastID));
    if (!created) throw new Error('Не удалось создать группу компаний');
    return created;
  },

  async updateGroup(
    db: Database,
    id: number,
    input: { name?: string; notes?: string | null; aggregateTurnover?: boolean },
  ): Promise<LegalCustomerGroup | null> {
    const existing = await this.getGroupById(db, id);
    if (!existing) return null;
    const name = input.name !== undefined ? String(input.name).trim() : existing.name;
    if (!name) throw new Error('Название группы компаний обязательно');
    const notes = input.notes !== undefined ? toStrOrNull(input.notes) : existing.notes;
    const aggregateTurnover =
      input.aggregateTurnover !== undefined
        ? input.aggregateTurnover
          ? 1
          : 0
        : existing.aggregateTurnover
          ? 1
          : 0;
    await db.run(
      `UPDATE legal_customer_groups
       SET name = ?, notes = ?, aggregate_turnover = ?, updated_at = datetime('now')
       WHERE id = ?`,
      name,
      notes,
      aggregateTurnover,
      id,
    );
    return this.getGroupById(db, id);
  },

  async deleteGroup(db: Database, id: number): Promise<boolean> {
    const customerCols = await dbTableColumns(db, 'customers');
    if (customerCols.has('legal_group_id')) {
      await db.run('UPDATE customers SET legal_group_id = NULL WHERE legal_group_id = ?', id);
    }
    const res = await db.run('DELETE FROM legal_customer_groups WHERE id = ?', id);
    return Number(res.changes || 0) > 0;
  },

  // ===== Scales & Tiers =====
  async listScales(
    db: Database,
    filter?: { scaleType?: ScaleType; activeOnly?: boolean },
  ): Promise<LegalDiscountScale[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.scaleType) {
      where.push('scale_type = ?');
      params.push(filter.scaleType);
    }
    if (filter?.activeOnly) {
      where.push('is_active = 1');
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const scaleRows = await db.all<Array<Record<string, unknown>>>(
      `SELECT * FROM legal_discount_scales ${whereSql} ORDER BY scale_type ASC, is_default DESC, id ASC`,
      params,
    );
    if (!scaleRows || scaleRows.length === 0) return [];
    const scaleIds = scaleRows.map((r) => Number(r.id));
    const tierRows = await db.all<Array<Record<string, unknown>>>(
      `SELECT * FROM legal_discount_scale_tiers
       WHERE scale_id IN (${scaleIds.map(() => '?').join(',')})
       ORDER BY sort_order ASC, min_threshold ASC, id ASC`,
      scaleIds,
    );
    const tiersByScale = new Map<number, LegalDiscountScaleTier[]>();
    for (const tr of tierRows || []) {
      const mapped = mapTierRow(tr);
      const list = tiersByScale.get(mapped.scaleId!) ?? [];
      list.push(mapped);
      tiersByScale.set(mapped.scaleId!, list);
    }
    return scaleRows.map((r) => mapScaleRow(r, tiersByScale.get(Number(r.id)) ?? []));
  },

  async getScaleById(db: Database, id: number): Promise<LegalDiscountScale | null> {
    const row = await db.get<Record<string, unknown>>(
      'SELECT * FROM legal_discount_scales WHERE id = ?',
      id,
    );
    if (!row) return null;
    const tierRows = await db.all<Array<Record<string, unknown>>>(
      'SELECT * FROM legal_discount_scale_tiers WHERE scale_id = ? ORDER BY sort_order ASC, min_threshold ASC, id ASC',
      id,
    );
    return mapScaleRow(row, (tierRows || []).map(mapTierRow));
  },

  async getDefaultActiveScale(
    db: Database,
    scaleType: ScaleType,
    referenceDate: Date = new Date(),
  ): Promise<LegalDiscountScale | null> {
    const scales = await this.listScales(db, { scaleType, activeOnly: true });
    const defaults = scales.filter(
      (s) => s.isDefault && isDateWithinWindow(referenceDate, s.validFrom, s.validTo),
    );
    return defaults[0] ?? null;
  },

  async replaceScaleTiers(
    db: Database,
    scaleId: number,
    tiers: Array<{
      minThreshold: number;
      maxThreshold?: number | null;
      discountPercent: number;
      label?: string | null;
      sortOrder?: number;
    }>,
  ): Promise<void> {
    await db.run('DELETE FROM legal_discount_scale_tiers WHERE scale_id = ?', scaleId);
    const sorted = [...tiers].sort((a, b) => Number(a.minThreshold) - Number(b.minThreshold));
    for (let i = 0; i < sorted.length; i += 1) {
      const t = sorted[i];
      const minT = Number(t.minThreshold);
      const maxT = t.maxThreshold == null || (t.maxThreshold as unknown) === '' ? null : Number(t.maxThreshold);
      const pct = Number(t.discountPercent);
      if (!Number.isFinite(minT) || minT < 0) {
        throw new Error('Порог minThreshold должен быть числом >= 0');
      }
      if (maxT !== null && (!Number.isFinite(maxT) || maxT <= minT)) {
        throw new Error('Порог maxThreshold должен быть больше minThreshold');
      }
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new Error('discountPercent ступени должен быть от 0 до 100');
      }
      await db.run(
        `INSERT INTO legal_discount_scale_tiers (
          scale_id, min_threshold, max_threshold, discount_percent, label, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        scaleId,
        round2(minT),
        maxT !== null ? round2(maxT) : null,
        round2(pct),
        toStrOrNull(t.label),
        t.sortOrder != null ? Number(t.sortOrder) : i + 1,
      );
    }
  },

  async createScale(
    db: Database,
    input: {
      name: string;
      scaleType: ScaleType;
      periodKind?: TurnoverPeriodKind;
      holdPreviousPeriod?: boolean;
      turnoverBasis?: TurnoverBasis;
      isDefault?: boolean;
      isActive?: boolean;
      validFrom?: string | null;
      validTo?: string | null;
      notes?: string | null;
      tiers?: Array<{
        minThreshold: number;
        maxThreshold?: number | null;
        discountPercent: number;
        label?: string | null;
        sortOrder?: number;
      }>;
    },
  ): Promise<LegalDiscountScale> {
    const name = String(input.name ?? '').trim();
    if (!name) throw new Error('Название шкалы обязательно');
    if (!VALID_SCALE_TYPES.has(input.scaleType)) {
      throw new Error('Некорректный scaleType (order_amount | cumulative_turnover)');
    }
    const periodKind = input.periodKind ?? 'calendar_quarter';
    if (!VALID_PERIOD_KINDS.has(periodKind)) {
      throw new Error('Некорректный periodKind');
    }
    const turnoverBasis = input.turnoverBasis ?? 'completed_or_paid';
    if (!VALID_TURNOVER_BASES.has(turnoverBasis)) {
      throw new Error('Некорректный turnoverBasis');
    }
    const isDefault = input.isDefault ? 1 : 0;
    const isActive = input.isActive ? 1 : 0;
    if (isDefault === 1) {
      await db.run(
        'UPDATE legal_discount_scales SET is_default = 0 WHERE scale_type = ?',
        input.scaleType,
      );
    }
    const res = await db.run(
      `INSERT INTO legal_discount_scales (
        name, scale_type, period_kind, hold_previous_period, turnover_basis,
        is_default, is_active, valid_from, valid_to, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      name,
      input.scaleType,
      periodKind,
      input.holdPreviousPeriod === false ? 0 : 1,
      turnoverBasis,
      isDefault,
      isActive,
      toStrOrNull(input.validFrom),
      toStrOrNull(input.validTo),
      toStrOrNull(input.notes),
    );
    const scaleId = Number(res.lastID);
    if (Array.isArray(input.tiers)) {
      await this.replaceScaleTiers(db, scaleId, input.tiers);
    }
    const created = await this.getScaleById(db, scaleId);
    if (!created) throw new Error('Не удалось создать шкалу');
    return created;
  },

  async updateScale(
    db: Database,
    id: number,
    input: Partial<{
      name: string;
      scaleType: ScaleType;
      periodKind: TurnoverPeriodKind;
      holdPreviousPeriod: boolean;
      turnoverBasis: TurnoverBasis;
      isDefault: boolean;
      isActive: boolean;
      validFrom: string | null;
      validTo: string | null;
      notes: string | null;
      tiers: Array<{
        minThreshold: number;
        maxThreshold?: number | null;
        discountPercent: number;
        label?: string | null;
        sortOrder?: number;
      }>;
    }>,
  ): Promise<LegalDiscountScale | null> {
    const existing = await this.getScaleById(db, id);
    if (!existing) return null;
    const scaleType = input.scaleType ?? existing.scaleType;
    if (!VALID_SCALE_TYPES.has(scaleType)) {
      throw new Error('Некорректный scaleType');
    }
    const periodKind = input.periodKind ?? existing.periodKind;
    if (!VALID_PERIOD_KINDS.has(periodKind)) {
      throw new Error('Некорректный periodKind');
    }
    const turnoverBasis = input.turnoverBasis ?? existing.turnoverBasis;
    if (!VALID_TURNOVER_BASES.has(turnoverBasis)) {
      throw new Error('Некорректный turnoverBasis');
    }
    const name = input.name !== undefined ? String(input.name).trim() : existing.name;
    if (!name) throw new Error('Название шкалы обязательно');
    const isDefault = input.isDefault !== undefined ? (input.isDefault ? 1 : 0) : (existing.isDefault ? 1 : 0);
    const isActive = input.isActive !== undefined ? (input.isActive ? 1 : 0) : (existing.isActive ? 1 : 0);
    if (isDefault === 1) {
      await db.run(
        'UPDATE legal_discount_scales SET is_default = 0 WHERE scale_type = ? AND id != ?',
        scaleType,
        id,
      );
    }
    await db.run(
      `UPDATE legal_discount_scales
       SET name = ?, scale_type = ?, period_kind = ?, hold_previous_period = ?, turnover_basis = ?,
           is_default = ?, is_active = ?, valid_from = ?, valid_to = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      name,
      scaleType,
      periodKind,
      input.holdPreviousPeriod !== undefined
        ? input.holdPreviousPeriod
          ? 1
          : 0
        : existing.holdPreviousPeriod
          ? 1
          : 0,
      turnoverBasis,
      isDefault,
      isActive,
      input.validFrom !== undefined ? toStrOrNull(input.validFrom) : existing.validFrom,
      input.validTo !== undefined ? toStrOrNull(input.validTo) : existing.validTo,
      input.notes !== undefined ? toStrOrNull(input.notes) : existing.notes,
      id,
    );
    if (Array.isArray(input.tiers)) {
      await this.replaceScaleTiers(db, id, input.tiers);
    }
    return this.getScaleById(db, id);
  },

  async deleteScale(db: Database, id: number): Promise<boolean> {
    await db.run('DELETE FROM legal_discount_scale_tiers WHERE scale_id = ?', id);
    const res = await db.run('DELETE FROM legal_discount_scales WHERE id = ?', id);
    return Number(res.changes || 0) > 0;
  },

  // ===== Profiles (Contracts) =====
  async listProfiles(
    db: Database,
    filter?: { customerId?: number; legalGroupId?: number; status?: LegalDiscountProfileStatus },
  ): Promise<LegalDiscountProfile[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.customerId != null) {
      where.push('customer_id = ?');
      params.push(filter.customerId);
    }
    if (filter?.legalGroupId != null) {
      where.push('legal_group_id = ?');
      params.push(filter.legalGroupId);
    }
    if (filter?.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await db.all<Array<Record<string, unknown>>>(
      `SELECT * FROM legal_discount_profiles ${whereSql} ORDER BY id DESC`,
      params,
    );
    return (rows || []).map(mapProfileRow);
  },

  async getProfileById(db: Database, id: number): Promise<LegalDiscountProfile | null> {
    const row = await db.get<Record<string, unknown>>(
      'SELECT * FROM legal_discount_profiles WHERE id = ?',
      id,
    );
    return row ? mapProfileRow(row) : null;
  },

  async findActiveProfileForCustomer(
    db: Database,
    customerId: number,
    legalGroupId: number | null,
    referenceDate: Date = new Date(),
  ): Promise<LegalDiscountProfile | null> {
    const customerProfiles = await db.all<Array<Record<string, unknown>>>(
      `SELECT * FROM legal_discount_profiles
       WHERE customer_id = ? AND status = 'active'
       ORDER BY id DESC`,
      customerId,
    );
    for (const row of customerProfiles || []) {
      const mapped = mapProfileRow(row);
      if (isDateWithinWindow(referenceDate, mapped.validFrom, mapped.validTo)) {
        return mapped;
      }
    }
    if (legalGroupId != null && legalGroupId > 0) {
      const groupProfiles = await db.all<Array<Record<string, unknown>>>(
        `SELECT * FROM legal_discount_profiles
         WHERE legal_group_id = ? AND customer_id IS NULL AND status = 'active'
         ORDER BY id DESC`,
        legalGroupId,
      );
      for (const row of groupProfiles || []) {
        const mapped = mapProfileRow(row);
        if (isDateWithinWindow(referenceDate, mapped.validFrom, mapped.validTo)) {
          return mapped;
        }
      }
    }
    return null;
  },

  async createProfile(
    db: Database,
    input: {
      customerId?: number | null;
      legalGroupId?: number | null;
      contractNumber?: string | null;
      contractDate?: string | null;
      validFrom?: string | null;
      validTo?: string | null;
      status?: LegalDiscountProfileStatus;
      baseDiscountPercent?: number;
      priceTypeKey?: string | null;
      turnoverScaleId?: number | null;
      orderAmountScaleId?: number | null;
      stackingMode?: StackingMode;
      maxTotalDiscountPercent?: number | null;
      excludeUrgent?: boolean;
      excludeDesign?: boolean;
      allowBonuses?: boolean;
      marginMode?: MarginGuardMode | null;
      minMarkupPercent?: number | null;
      notes?: string | null;
      createdBy?: number | null;
    },
  ): Promise<LegalDiscountProfile> {
    const customerId = toNumOrNull(input.customerId);
    const legalGroupId = toNumOrNull(input.legalGroupId);
    if (!customerId && !legalGroupId) {
      throw new Error('Укажите customerId или legalGroupId для профиля скидок');
    }
    const status = input.status ?? 'active';
    if (!VALID_PROFILE_STATUSES.has(status)) throw new Error('Некорректный status профиля');
    const stackingMode = input.stackingMode ?? 'max';
    if (!VALID_STACKING_MODES.has(stackingMode)) throw new Error('Некорректный stackingMode');
    if (input.marginMode != null && !VALID_MARGIN_MODES.has(input.marginMode)) {
      throw new Error('Некорректный marginMode');
    }
    const basePct = Number(input.baseDiscountPercent ?? 0);
    if (!Number.isFinite(basePct) || basePct < 0 || basePct > 100) {
      throw new Error('baseDiscountPercent должен быть от 0 до 100');
    }
    const maxTotal = toNumOrNull(input.maxTotalDiscountPercent);
    if (maxTotal !== null && (maxTotal < 0 || maxTotal > 100)) {
      throw new Error('maxTotalDiscountPercent должен быть от 0 до 100');
    }
    const minMarkup = toNumOrNull(input.minMarkupPercent);
    if (minMarkup !== null && (minMarkup < 0 || minMarkup > 500)) {
      throw new Error('minMarkupPercent должен быть от 0 до 500');
    }

    const res = await db.run(
      `INSERT INTO legal_discount_profiles (
        customer_id, legal_group_id, contract_number, contract_date,
        valid_from, valid_to, status, base_discount_percent, price_type_key,
        turnover_scale_id, order_amount_scale_id, stacking_mode, max_total_discount_percent,
        exclude_urgent, exclude_design, allow_bonuses, margin_mode, min_markup_percent,
        notes, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      customerId,
      legalGroupId,
      toStrOrNull(input.contractNumber),
      toStrOrNull(input.contractDate),
      toStrOrNull(input.validFrom),
      toStrOrNull(input.validTo),
      status,
      round2(basePct),
      toStrOrNull(input.priceTypeKey),
      toNumOrNull(input.turnoverScaleId),
      toNumOrNull(input.orderAmountScaleId),
      stackingMode,
      maxTotal !== null ? round2(maxTotal) : null,
      input.excludeUrgent === false ? 0 : 1,
      input.excludeDesign === false ? 0 : 1,
      input.allowBonuses ? 1 : 0,
      input.marginMode ?? null,
      minMarkup !== null ? round2(minMarkup) : null,
      toStrOrNull(input.notes),
      toNumOrNull(input.createdBy),
    );
    const created = await this.getProfileById(db, Number(res.lastID));
    if (!created) throw new Error('Не удалось создать профиль скидок');
    return created;
  },

  async updateProfile(
    db: Database,
    id: number,
    input: Partial<{
      customerId: number | null;
      legalGroupId: number | null;
      contractNumber: string | null;
      contractDate: string | null;
      validFrom: string | null;
      validTo: string | null;
      status: LegalDiscountProfileStatus;
      baseDiscountPercent: number;
      priceTypeKey: string | null;
      turnoverScaleId: number | null;
      orderAmountScaleId: number | null;
      stackingMode: StackingMode;
      maxTotalDiscountPercent: number | null;
      excludeUrgent: boolean;
      excludeDesign: boolean;
      allowBonuses: boolean;
      marginMode: MarginGuardMode | null;
      minMarkupPercent: number | null;
      notes: string | null;
    }>,
  ): Promise<LegalDiscountProfile | null> {
    const existing = await this.getProfileById(db, id);
    if (!existing) return null;

    const customerId = input.customerId !== undefined ? toNumOrNull(input.customerId) : existing.customerId;
    const legalGroupId = input.legalGroupId !== undefined ? toNumOrNull(input.legalGroupId) : existing.legalGroupId;
    if (!customerId && !legalGroupId) {
      throw new Error('Укажите customerId или legalGroupId для профиля скидок');
    }
    const status = input.status ?? existing.status;
    if (!VALID_PROFILE_STATUSES.has(status)) throw new Error('Некорректный status профиля');
    const stackingMode = input.stackingMode ?? existing.stackingMode;
    if (!VALID_STACKING_MODES.has(stackingMode)) throw new Error('Некорректный stackingMode');
    const marginMode = input.marginMode !== undefined ? input.marginMode : existing.marginMode;
    if (marginMode != null && !VALID_MARGIN_MODES.has(marginMode)) {
      throw new Error('Некорректный marginMode');
    }
    const basePct = input.baseDiscountPercent !== undefined ? Number(input.baseDiscountPercent) : existing.baseDiscountPercent;
    if (!Number.isFinite(basePct) || basePct < 0 || basePct > 100) {
      throw new Error('baseDiscountPercent должен быть от 0 до 100');
    }
    const maxTotal =
      input.maxTotalDiscountPercent !== undefined
        ? toNumOrNull(input.maxTotalDiscountPercent)
        : existing.maxTotalDiscountPercent;
    if (maxTotal !== null && (maxTotal < 0 || maxTotal > 100)) {
      throw new Error('maxTotalDiscountPercent должен быть от 0 до 100');
    }
    const minMarkup =
      input.minMarkupPercent !== undefined
        ? toNumOrNull(input.minMarkupPercent)
        : existing.minMarkupPercent;
    if (minMarkup !== null && (minMarkup < 0 || minMarkup > 500)) {
      throw new Error('minMarkupPercent должен быть от 0 до 500');
    }

    await db.run(
      `UPDATE legal_discount_profiles
       SET customer_id = ?, legal_group_id = ?, contract_number = ?, contract_date = ?,
           valid_from = ?, valid_to = ?, status = ?, base_discount_percent = ?, price_type_key = ?,
           turnover_scale_id = ?, order_amount_scale_id = ?, stacking_mode = ?, max_total_discount_percent = ?,
           exclude_urgent = ?, exclude_design = ?, allow_bonuses = ?, margin_mode = ?, min_markup_percent = ?,
           notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
      customerId,
      legalGroupId,
      input.contractNumber !== undefined ? toStrOrNull(input.contractNumber) : existing.contractNumber,
      input.contractDate !== undefined ? toStrOrNull(input.contractDate) : existing.contractDate,
      input.validFrom !== undefined ? toStrOrNull(input.validFrom) : existing.validFrom,
      input.validTo !== undefined ? toStrOrNull(input.validTo) : existing.validTo,
      status,
      round2(basePct),
      input.priceTypeKey !== undefined ? toStrOrNull(input.priceTypeKey) : existing.priceTypeKey,
      input.turnoverScaleId !== undefined ? toNumOrNull(input.turnoverScaleId) : existing.turnoverScaleId,
      input.orderAmountScaleId !== undefined ? toNumOrNull(input.orderAmountScaleId) : existing.orderAmountScaleId,
      stackingMode,
      maxTotal !== null ? round2(maxTotal) : null,
      input.excludeUrgent !== undefined ? (input.excludeUrgent ? 1 : 0) : (existing.excludeUrgent ? 1 : 0),
      input.excludeDesign !== undefined ? (input.excludeDesign ? 1 : 0) : (existing.excludeDesign ? 1 : 0),
      input.allowBonuses !== undefined ? (input.allowBonuses ? 1 : 0) : (existing.allowBonuses ? 1 : 0),
      marginMode,
      minMarkup !== null ? round2(minMarkup) : null,
      input.notes !== undefined ? toStrOrNull(input.notes) : existing.notes,
      id,
    );
    return this.getProfileById(db, id);
  },

  async deleteProfile(db: Database, id: number): Promise<boolean> {
    const res = await db.run('DELETE FROM legal_discount_profiles WHERE id = ?', id);
    return Number(res.changes || 0) > 0;
  },

  // ===== Cumulative Turnover Calculation =====
  async computeTurnoverSnapshot(
    db: Database,
    args: {
      customerId: number;
      legalGroupId: number | null;
      scale: LegalDiscountScale;
      excludeOrderId?: number | null;
      referenceDate?: Date;
    },
  ): Promise<TurnoverSnapshot> {
    const referenceDate = args.referenceDate ?? new Date();
    const { currentRange, previousRange } = resolvePeriodDateRanges(args.scale.periodKind, referenceDate);

    let customerIds = [args.customerId];
    let aggregatedGroupId: number | null = null;
    if (args.legalGroupId != null && args.legalGroupId > 0) {
      const group = await this.getGroupById(db, args.legalGroupId);
      const customerCols = await dbTableColumns(db, 'customers');
      if (group?.aggregateTurnover && customerCols.has('legal_group_id')) {
        const members = await db.all<Array<{ id: number }>>(
          'SELECT id FROM customers WHERE legal_group_id = ?',
          args.legalGroupId,
        );
        const ids = (members || []).map((m) => Number(m.id)).filter((id) => id > 0);
        if (ids.length > 0) {
          customerIds = [...new Set([args.customerId, ...ids])];
          aggregatedGroupId = args.legalGroupId;
        }
      }
    }

    const orderCols = await dbTableColumns(db, 'orders');
    const hasCreatedAtSnake = orderCols.has('created_at');
    const hasCreatedAtCamel = orderCols.has('createdAt');
    const createdExpr =
      hasCreatedAtSnake && hasCreatedAtCamel
        ? 'COALESCE(o.created_at, o.createdAt)'
        : hasCreatedAtSnake
          ? 'o.created_at'
          : 'o.createdAt';
    const discountExpr = orderCols.has('discount_percent') ? 'COALESCE(o.discount_percent, 0)' : '0';
    const orderTotalExpr = sqlOrderTotalAfterDiscount('o.id', discountExpr);
    const hasPaymentsTable = await dbTableExists(db, 'customer_legal_payments');

    const queryRangeTurnover = async (startIso: string | null, endIso: string | null): Promise<number> => {
      const ph = customerIds.map(() => '?').join(',');
      const where: string[] = [`o.customer_id IN (${ph})`];
      const params: unknown[] = [...customerIds];

      if (args.excludeOrderId != null && args.excludeOrderId > 0) {
        where.push('o.id != ?');
        params.push(args.excludeOrderId);
      }
      if (orderCols.has('is_cancelled')) where.push('COALESCE(o.is_cancelled, 0) = 0');
      if (orderCols.has('is_internal')) where.push('COALESCE(o.is_internal, 0) = 0');
      if (orderCols.has('payment_channel')) where.push("COALESCE(o.payment_channel, '') != 'internal'");
      if (orderCols.has('status')) where.push('o.status != 0');

      if (startIso) {
        where.push(`datetime(${createdExpr}) >= datetime(?)`);
        params.push(startIso);
      }
      if (endIso) {
        where.push(`datetime(${createdExpr}) < datetime(?)`);
        params.push(endIso);
      }

      const paidCondParts: string[] = [];
      if (orderCols.has('prepaymentStatus')) {
        paidCondParts.push("LOWER(COALESCE(o.prepaymentStatus, '')) IN ('paid', 'bank', 'successful')");
      }
      if (orderCols.has('prepaymentAmount')) {
        paidCondParts.push('COALESCE(o.prepaymentAmount, 0) > 0');
      }
      const paidExpr = paidCondParts.length > 0 ? `(${paidCondParts.join(' OR ')})` : '0 = 1';
      const completedExpr = orderCols.has('status') ? 'o.status IN (3, 6)' : '0 = 1';

      if (args.scale.turnoverBasis === 'completed_or_paid') {
        where.push(`(${completedExpr} OR ${paidExpr})`);
      } else if (args.scale.turnoverBasis === 'completed_orders') {
        where.push(completedExpr);
      } else if (args.scale.turnoverBasis === 'paid_orders') {
        where.push(paidExpr);
      }

      const row = await db.get<{ total: number }>(
        `SELECT COALESCE(SUM(${orderTotalExpr}), 0) AS total
         FROM orders o
         WHERE ${where.join(' AND ')}`,
        params,
      );
      let ordersTurnover = round2(Number(row?.total || 0));

      if (
        hasPaymentsTable &&
        (args.scale.turnoverBasis === 'completed_or_paid' || args.scale.turnoverBasis === 'paid_orders')
      ) {
        const pWhere: string[] = [`customer_id IN (${ph})`];
        const pParams: unknown[] = [...customerIds];
        if (startIso) {
          pWhere.push('datetime(paid_at) >= datetime(?)');
          pParams.push(startIso);
        }
        if (endIso) {
          pWhere.push('datetime(paid_at) < datetime(?)');
          pParams.push(endIso);
        }
        const payRow = await db.get<{ total: number }>(
          `SELECT COALESCE(SUM(amount), 0) AS total
           FROM customer_legal_payments
           WHERE ${pWhere.join(' AND ')}`,
          pParams,
        );
        const paymentsSum = round2(Number(payRow?.total || 0));
        ordersTurnover = Math.max(ordersTurnover, paymentsSum);
      }

      return ordersTurnover;
    };

    const currentPeriodTurnover = await queryRangeTurnover(currentRange.startIso, currentRange.endIso);
    const shouldCheckPrev = args.scale.holdPreviousPeriod && previousRange != null;
    const previousPeriodTurnover = shouldCheckPrev
      ? await queryRangeTurnover(previousRange!.startIso, previousRange!.endIso)
      : 0;
    const effectiveTurnover = shouldCheckPrev
      ? Math.max(currentPeriodTurnover, previousPeriodTurnover)
      : currentPeriodTurnover;

    return {
      periodKind: args.scale.periodKind,
      turnoverBasis: args.scale.turnoverBasis,
      holdPreviousPeriod: args.scale.holdPreviousPeriod,
      aggregatedGroupId,
      customerIds,
      currentPeriodTurnover,
      previousPeriodTurnover,
      effectiveTurnover,
      currentRange,
      previousRange: shouldCheckPrev ? previousRange : null,
    };
  },
};
