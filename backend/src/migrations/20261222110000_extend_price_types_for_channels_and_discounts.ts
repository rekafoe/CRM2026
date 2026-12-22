import { Database } from 'sqlite';

type ColumnInfo = { name: string };

async function ensureColumn(db: Database, columns: Set<string>, name: string, ddl: string): Promise<boolean> {
  if (columns.has(name)) return false;
  await db.exec(ddl);
  columns.add(name);
  return true;
}

const DEFAULT_META_BY_KEY: Array<{
  key: string;
  legal_discount_policy: 'allowed' | 'forbidden' | 'best_of';
  is_urgent: number;
  sla_crm_hours: number;
  sla_website_hours: number;
  sla_label_crm: string;
  sla_label_website: string;
  color: string;
}> = [
  {
    key: 'standard',
    legal_discount_policy: 'allowed',
    is_urgent: 0,
    sla_crm_hours: 24,
    sla_website_hours: 3,
    sla_label_crm: '24 часа',
    sla_label_website: '1–3 часа',
    color: '#1976d2',
  },
  {
    key: 'online',
    legal_discount_policy: 'best_of',
    is_urgent: 0,
    sla_crm_hours: 24,
    sla_website_hours: 48,
    sla_label_crm: '24 часа',
    sla_label_website: '48 часов',
    color: '#4caf50',
  },
  {
    key: 'urgent',
    legal_discount_policy: 'forbidden',
    is_urgent: 1,
    sla_crm_hours: 3,
    sla_website_hours: 3,
    sla_label_crm: '1–3 часа',
    sla_label_website: '1–3 часа',
    color: '#ff9800',
  },
  {
    key: 'promo',
    legal_discount_policy: 'forbidden',
    is_urgent: 0,
    sla_crm_hours: 48,
    sla_website_hours: 48,
    sla_label_crm: '48 часов',
    sla_label_website: '48 часов',
    color: '#9c27b0',
  },
  {
    key: 'special',
    legal_discount_policy: 'forbidden',
    is_urgent: 0,
    sla_crm_hours: 120,
    sla_website_hours: 48,
    sla_label_crm: '4–5 дней',
    sla_label_website: '48 часов',
    color: '#795548',
  },
];

/**
 * Расширяет справочник price_types полями каналов видимости, B2B-ограничения,
 * области применения множителя, политики скидок юрлиц, SLA и цвета.
 */
export async function up(db: Database): Promise<void> {
  const tableExists = await db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'price_types'"
  );
  if (!tableExists) return;

  const rows = await db.all<ColumnInfo[]>('PRAGMA table_info(price_types)');
  const columns = new Set((rows || []).map((c) => c.name));

  await ensureColumn(db, columns, 'show_in_crm', 'ALTER TABLE price_types ADD COLUMN show_in_crm INTEGER NOT NULL DEFAULT 1');
  await ensureColumn(db, columns, 'show_on_website', 'ALTER TABLE price_types ADD COLUMN show_on_website INTEGER NOT NULL DEFAULT 1');
  await ensureColumn(db, columns, 'show_in_miniapp', 'ALTER TABLE price_types ADD COLUMN show_in_miniapp INTEGER NOT NULL DEFAULT 1');
  await ensureColumn(db, columns, 'legal_only', 'ALTER TABLE price_types ADD COLUMN legal_only INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(db, columns, 'apply_target', "ALTER TABLE price_types ADD COLUMN apply_target TEXT NOT NULL DEFAULT 'print_only'");
  const addedPolicyCol = await ensureColumn(
    db,
    columns,
    'legal_discount_policy',
    "ALTER TABLE price_types ADD COLUMN legal_discount_policy TEXT NOT NULL DEFAULT 'allowed'"
  );
  await ensureColumn(db, columns, 'is_urgent', 'ALTER TABLE price_types ADD COLUMN is_urgent INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(db, columns, 'sla_crm_hours', 'ALTER TABLE price_types ADD COLUMN sla_crm_hours REAL');
  await ensureColumn(db, columns, 'sla_website_hours', 'ALTER TABLE price_types ADD COLUMN sla_website_hours REAL');
  await ensureColumn(db, columns, 'sla_label_crm', 'ALTER TABLE price_types ADD COLUMN sla_label_crm TEXT');
  await ensureColumn(db, columns, 'sla_label_website', 'ALTER TABLE price_types ADD COLUMN sla_label_website TEXT');
  await ensureColumn(db, columns, 'color', 'ALTER TABLE price_types ADD COLUMN color TEXT');

  for (const meta of DEFAULT_META_BY_KEY) {
    if (addedPolicyCol) {
      await db.run(
        `UPDATE price_types
         SET legal_discount_policy = ?,
             is_urgent = ?,
             sla_crm_hours = COALESCE(sla_crm_hours, ?),
             sla_website_hours = COALESCE(sla_website_hours, ?),
             sla_label_crm = COALESCE(sla_label_crm, ?),
             sla_label_website = COALESCE(sla_label_website, ?),
             color = COALESCE(color, ?)
         WHERE key = ?`,
        meta.legal_discount_policy,
        meta.is_urgent,
        meta.sla_crm_hours,
        meta.sla_website_hours,
        meta.sla_label_crm,
        meta.sla_label_website,
        meta.color,
        meta.key
      );
    } else {
      await db.run(
        `UPDATE price_types
         SET sla_crm_hours = COALESCE(sla_crm_hours, ?),
             sla_website_hours = COALESCE(sla_website_hours, ?),
             sla_label_crm = COALESCE(sla_label_crm, ?),
             sla_label_website = COALESCE(sla_label_website, ?),
             color = COALESCE(color, ?)
         WHERE key = ?`,
        meta.sla_crm_hours,
        meta.sla_website_hours,
        meta.sla_label_crm,
        meta.sla_label_website,
        meta.color,
        meta.key
      );
    }
  }
}

export async function down(_db: Database): Promise<void> {
  console.log('down() skipped: SQLite column drop not applied');
}
