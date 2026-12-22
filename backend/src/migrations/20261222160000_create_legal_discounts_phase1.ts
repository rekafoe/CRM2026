import { Database } from 'sqlite';

type ColumnInfo = { name: string };

async function tableExists(db: Database, tableName: string): Promise<boolean> {
  const row = await db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    tableName,
  );
  return Boolean(row?.name);
}

async function ensureColumn(
  db: Database,
  columns: Set<string>,
  name: string,
  ddl: string,
): Promise<boolean> {
  if (columns.has(name)) return false;
  await db.exec(ddl);
  columns.add(name);
  return true;
}

/**
 * Фаза 1 системы скидок для юридических лиц:
 * - группы компаний / холдинги (legal_customer_groups + customers.legal_group_id)
 * - ступенчатые шкалы (legal_discount_scales, legal_discount_scale_tiers)
 * - профили / договоры скидок (legal_discount_profiles)
 * - поля в orders (discount_source, discount_locked, discount_breakdown_json)
 * - дефолтные настройки в crm_settings и неактивные шаблоны шкал
 */
export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS legal_customer_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      notes TEXT,
      aggregate_turnover INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS legal_discount_scales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      scale_type TEXT NOT NULL CHECK(scale_type IN ('order_amount', 'cumulative_turnover')),
      period_kind TEXT NOT NULL DEFAULT 'calendar_quarter' CHECK(period_kind IN ('calendar_month', 'calendar_quarter', 'rolling_30d', 'rolling_90d', 'year', 'all_time')),
      hold_previous_period INTEGER NOT NULL DEFAULT 1,
      turnover_basis TEXT NOT NULL DEFAULT 'completed_or_paid' CHECK(turnover_basis IN ('completed_or_paid', 'non_cancelled_orders', 'completed_orders', 'paid_orders')),
      is_default INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 0,
      valid_from TEXT,
      valid_to TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS legal_discount_scale_tiers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scale_id INTEGER NOT NULL REFERENCES legal_discount_scales(id) ON DELETE CASCADE,
      min_threshold REAL NOT NULL,
      max_threshold REAL,
      discount_percent REAL NOT NULL,
      label TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_legal_discount_scale_tiers_scale
      ON legal_discount_scale_tiers(scale_id, sort_order, min_threshold);

    CREATE TABLE IF NOT EXISTS legal_discount_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
      legal_group_id INTEGER REFERENCES legal_customer_groups(id) ON DELETE CASCADE,
      contract_number TEXT,
      contract_date TEXT,
      valid_from TEXT,
      valid_to TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft', 'active', 'suspended', 'expired')),
      base_discount_percent REAL NOT NULL DEFAULT 0,
      price_type_key TEXT,
      turnover_scale_id INTEGER REFERENCES legal_discount_scales(id) ON DELETE SET NULL,
      order_amount_scale_id INTEGER REFERENCES legal_discount_scales(id) ON DELETE SET NULL,
      stacking_mode TEXT NOT NULL DEFAULT 'max' CHECK(stacking_mode IN ('max', 'cascade', 'exclusive')),
      max_total_discount_percent REAL,
      exclude_urgent INTEGER NOT NULL DEFAULT 1,
      exclude_design INTEGER NOT NULL DEFAULT 1,
      allow_bonuses INTEGER NOT NULL DEFAULT 0,
      margin_mode TEXT CHECK(margin_mode IS NULL OR margin_mode IN ('clamp', 'require_approval', 'warn_only')),
      min_markup_percent REAL,
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_legal_discount_profiles_customer
      ON legal_discount_profiles(customer_id);
    CREATE INDEX IF NOT EXISTS idx_legal_discount_profiles_group
      ON legal_discount_profiles(legal_group_id);
    CREATE INDEX IF NOT EXISTS idx_legal_discount_profiles_status
      ON legal_discount_profiles(status);
  `);

  if (await tableExists(db, 'customers')) {
    const customerCols = new Set(
      ((await db.all<ColumnInfo[]>('PRAGMA table_info(customers)')) || []).map((c) => c.name),
    );
    await ensureColumn(
      db,
      customerCols,
      'legal_group_id',
      'ALTER TABLE customers ADD COLUMN legal_group_id INTEGER REFERENCES legal_customer_groups(id) ON DELETE SET NULL',
    );
    await db.exec(
      'CREATE INDEX IF NOT EXISTS idx_customers_legal_group_id ON customers(legal_group_id)',
    );
  }

  if (await tableExists(db, 'orders')) {
    const orderCols = new Set(
      ((await db.all<ColumnInfo[]>('PRAGMA table_info(orders)')) || []).map((c) => c.name),
    );
    await ensureColumn(
      db,
      orderCols,
      'discount_source',
      "ALTER TABLE orders ADD COLUMN discount_source TEXT NOT NULL DEFAULT 'none'",
    );
    await ensureColumn(
      db,
      orderCols,
      'discount_locked',
      'ALTER TABLE orders ADD COLUMN discount_locked INTEGER NOT NULL DEFAULT 0',
    );
    await ensureColumn(
      db,
      orderCols,
      'discount_breakdown_json',
      'ALTER TABLE orders ADD COLUMN discount_breakdown_json TEXT',
    );
  }

  if (await tableExists(db, 'crm_settings')) {
    const defaults: Array<[string, string]> = [
      ['legal_discount_stacking_mode', 'max'],
      ['legal_discount_max_percent', '25'],
      ['legal_discount_min_markup_percent', '30'],
      ['legal_discount_margin_mode', 'clamp'],
    ];
    for (const [key, value] of defaults) {
      await db.run(
        'INSERT OR IGNORE INTO crm_settings (setting_key, setting_value) VALUES (?, ?)',
        key,
        value,
      );
    }
  }

  const existingScales = await db.get<{ cnt: number }>(
    'SELECT COUNT(*) as cnt FROM legal_discount_scales',
  );
  if (Number(existingScales?.cnt || 0) === 0) {
    const orderScaleRes = await db.run(
      `INSERT INTO legal_discount_scales (
        name, scale_type, period_kind, hold_previous_period, turnover_basis,
        is_default, is_active, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      'Базовая шкала по сумме заказа (шаблон)',
      'order_amount',
      'calendar_quarter',
      0,
      'completed_or_paid',
      0,
      0,
      'Неактивный шаблон. Активируйте в настройках, чтобы включить авто-скидку от суммы заказа.',
    );
    const orderScaleId = Number(orderScaleRes.lastID);
    const orderTiers: Array<[number, number | null, number, string, number]> = [
      [500, 1500, 5, 'От 500 BYN', 1],
      [1500, 5000, 10, 'От 1 500 BYN', 2],
      [5000, null, 15, 'От 5 000 BYN', 3],
    ];
    for (const [minT, maxT, pct, label, sortOrder] of orderTiers) {
      await db.run(
        `INSERT INTO legal_discount_scale_tiers (
          scale_id, min_threshold, max_threshold, discount_percent, label, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        orderScaleId,
        minT,
        maxT,
        pct,
        label,
        sortOrder,
      );
    }

    const turnoverScaleRes = await db.run(
      `INSERT INTO legal_discount_scales (
        name, scale_type, period_kind, hold_previous_period, turnover_basis,
        is_default, is_active, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      'Накопительная квартальная шкала (шаблон)',
      'cumulative_turnover',
      'calendar_quarter',
      1,
      'completed_or_paid',
      0,
      0,
      'Неактивный шаблон с удержанием уровня прошлого квартала и базой по выполненным/оплаченным заказам.',
    );
    const turnoverScaleId = Number(turnoverScaleRes.lastID);
    const turnoverTiers: Array<[number, number | null, number, string, number]> = [
      [3000, 10000, 5, 'От 3 000 BYN / квартал', 1],
      [10000, 25000, 10, 'От 10 000 BYN / квартал', 2],
      [25000, null, 15, 'От 25 000 BYN / квартал', 3],
    ];
    for (const [minT, maxT, pct, label, sortOrder] of turnoverTiers) {
      await db.run(
        `INSERT INTO legal_discount_scale_tiers (
          scale_id, min_threshold, max_threshold, discount_percent, label, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        turnoverScaleId,
        minT,
        maxT,
        pct,
        label,
        sortOrder,
      );
    }
  }
}

export async function down(_db: Database): Promise<void> {
  console.log('down() skipped: SQLite destructive drop for legal discounts Phase 1 not applied');
}
