import { Database } from 'sqlite';

/**
 * Фаза 2 системы скидок для юридических лиц:
 * - спецпрайсы и исключения внутри договора (legal_contract_price_rules)
 * - условные и акционные правила (legal_promo_rules)
 * - журнал аудита изменений (legal_discount_audit_log)
 */
export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS legal_contract_price_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL REFERENCES legal_discount_profiles(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL CHECK(scope_type IN ('category', 'product', 'product_subtype', 'service')),
      scope_id INTEGER NOT NULL,
      subtype_key TEXT,
      rule_kind TEXT NOT NULL CHECK(rule_kind IN ('percent_discount', 'fixed_unit_price', 'price_type_override', 'exclude')),
      value REAL,
      price_type_key TEXT,
      min_quantity INTEGER,
      max_quantity INTEGER,
      stackable INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_legal_contract_price_rules_profile
      ON legal_contract_price_rules(profile_id, is_active);

    CREATE TABLE IF NOT EXISTS legal_promo_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT,
      rule_type TEXT NOT NULL CHECK(rule_type IN ('prepayment', 'promo_period', 'item_volume', 'first_legal_order')),
      discount_percent REAL NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      stacking_mode TEXT NOT NULL DEFAULT 'max' CHECK(stacking_mode IN ('max', 'cascade', 'additive_on_top', 'exclusive')),
      conditions_json TEXT NOT NULL DEFAULT '{}',
      valid_from TEXT,
      valid_to TEXT,
      max_uses INTEGER,
      uses_count INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS ux_legal_promo_rules_code
      ON legal_promo_rules(code)
      WHERE code IS NOT NULL AND trim(code) != '';

    CREATE TABLE IF NOT EXISTS legal_discount_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      action TEXT NOT NULL,
      old_json TEXT,
      new_json TEXT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_legal_discount_audit_entity
      ON legal_discount_audit_log(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_legal_discount_audit_created
      ON legal_discount_audit_log(created_at DESC);
  `);
}

export async function down(_db: Database): Promise<void> {
  console.log('down() skipped: SQLite destructive drop for legal discounts Phase 2 not applied');
}
