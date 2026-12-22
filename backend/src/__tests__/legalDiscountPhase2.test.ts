import { open, type Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import { getDb } from '../config/database';
import { up as migratePhase0 } from '../migrations/20261222110000_extend_price_types_for_channels_and_discounts';
import { up as migratePhase1 } from '../migrations/20261222160000_create_legal_discounts_phase1';
import { up as migratePhase2 } from '../migrations/20261222180000_create_legal_discounts_phase2';
import { calculateOrderLegalDiscounts } from '../modules/legal-discounts/legalDiscountEngine';
import {
  clearLegalDiscountSchemaCache,
  LegalDiscountRepository,
} from '../modules/legal-discounts/legalDiscountRepository';
import { LegalDiscountOrderService } from '../modules/legal-discounts/legalDiscountOrderService';
import { invalidateTableSchemaCache } from '../utils/tableSchemaCache';
import type {
  EnginePriceTypeInfo,
  LegalDiscountGlobalSettings,
  LegalDiscountProfile,
} from '../modules/legal-discounts/types';

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}));

const mockedGetDb = getDb as jest.MockedFunction<typeof getDb>;

const DEFAULT_PRICE_TYPES = new Map<string, EnginePriceTypeInfo>([
  ['standard', { key: 'standard', multiplier: 1, applyTarget: 'print_only', legalDiscountPolicy: 'allowed', isUrgent: false }],
  ['online', { key: 'online', multiplier: 0.825, applyTarget: 'print_only', legalDiscountPolicy: 'best_of', isUrgent: false }],
  ['promo', { key: 'promo', multiplier: 0.7, applyTarget: 'print_only', legalDiscountPolicy: 'forbidden', isUrgent: false }],
]);

const DEFAULT_SETTINGS: LegalDiscountGlobalSettings = {
  stackingMode: 'max',
  maxDiscountPercent: 25,
  minMarkupPercent: 30,
  marginMode: 'clamp',
};

function makeProfile(overrides: Partial<LegalDiscountProfile> = {}): LegalDiscountProfile {
  return {
    id: 1,
    customerId: 1,
    legalGroupId: null,
    contractNumber: 'P2-1',
    contractDate: null,
    validFrom: null,
    validTo: null,
    status: 'active',
    baseDiscountPercent: 10,
    priceTypeKey: null,
    turnoverScaleId: null,
    orderAmountScaleId: null,
    stackingMode: 'max',
    maxTotalDiscountPercent: null,
    excludeUrgent: true,
    excludeDesign: true,
    allowBonuses: false,
    marginMode: null,
    minMarkupPercent: null,
    notes: null,
    createdBy: null,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  };
}

async function createPhase2Db(): Promise<Database> {
  const db = await open({ filename: ':memory:', driver: sqlite3.Database });
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, role TEXT DEFAULT 'admin');
    INSERT INTO users (id, name, role) VALUES (1, 'Админ', 'admin');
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
      ('standard', 'Стандарт', 1.0, 1, 1),
      ('online', 'Онлайн', 0.825, 2, 1),
      ('promo', 'Промо', 0.7, 3, 1);
    CREATE TABLE product_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    INSERT INTO product_categories (id, name) VALUES (10, 'Визитки'), (20, 'Листовки');
    CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER NOT NULL, name TEXT NOT NULL);
    INSERT INTO products (id, category_id, name) VALUES (101, 10, 'Визитки 90x50'), (201, 20, 'Флаер A6');
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, company_name TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE order_statuses (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO order_statuses (id, name) VALUES (1, 'Оформлен'), (3, 'Выполнен');
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status INTEGER NOT NULL DEFAULT 1,
      customer_id INTEGER,
      discount_percent REAL DEFAULT 0,
      bonus_spent REAL NOT NULL DEFAULT 0,
      prepaymentAmount REAL DEFAULT 0,
      prepaymentStatus TEXT,
      payment_channel TEXT DEFAULT 'invoice',
      is_internal INTEGER NOT NULL DEFAULT 0,
      is_cancelled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      createdAt TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      orderId INTEGER NOT NULL,
      type TEXT NOT NULL,
      params TEXT NOT NULL DEFAULT '{}',
      price REAL NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 1,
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
  invalidateTableSchemaCache();
  clearLegalDiscountSchemaCache(db);
  mockedGetDb.mockResolvedValue(db as any);
  return db;
}

describe('Legal Discounts Phase 2', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createPhase2Db();
  });

  afterEach(async () => {
    if (db) {
      clearLegalDiscountSchemaCache(db);
      await db.close();
    }
  });

  test('1. Phase 2 migration is idempotent', async () => {
    await migratePhase2(db);
    const tables = await db.all<Array<{ name: string }>>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('legal_contract_price_rules', 'legal_promo_rules', 'legal_discount_audit_log')",
    );
    expect(tables.map((t) => t.name).sort()).toEqual([
      'legal_contract_price_rules',
      'legal_discount_audit_log',
      'legal_promo_rules',
    ]);
  });

  test('2. Contract rule specificity, exclude, fixed_unit_price, price_type_override, and stackable', () => {
    const profile = makeProfile({ baseDiscountPercent: 10, stackingMode: 'max' });
    const rules = [
      // Category rule: 5%
      {
        id: 1,
        profileId: 1,
        scopeType: 'category' as const,
        scopeId: 10,
        subtypeKey: null,
        ruleKind: 'percent_discount' as const,
        value: 5,
        priceTypeKey: null,
        minQuantity: null,
        maxQuantity: null,
        stackable: false,
        priority: 0,
        isActive: true,
        notes: null,
        createdAt: '',
        updatedAt: '',
      },
      // Product rule beats category: fixed 0.80 BYN / unit
      {
        id: 2,
        profileId: 1,
        scopeType: 'product' as const,
        scopeId: 101,
        subtypeKey: null,
        ruleKind: 'fixed_unit_price' as const,
        value: 0.8,
        priceTypeKey: null,
        minQuantity: null,
        maxQuantity: null,
        stackable: false,
        priority: 0,
        isActive: true,
        notes: null,
        createdAt: '',
        updatedAt: '',
      },
      // Subtype rule beats product: exclude!
      {
        id: 3,
        profileId: 1,
        scopeType: 'product_subtype' as const,
        scopeId: 101,
        subtypeKey: 'foil',
        ruleKind: 'exclude' as const,
        value: null,
        priceTypeKey: null,
        minQuantity: null,
        maxQuantity: null,
        stackable: false,
        priority: 0,
        isActive: true,
        notes: null,
        createdAt: '',
        updatedAt: '',
      },
      // Category 20: price_type_override -> promo (0.7)
      {
        id: 4,
        profileId: 1,
        scopeType: 'category' as const,
        scopeId: 20,
        subtypeKey: null,
        ruleKind: 'price_type_override' as const,
        value: null,
        priceTypeKey: 'promo',
        minQuantity: null,
        maxQuantity: null,
        stackable: false,
        priority: 0,
        isActive: true,
        notes: null,
        createdAt: '',
        updatedAt: '',
      },
    ];

    const res = calculateOrderLegalDiscounts({
      customerId: 1,
      legalGroupId: null,
      profile,
      orderAmountScale: null,
      turnoverScale: null,
      priceTypesByKey: DEFAULT_PRICE_TYPES,
      settings: DEFAULT_SETTINGS,
      contractRules: rules,
      items: [
        // Item 1: product 101 (no subtype) -> fixed 0.80 * 100 = 80 (beats category 5%)
        { id: 1, type: '101', productId: 101, categoryId: 10, quantity: 100, baseTotalCost: 100, baseUnitPrice: 1, params: {}, directCost: null },
        // Item 2: product 101 subtype foil -> excluded!
        { id: 2, type: '101', productId: 101, categoryId: 10, subtypeKey: 'foil', quantity: 100, baseTotalCost: 200, baseUnitPrice: 2, params: {}, directCost: null },
        // Item 3: product 201 category 20 -> price_type_override promo (0.7 -> 70)
        { id: 3, type: '201', productId: 201, categoryId: 20, quantity: 100, baseTotalCost: 100, baseUnitPrice: 1, params: {}, directCost: null },
      ],
    });

    expect(res.items[0].finalTotalCost).toBe(80);
    expect(res.items[0].reason).toBe('contract_fixed_price');
    expect(res.items[1].finalTotalCost).toBe(200);
    expect(res.items[1].reason).toBe('contract_rule_excluded');
    expect(res.items[2].finalTotalCost).toBe(70);
    expect(res.items[2].reason).toBe('contract_price_type_override');
    expect(res.eligibleBaseSubtotal).toBe(200); // excluded item doesn't inflate order_amount base
  });

  test('3. Margin Guard protects even fixed_unit_price and additive_on_top promos', () => {
    const profile = makeProfile({ baseDiscountPercent: 20, stackingMode: 'max' });
    const res = calculateOrderLegalDiscounts({
      customerId: 1,
      legalGroupId: null,
      profile,
      orderAmountScale: null,
      turnoverScale: null,
      priceTypesByKey: DEFAULT_PRICE_TYPES,
      settings: { ...DEFAULT_SETTINGS, maxDiscountPercent: 25, minMarkupPercent: 30, marginMode: 'clamp' },
      contractRules: [
        {
          id: 1,
          profileId: 1,
          scopeType: 'product',
          scopeId: 101,
          subtypeKey: null,
          ruleKind: 'fixed_unit_price',
          value: 0.5, // 50 BYN for 100 pcs, below directCost*1.3 = 91
          priceTypeKey: null,
          minQuantity: null,
          maxQuantity: null,
          stackable: false,
          priority: 0,
          isActive: true,
          notes: null,
          createdAt: '',
          updatedAt: '',
        },
      ],
      promoRules: [
        {
          id: 1,
          name: 'Предоплата +10%',
          code: 'PREPAY',
          ruleType: 'prepayment',
          discountPercent: 10,
          priority: 1,
          stackingMode: 'additive_on_top',
          conditions: { minPrepaymentPercent: 100 },
          validFrom: null,
          validTo: null,
          maxUses: null,
          usesCount: 0,
          isActive: true,
          notes: null,
          createdAt: '',
          updatedAt: '',
        },
      ],
      orderContext: { isPaid: true, prepaymentPercent: 100 },
      items: [
        { id: 1, type: '101', productId: 101, categoryId: 10, quantity: 100, baseTotalCost: 100, baseUnitPrice: 1, params: {}, directCost: 70 },
        { id: 2, type: '201', productId: 201, categoryId: 20, quantity: 100, baseTotalCost: 100, baseUnitPrice: 1, params: {}, directCost: null },
      ],
    });

    // Item 1 clamped to 70 * 1.30 = 91
    expect(res.items[0].finalTotalCost).toBe(91);
    expect(res.items[0].marginClamped).toBe(true);
    // Item 2: 20% + 10% additive_on_top, capped at 25% -> 75
    expect(res.chosenOrderDiscountPercent).toBe(25);
    expect(res.items[1].finalTotalCost).toBe(75);
  });

  test('4. Promo rules: first_legal_order, prepayment, item_volume, and exclusive profile disables promos', async () => {
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Акция')");
    const custId = Number(cust.lastID);

    await LegalDiscountRepository.createPromoRule(db, {
      name: 'Первый заказ 10%',
      ruleType: 'first_legal_order',
      discountPercent: 10,
      stackingMode: 'max',
      isActive: true,
    });
    await LegalDiscountRepository.createPromoRule(db, {
      name: 'За тираж 500+ ещё 5%',
      ruleType: 'item_volume',
      discountPercent: 5,
      stackingMode: 'additive_on_top',
      conditions: { minQuantity: 500 },
      isActive: true,
    });

    const ord1 = await db.run('INSERT INTO orders (status, customer_id) VALUES (1, ?)', custId);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, '101', ?, 1, 500)",
      ord1.lastID,
      JSON.stringify({ productId: 101, storedTotalCost: 500 }),
    );
    const res1 = await LegalDiscountOrderService.recalculateOrderLegalDiscount(Number(ord1.lastID), { db });
    expect(res1.applied).toBe(true);
    // 10% first_legal_order + 5% item_volume = 15% -> 425
    expect(res1.breakdown?.totalFinalSubtotal).toBe(425);

    // Second order -> first_legal_order no longer applies, item_volume applies to qty 500
    const ord2 = await db.run('INSERT INTO orders (status, customer_id) VALUES (1, ?)', custId);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, '101', ?, 1, 100)",
      ord2.lastID,
      JSON.stringify({ productId: 101, storedTotalCost: 100 }),
    );
    const res2 = await LegalDiscountOrderService.recalculateOrderLegalDiscount(Number(ord2.lastID), { db });
    expect(res2.applied).toBe(false);
    expect(res2.breakdown?.totalDiscountAmount).toBe(0);

    // Exclusive profile disables promos
    await LegalDiscountRepository.createProfile(db, {
      customerId: custId,
      baseDiscountPercent: 7,
      stackingMode: 'exclusive',
      status: 'active',
    });
    const res3 = await LegalDiscountOrderService.recalculateOrderLegalDiscount(Number(ord1.lastID), { db });
    expect(res3.breakdown?.chosenOrderDiscountPercent).toBe(7);
    expect(res3.breakdown?.totalFinalSubtotal).toBe(465);
  });

  test('5. Audit log records lock/unlock and manual mutations', async () => {
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Аудит')");
    const ord = await db.run('INSERT INTO orders (status, customer_id) VALUES (1, ?)', cust.lastID);
    const orderId = Number(ord.lastID);

    await LegalDiscountOrderService.setOrderDiscountLock(orderId, {
      locked: true,
      reason: 'Проверка',
      actor: { id: 1, role: 'admin' },
      db,
    });
    await LegalDiscountOrderService.setOrderDiscountLock(orderId, {
      locked: false,
      reason: 'Корректировка',
      actor: { id: 1, role: 'admin' },
      db,
    });

    const entries = await LegalDiscountRepository.listAuditLog(db, {
      entityType: 'order_discount_lock',
      entityId: orderId,
    });
    expect(entries.length).toBe(2);
    expect(entries[0].action).toBe('unlock');
    expect(entries[0].userName).toBe('Админ');
    expect(entries[0].reason).toBe('Корректировка');
    expect(entries[1].action).toBe('lock');
  });
});
