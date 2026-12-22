import { Database } from 'sqlite';

/**
 * Фаза 3 системы скидок для юридических лиц:
 * - ролевые и персональные лимиты скидок (discount_role_limits)
 * - заявки на согласование повышенной скидки (discount_approval_requests)
 */
export async function up(db: Database): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS discount_role_limits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_type TEXT NOT NULL CHECK(target_type IN ('role', 'user')),
      target_key TEXT NOT NULL,
      max_manual_discount_percent REAL NOT NULL DEFAULT 10,
      max_total_discount_percent REAL NOT NULL DEFAULT 25,
      can_approve INTEGER NOT NULL DEFAULT 0,
      can_unlock_order_discount INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(target_type, target_key)
    );

    CREATE TABLE IF NOT EXISTS discount_approval_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      requested_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      approver_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      current_discount_percent REAL NOT NULL DEFAULT 0,
      auto_discount_percent REAL NOT NULL DEFAULT 0,
      requested_discount_percent REAL NOT NULL,
      order_subtotal REAL NOT NULL DEFAULT 0,
      estimated_discount_amount REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled', 'expired')),
      decision_comment TEXT,
      decided_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_discount_approval_order
      ON discount_approval_requests(order_id);
    CREATE INDEX IF NOT EXISTS idx_discount_approval_status
      ON discount_approval_requests(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_discount_approval_requester
      ON discount_approval_requests(requested_by_user_id, created_at DESC);
  `);

  const defaults: Array<[string, string, number, number, number, number, string]> = [
    ['role', 'admin', 25, 25, 1, 1, 'Полные права администратора'],
    ['role', 'manager', 10, 25, 0, 0, 'Менеджер: ручная скидка до 10%, выше — через согласование'],
    ['role', 'user', 5, 25, 0, 0, 'Оператор: ручная скидка до 5%, выше — через согласование'],
  ];
  for (const [targetType, targetKey, maxManual, maxTotal, canApprove, canUnlock, notes] of defaults) {
    await db.run(
      `INSERT OR IGNORE INTO discount_role_limits (
        target_type, target_key, max_manual_discount_percent, max_total_discount_percent,
        can_approve, can_unlock_order_discount, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      targetType,
      targetKey,
      maxManual,
      maxTotal,
      canApprove,
      canUnlock,
      notes,
    );
  }
}

export async function down(_db: Database): Promise<void> {
  console.log('down() skipped: SQLite destructive drop for legal discounts Phase 3 not applied');
}
