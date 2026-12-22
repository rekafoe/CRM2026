import type { Database } from 'sqlite';
import { getDb } from '../../../db';
import {
  PriceTypeDTO,
  CreatePriceTypeDTO,
  UpdatePriceTypeDTO,
  PriceTypeApplyTarget,
  PriceTypeLegalDiscountPolicy,
  PriceTypeListFilter,
  PriceTypeInfoEntry,
  PRICE_TYPE_APPLY_TARGETS,
  PRICE_TYPE_LEGAL_DISCOUNT_POLICIES,
} from '../dtos/priceType.dto';
import { isPriceTypeVisibleForContext } from '../services/priceTypeResolver';

const KEY_PATTERN = /^[a-z0-9_-]{1,50}$/;

const BASE_COLUMNS =
  'id, key, name, multiplier, production_days, description, sort_order, is_system, is_active, created_at, updated_at';

const EXTENDED_COLUMNS = `${BASE_COLUMNS}, show_in_crm, show_on_website, show_in_miniapp, legal_only, apply_target, legal_discount_policy, is_urgent, sla_crm_hours, sla_website_hours, sla_label_crm, sla_label_website, color`;

const DEFAULT_POLICY_BY_KEY: Record<string, PriceTypeLegalDiscountPolicy> = {
  standard: 'allowed',
  online: 'best_of',
  urgent: 'forbidden',
  promo: 'forbidden',
  special: 'forbidden',
};

const DEFAULT_COLOR_BY_KEY: Record<string, string> = {
  standard: '#1976d2',
  online: '#4caf50',
  urgent: '#ff9800',
  promo: '#9c27b0',
  special: '#795548',
};

const DEFAULT_URGENT_KEYS = new Set(['urgent']);

const extendedSchemaCache = new WeakMap<object, boolean>();

export class PriceTypeValidationError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'PriceTypeValidationError';
  }
}

export function defaultLegalDiscountPolicyForKey(key: string): PriceTypeLegalDiscountPolicy {
  const normalized = String(key || '').trim().toLowerCase();
  return DEFAULT_POLICY_BY_KEY[normalized] ?? 'allowed';
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  return Boolean(Number(value));
}

function toNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toNullableString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function normalizeApplyTarget(value: unknown, fallback: PriceTypeApplyTarget = 'print_only'): PriceTypeApplyTarget {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase() as PriceTypeApplyTarget;
  if (!PRICE_TYPE_APPLY_TARGETS.has(s)) {
    throw new PriceTypeValidationError(`Недопустимое значение applyTarget: ${String(value)}`);
  }
  return s;
}

function normalizeLegalDiscountPolicy(
  value: unknown,
  fallback: PriceTypeLegalDiscountPolicy = 'allowed'
): PriceTypeLegalDiscountPolicy {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase() as PriceTypeLegalDiscountPolicy;
  if (!PRICE_TYPE_LEGAL_DISCOUNT_POLICIES.has(s)) {
    throw new PriceTypeValidationError(`Недопустимое значение legalDiscountPolicy: ${String(value)}`);
  }
  return s;
}

function mapApplyTargetSafe(value: unknown): PriceTypeApplyTarget {
  const s = String(value ?? '').trim().toLowerCase() as PriceTypeApplyTarget;
  return PRICE_TYPE_APPLY_TARGETS.has(s) ? s : 'print_only';
}

function mapLegalDiscountPolicySafe(value: unknown, key: string): PriceTypeLegalDiscountPolicy {
  const s = String(value ?? '').trim().toLowerCase() as PriceTypeLegalDiscountPolicy;
  if (PRICE_TYPE_LEGAL_DISCOUNT_POLICIES.has(s)) return s;
  return defaultLegalDiscountPolicyForKey(key);
}

function mapRow(row: any): PriceTypeDTO {
  const key = String(row.key ?? '');
  return {
    id: Number(row.id),
    key,
    name: String(row.name ?? key),
    multiplier: Number(row.multiplier ?? 1),
    productionDays: Number(row.production_days ?? 3),
    description: row.description ?? null,
    sortOrder: Number(row.sort_order ?? 0),
    isSystem: !!(row.is_system ?? 0),
    isActive: !!(row.is_active ?? 1),
    showInCrm: toBool(row.show_in_crm, true),
    showOnWebsite: toBool(row.show_on_website, true),
    showInMiniapp: toBool(row.show_in_miniapp, true),
    legalOnly: toBool(row.legal_only, false),
    applyTarget: mapApplyTargetSafe(row.apply_target),
    legalDiscountPolicy: mapLegalDiscountPolicySafe(row.legal_discount_policy, key),
    isUrgent: row.is_urgent !== undefined && row.is_urgent !== null
      ? Boolean(Number(row.is_urgent))
      : DEFAULT_URGENT_KEYS.has(key.toLowerCase()),
    slaCrmHours: toNullableNumber(row.sla_crm_hours),
    slaWebsiteHours: toNullableNumber(row.sla_website_hours),
    slaLabelCrm: toNullableString(row.sla_label_crm),
    slaLabelWebsite: toNullableString(row.sla_label_website),
    color: toNullableString(row.color) ?? DEFAULT_COLOR_BY_KEY[key.toLowerCase()] ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function hasExtendedColumns(db: Database): Promise<boolean> {
  const cached = extendedSchemaCache.get(db as object);
  if (cached !== undefined) return cached;
  try {
    const cols = await db.all<Array<{ name: string }>>('PRAGMA table_info(price_types)');
    const names = new Set((cols || []).map((c) => c.name));
    const ok =
      names.has('show_in_crm') &&
      names.has('show_on_website') &&
      names.has('show_in_miniapp') &&
      names.has('legal_only') &&
      names.has('apply_target') &&
      names.has('legal_discount_policy');
    if (cols && cols.length > 0) {
      extendedSchemaCache.set(db as object, ok);
    }
    return ok;
  } catch {
    return false;
  }
}

export class PriceTypeRepository {
  static async list(options: boolean | PriceTypeListFilter = false): Promise<PriceTypeDTO[]> {
    const filter: PriceTypeListFilter =
      typeof options === 'boolean' ? { activeOnly: options } : options ?? {};
    const db = await getDb();
    const extended = await hasExtendedColumns(db);
    const selectCols = extended ? EXTENDED_COLUMNS : BASE_COLUMNS;
    const where = filter.activeOnly || filter.channel ? 'WHERE is_active = 1' : '';
    const rows = await db.all<any>(
      `SELECT ${selectCols}
       FROM price_types ${where}
       ORDER BY sort_order, id`
    );
    const mapped = (rows ?? []).map(mapRow);
    if (!filter.channel) {
      if (filter.customerType === 'individual' && !filter.includeLegalOnly) {
        return mapped.filter((pt) => !pt.legalOnly);
      }
      return mapped;
    }
    return mapped.filter((pt) =>
      isPriceTypeVisibleForContext(pt, {
        channel: filter.channel!,
        customerType: filter.customerType,
        includeLegalOnly: filter.includeLegalOnly,
      })
    );
  }

  static async getById(id: number): Promise<PriceTypeDTO | null> {
    const db = await getDb();
    const extended = await hasExtendedColumns(db);
    const selectCols = extended ? EXTENDED_COLUMNS : BASE_COLUMNS;
    const row = await db.get<any>(
      `SELECT ${selectCols} FROM price_types WHERE id = ?`,
      id
    );
    return row ? mapRow(row) : null;
  }

  static async getByKey(key: string): Promise<PriceTypeDTO | null> {
    const db = await getDb();
    const extended = await hasExtendedColumns(db);
    const selectCols = extended ? EXTENDED_COLUMNS : BASE_COLUMNS;
    const row = await db.get<any>(
      `SELECT ${selectCols} FROM price_types WHERE key = ?`,
      String(key ?? '').trim().toLowerCase()
    );
    return row ? mapRow(row) : null;
  }

  /**
   * Подписи, описания и метаданные для compact-схемы калькулятора
   * (ключи из шаблона → запись из справочника).
   */
  static async mapByKeys(keys: string[]): Promise<Record<string, PriceTypeInfoEntry>> {
    const uniq = [...new Set(keys.map((k) => String(k).trim()).filter(Boolean))];
    if (uniq.length === 0) return {};
    const db = await getDb();
    const extended = await hasExtendedColumns(db);
    const ph = uniq.map(() => '?').join(',');
    const cols = extended
      ? 'key, name, description, production_days, is_urgent, legal_discount_policy, apply_target, sla_label_crm, sla_label_website, color'
      : 'key, name, description, production_days';
    const rows = await db.all<any[]>(
      `SELECT ${cols} FROM price_types WHERE key IN (${ph})`,
      ...uniq
    );
    const out: Record<string, PriceTypeInfoEntry> = {};
    const list = Array.isArray(rows) ? rows : [];
    for (const r of list) {
      if (!r?.key) continue;
      const key = String(r.key);
      out[key] = {
        name: String(r.name || key),
        description: r.description != null && String(r.description).trim() ? String(r.description) : null,
        productionDays: Number(r.production_days ?? 3),
        color: toNullableString(r.color) ?? DEFAULT_COLOR_BY_KEY[key.toLowerCase()] ?? null,
        isUrgent:
          r.is_urgent !== undefined && r.is_urgent !== null
            ? Boolean(Number(r.is_urgent))
            : DEFAULT_URGENT_KEYS.has(key.toLowerCase()),
        legalDiscountPolicy: mapLegalDiscountPolicySafe(r.legal_discount_policy, key),
        applyTarget: mapApplyTargetSafe(r.apply_target),
        slaLabelCrm: toNullableString(r.sla_label_crm),
        slaLabelWebsite: toNullableString(r.sla_label_website),
      };
    }
    return out;
  }

  static async create(payload: CreatePriceTypeDTO): Promise<PriceTypeDTO> {
    const db = await getDb();
    const extended = await hasExtendedColumns(db);
    const key = String(payload.key ?? '').trim().toLowerCase();
    if (!KEY_PATTERN.test(key)) {
      throw new PriceTypeValidationError('Ключ должен содержать 1–50 символов: латиница в нижнем регистре, цифры, "_" или "-"');
    }
    const name = String(payload.name ?? '').trim();
    if (!name) {
      throw new PriceTypeValidationError('Название типа цены обязательно');
    }
    const multiplier = Number(payload.multiplier ?? 1);
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new PriceTypeValidationError('Множитель должен быть положительным числом');
    }
    const productionDays = Number(payload.productionDays ?? 3);
    const description = toNullableString(payload.description);
    const sortOrder = Number(payload.sortOrder ?? 0);

    if (!extended) {
      const result = await db.run(
        `INSERT INTO price_types (key, name, multiplier, production_days, description, sort_order, is_system, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, datetime('now'), datetime('now'))`,
        key, name, multiplier, productionDays, description, sortOrder
      );
      const id = (result as any).lastID;
      const created = await this.getById(id);
      if (!created) throw new Error('Failed to retrieve created price type');
      return created;
    }

    const applyTarget = normalizeApplyTarget(payload.applyTarget, 'print_only');
    const legalDiscountPolicy = normalizeLegalDiscountPolicy(payload.legalDiscountPolicy, 'allowed');
    const legalOnly = payload.legalOnly ? 1 : 0;
    const showInCrm = payload.showInCrm === undefined ? 1 : (payload.showInCrm ? 1 : 0);
    const showOnWebsite = payload.showOnWebsite === undefined ? (legalOnly ? 0 : 1) : (payload.showOnWebsite ? 1 : 0);
    const showInMiniapp = payload.showInMiniapp === undefined ? (legalOnly ? 0 : 1) : (payload.showInMiniapp ? 1 : 0);
    const isUrgent = payload.isUrgent ? 1 : 0;
    const slaCrmHours = toNullableNumber(payload.slaCrmHours);
    const slaWebsiteHours = toNullableNumber(payload.slaWebsiteHours);
    const slaLabelCrm = toNullableString(payload.slaLabelCrm);
    const slaLabelWebsite = toNullableString(payload.slaLabelWebsite);
    const color = toNullableString(payload.color);

    const result = await db.run(
      `INSERT INTO price_types (
         key, name, multiplier, production_days, description, sort_order, is_system, is_active,
         show_in_crm, show_on_website, show_in_miniapp, legal_only, apply_target, legal_discount_policy,
         is_urgent, sla_crm_hours, sla_website_hours, sla_label_crm, sla_label_website, color,
         created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      key,
      name,
      multiplier,
      productionDays,
      description,
      sortOrder,
      showInCrm,
      showOnWebsite,
      showInMiniapp,
      legalOnly,
      applyTarget,
      legalDiscountPolicy,
      isUrgent,
      slaCrmHours,
      slaWebsiteHours,
      slaLabelCrm,
      slaLabelWebsite,
      color
    );
    const id = (result as any).lastID;
    const created = await this.getById(id);
    if (!created) throw new Error('Failed to retrieve created price type');
    return created;
  }

  static async update(id: number, payload: UpdatePriceTypeDTO): Promise<PriceTypeDTO | null> {
    const db = await getDb();
    const current = await this.getById(id);
    if (!current) return null;
    const extended = await hasExtendedColumns(db);

    const name = payload.name !== undefined ? String(payload.name).trim() : current.name;
    if (!name) {
      throw new PriceTypeValidationError('Название типа цены обязательно');
    }
    const multiplier = payload.multiplier !== undefined ? Number(payload.multiplier) : current.multiplier;
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new PriceTypeValidationError('Множитель должен быть положительным числом');
    }
    const productionDays = payload.productionDays !== undefined ? Number(payload.productionDays) : current.productionDays;
    const description =
      payload.description !== undefined ? toNullableString(payload.description) : (current.description ?? null);
    const sortOrder = payload.sortOrder !== undefined ? Number(payload.sortOrder) : current.sortOrder;
    const isActive = current.isSystem
      ? (current.isActive ? 1 : 0)
      : payload.isActive !== undefined
        ? (payload.isActive ? 1 : 0)
        : (current.isActive ? 1 : 0);

    if (!extended) {
      if (current.isSystem) {
        await db.run(
          `UPDATE price_types SET name = ?, multiplier = ?, production_days = ?, description = ?, sort_order = ?, updated_at = datetime('now') WHERE id = ?`,
          name, multiplier, productionDays, description, sortOrder, id
        );
      } else {
        await db.run(
          `UPDATE price_types SET name = ?, multiplier = ?, production_days = ?, description = ?, sort_order = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?`,
          name, multiplier, productionDays, description, sortOrder, isActive, id
        );
      }
      return this.getById(id);
    }

    const showInCrm = payload.showInCrm !== undefined ? (payload.showInCrm ? 1 : 0) : (current.showInCrm ? 1 : 0);
    const showOnWebsite =
      payload.showOnWebsite !== undefined ? (payload.showOnWebsite ? 1 : 0) : (current.showOnWebsite ? 1 : 0);
    const showInMiniapp =
      payload.showInMiniapp !== undefined ? (payload.showInMiniapp ? 1 : 0) : (current.showInMiniapp ? 1 : 0);
    const legalOnly = payload.legalOnly !== undefined ? (payload.legalOnly ? 1 : 0) : (current.legalOnly ? 1 : 0);
    const applyTarget = normalizeApplyTarget(payload.applyTarget, current.applyTarget);
    const legalDiscountPolicy = normalizeLegalDiscountPolicy(
      payload.legalDiscountPolicy,
      current.legalDiscountPolicy
    );
    const isUrgent = payload.isUrgent !== undefined ? (payload.isUrgent ? 1 : 0) : (current.isUrgent ? 1 : 0);
    const slaCrmHours =
      payload.slaCrmHours !== undefined ? toNullableNumber(payload.slaCrmHours) : (current.slaCrmHours ?? null);
    const slaWebsiteHours =
      payload.slaWebsiteHours !== undefined
        ? toNullableNumber(payload.slaWebsiteHours)
        : (current.slaWebsiteHours ?? null);
    const slaLabelCrm =
      payload.slaLabelCrm !== undefined ? toNullableString(payload.slaLabelCrm) : (current.slaLabelCrm ?? null);
    const slaLabelWebsite =
      payload.slaLabelWebsite !== undefined
        ? toNullableString(payload.slaLabelWebsite)
        : (current.slaLabelWebsite ?? null);
    const color = payload.color !== undefined ? toNullableString(payload.color) : (current.color ?? null);

    await db.run(
      `UPDATE price_types
       SET name = ?, multiplier = ?, production_days = ?, description = ?, sort_order = ?, is_active = ?,
           show_in_crm = ?, show_on_website = ?, show_in_miniapp = ?, legal_only = ?,
           apply_target = ?, legal_discount_policy = ?, is_urgent = ?,
           sla_crm_hours = ?, sla_website_hours = ?, sla_label_crm = ?, sla_label_website = ?, color = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
      name,
      multiplier,
      productionDays,
      description,
      sortOrder,
      isActive,
      showInCrm,
      showOnWebsite,
      showInMiniapp,
      legalOnly,
      applyTarget,
      legalDiscountPolicy,
      isUrgent,
      slaCrmHours,
      slaWebsiteHours,
      slaLabelCrm,
      slaLabelWebsite,
      color,
      id
    );

    return this.getById(id);
  }

  static async delete(id: number): Promise<boolean> {
    const db = await getDb();
    const current = await this.getById(id);
    if (!current) return false;
    if (current.isSystem) {
      throw new Error('Нельзя удалить системный тип цены (standard, online)');
    }
    await db.run(`DELETE FROM price_types WHERE id = ?`, id);
    return true;
  }
}
