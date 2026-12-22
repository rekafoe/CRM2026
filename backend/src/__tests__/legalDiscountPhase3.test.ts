import { open, type Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import { getDb } from '../config/database';
import { up as migratePhase0 } from '../migrations/20261222110000_extend_price_types_for_channels_and_discounts';
import { up as migratePhase1 } from '../migrations/20261222160000_create_legal_discounts_phase1';
import { up as migratePhase2 } from '../migrations/20261222180000_create_legal_discounts_phase2';
import { up as migratePhase3 } from '../migrations/20261222200000_create_legal_discounts_phase3';
import {
  clearLegalDiscountSchemaCache,
  LegalDiscountRepository,
} from '../modules/legal-discounts/legalDiscountRepository';
import { LegalDiscountOrderService } from '../modules/legal-discounts/legalDiscountOrderService';
import { OrderService } from '../modules/orders/services/orderService';
import { invalidateTableSchemaCache } from '../utils/tableSchemaCache';

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}));

const mockedGetDb = getDb as jest.MockedFunction<typeof getDb>;

async function createPhase3Db(): Promise<Database> {
  const db = await open({ filename: ':memory:', driver: sqlite3.Database });
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, role TEXT DEFAULT 'user');
    INSERT INTO users (id, name, role) VALUES
      (1, 'Админ', 'admin'),
      (2, 'Менеджер', 'manager'),
      (3, 'Оператор', 'user');
    CREATE TABLE user_inbox_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      payload TEXT,
      actor_user_id INTEGER,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      read_at TEXT
    );
    CREATE TABLE crm_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE price_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      multiplier REAL NOT NULL DEFAULT 1,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO price_types (key, name, multiplier, sort_order, is_active) VALUES
      ('standard', 'Стандарт', 1.0, 1, 1);
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, company_name TEXT, first_name TEXT, last_name TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE order_statuses (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO order_statuses (id, name) VALUES (1, 'Оформлен'), (3, 'Выполнен');
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT,
      status INTEGER NOT NULL DEFAULT 1,
      customer_id INTEGER,
      discount_percent REAL DEFAULT 0,
      bonus_spent REAL NOT NULL DEFAULT 0,
      prepaymentAmount REAL DEFAULT 0,
      prepaymentStatus TEXT,
      prepaymentUpdatedAt TEXT,
      payment_channel TEXT DEFAULT 'invoice',
      is_internal INTEGER NOT NULL DEFAULT 0,
      is_cancelled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      createdAt TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      orderId INTEGER NOT NULL,
      type TEXT NOT NULL,
      params TEXT NOT NULL DEFAULT '{}',
      price REAL NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 1,
      printerId INTEGER,
      sheets INTEGER DEFAULT 0,
      sides INTEGER DEFAULT 1
    );
    CREATE TABLE order_activity_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      message TEXT,
      user_id INTEGER,
      meta_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  await migratePhase0(db);
  await migratePhase1(db);
  await migratePhase2(db);
  await migratePhase3(db);
  invalidateTableSchemaCache();
  clearLegalDiscountSchemaCache(db);
  mockedGetDb.mockResolvedValue(db as any);
  return db;
}

describe('Legal Discounts Phase 3', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createPhase3Db();
  });

  afterEach(async () => {
    if (db) {
      clearLegalDiscountSchemaCache(db);
      await db.close();
    }
  });

  test('1. Migration is idempotent and seeds default role limits', async () => {
    await migratePhase3(db);
    const limits = await LegalDiscountRepository.listRoleLimits(db);
    const byKey = new Map(limits.map((l) => [`${l.targetType}:${l.targetKey}`, l]));
    expect(byKey.get('role:admin')?.maxManualDiscountPercent).toBe(25);
    expect(byKey.get('role:admin')?.canApprove).toBe(true);
    expect(byKey.get('role:manager')?.maxManualDiscountPercent).toBe(10);
    expect(byKey.get('role:manager')?.canApprove).toBe(false);
    expect(byKey.get('role:user')?.maxManualDiscountPercent).toBe(5);
  });

  test('2. Personal user limit overrides role limit', async () => {
    await LegalDiscountRepository.upsertRoleLimit(db, {
      targetType: 'user',
      targetKey: '2',
      maxManualDiscountPercent: 18,
      canApprove: true,
      canUnlockOrderDiscount: true,
    });
    const eff = await LegalDiscountRepository.resolveEffectiveRoleLimit(db, { id: 2, role: 'manager' });
    expect(eff.maxManualDiscountPercent).toBe(18);
    expect(eff.canApprove).toBe(true);
    expect(eff.canUnlockOrderDiscount).toBe(true);
    expect(eff.matchedTargetType).toBe('user');
  });

  test('3. OrderService.updateOrderDiscount enforces role limits and restores base prices on manual override', async () => {
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Лимит')");
    await LegalDiscountRepository.createProfile(db, {
      customerId: Number(cust.lastID),
      baseDiscountPercent: 10,
      status: 'active',
    });
    const ord = await db.run("INSERT INTO orders (number, status, customer_id) VALUES ('ORD-1', 1, ?)", cust.lastID);
    const orderId = Number(ord.lastID);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 10, 100)",
      orderId,
      JSON.stringify({ productName: 'Визитки', priceType: 'standard', storedTotalCost: 1000 }),
    );
    await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });

    // Manager tries 15% -> blocked with DISCOUNT_LIMIT_EXCEEDED
    await expect(
      OrderService.updateOrderDiscount(orderId, 15, { id: 2, role: 'manager' }),
    ).rejects.toMatchObject({ code: 'DISCOUNT_LIMIT_EXCEEDED', status: 403 });

    // Manager sets 10% -> allowed, restores item base price from 900 back to 1000 (no double discount!)
    await OrderService.updateOrderDiscount(orderId, 10, { id: 2, role: 'manager' });
    const itemAfter = await db.get<any>('SELECT price, params FROM items WHERE orderId = ?', orderId);
    expect(itemAfter.price).toBe(10);
    expect(JSON.parse(itemAfter.params).storedTotalCost).toBe(1000);
    expect(JSON.parse(itemAfter.params).legalDiscount).toBeUndefined();

    // Admin sets 20% -> allowed
    await OrderService.updateOrderDiscount(orderId, 20, { id: 1, role: 'admin' });
    const ordAfter = await db.get<any>('SELECT discount_percent, discount_source FROM orders WHERE id = ?', orderId);
    expect(ordAfter.discount_percent).toBe(20);
    expect(ordAfter.discount_source).toBe('manual');
  });

  test('4. Full approval workflow notifies admin, blocks unauthorized, applies discount without double discounting or touching prepayment', async () => {
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Заявка')");
    await LegalDiscountRepository.createProfile(db, {
      customerId: Number(cust.lastID),
      baseDiscountPercent: 5,
      status: 'active',
    });
    const ord = await db.run(
      "INSERT INTO orders (number, status, customer_id, prepaymentAmount, prepaymentUpdatedAt, prepaymentStatus) VALUES ('ORD-2', 1, ?, 100, '2026-05-01 10:00:00', 'paid')",
      cust.lastID,
    );
    const orderId = Number(ord.lastID);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 10, 100)",
      orderId,
      JSON.stringify({ storedTotalCost: 1000 }),
    );
    await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });

    // Manager requests 15%
    const req = await LegalDiscountOrderService.requestDiscountApproval(orderId, {
      requestedDiscountPercent: 15,
      reason: 'Крупный тендер',
      actor: { id: 2, role: 'manager' },
      db,
    });
    expect(req.status).toBe('pending');
    expect(req.orderSubtotal).toBe(1000);
    expect(req.estimatedDiscountAmount).toBe(150);

    // Admin received inbox notification
    const adminNotifs = await db.all<any[]>('SELECT type, user_id FROM user_inbox_notifications WHERE user_id = 1');
    expect(adminNotifs.some((n) => n.type === 'discount_approval_requested')).toBe(true);

    // Duplicate pending request blocked (409)
    await expect(
      LegalDiscountOrderService.requestDiscountApproval(orderId, {
        requestedDiscountPercent: 18,
        reason: 'Повтор',
        actor: { id: 2, role: 'manager' },
        db,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Unauthorized manager cannot approve (403)
    await expect(
      LegalDiscountOrderService.decideDiscountApproval(req.id, {
        decision: 'approved',
        actor: { id: 2, role: 'manager' },
        db,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin approves
    const decided = await LegalDiscountOrderService.decideDiscountApproval(req.id, {
      decision: 'approved',
      comment: 'Согласовано',
      actor: { id: 1, role: 'admin' },
      db,
    });
    expect(decided.status).toBe('approved');
    expect(decided.approverUserId).toBe(1);

    const ordRow = await db.get<any>(
      'SELECT discount_percent, discount_source, prepaymentAmount, prepaymentUpdatedAt FROM orders WHERE id = ?',
      orderId,
    );
    expect(ordRow.discount_percent).toBe(15);
    expect(ordRow.discount_source).toBe('approved_override');
    expect(ordRow.prepaymentAmount).toBe(100);
    expect(ordRow.prepaymentUpdatedAt).toBe('2026-05-01 10:00:00');

    // Base price restored (1000, not 950)
    const item = await db.get<any>('SELECT price, params FROM items WHERE orderId = ?', orderId);
    expect(JSON.parse(item.params).storedTotalCost).toBe(1000);
    expect(item.price).toBe(10);

    // Manager notified of decision
    const mgrNotifs = await db.all<any[]>('SELECT type FROM user_inbox_notifications WHERE user_id = 2');
    expect(mgrNotifs.some((n) => n.type === 'discount_approval_decided')).toBe(true);

    // Audit entry recorded
    const audit = await LegalDiscountRepository.listAuditLog(db, {
      entityType: 'approval_request',
      entityId: req.id,
    });
    expect(audit.some((a) => a.action === 'approved')).toBe(true);
  });

  test('5. Reject, cancel, and delegated unlock permission', async () => {
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Отмена')");
    const ord = await db.run('INSERT INTO orders (status, customer_id) VALUES (1, ?)', cust.lastID);
    const orderId = Number(ord.lastID);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 10, 100)",
      orderId,
      JSON.stringify({ storedTotalCost: 1000 }),
    );

    const req1 = await LegalDiscountOrderService.requestDiscountApproval(orderId, {
      requestedDiscountPercent: 20,
      reason: 'Тест отзыва',
      actor: { id: 2, role: 'manager' },
      db,
    });
    const cancelled = await LegalDiscountOrderService.cancelDiscountApproval(req1.id, {
      actor: { id: 2, role: 'manager' },
      db,
    });
    expect(cancelled.status).toBe('cancelled');

    const req2 = await LegalDiscountOrderService.requestDiscountApproval(orderId, {
      requestedDiscountPercent: 20,
      reason: 'Тест отклонения',
      actor: { id: 2, role: 'manager' },
      db,
    });
    const rejected = await LegalDiscountOrderService.decideDiscountApproval(req2.id, {
      decision: 'rejected',
      comment: 'Низкая маржа',
      actor: { id: 1, role: 'admin' },
      db,
    });
    expect(rejected.status).toBe('rejected');

    const ordRow = await db.get<any>('SELECT discount_percent FROM orders WHERE id = ?', orderId);
    expect(ordRow.discount_percent).toBe(0);

    // Delegated unlock permission lets non-admin user unlock
    await LegalDiscountOrderService.setOrderDiscountLock(orderId, {
      locked: true,
      reason: 'lock',
      actor: { id: 1, role: 'admin' },
      db,
    });
    await LegalDiscountRepository.upsertRoleLimit(db, {
      targetType: 'user',
      targetKey: '2',
      maxManualDiscountPercent: 10,
      canUnlockOrderDiscount: true,
    });
    const unlocked = await LegalDiscountOrderService.setOrderDiscountLock(orderId, {
      locked: false,
      reason: 'Срочная правка',
      actor: { id: 2, role: 'manager' },
      db,
    });
    expect(unlocked.locked).toBe(false);
  });
});
