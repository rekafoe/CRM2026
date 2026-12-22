import { open, type Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import { getDb } from '../config/database';
import { up as migratePhase0 } from '../migrations/20261222110000_extend_price_types_for_channels_and_discounts';
import { up as migratePhase1 } from '../migrations/20261222160000_create_legal_discounts_phase1';
import { up as migrateIssuedDocs } from '../migrations/20261027190000_issued_documents_and_vat_rate';
import {
  calculateOrderLegalDiscounts,
  combineDiscountCandidates,
} from '../modules/legal-discounts/legalDiscountEngine';
import {
  clearLegalDiscountSchemaCache as clearRepoCache,
  LegalDiscountRepository,
} from '../modules/legal-discounts/legalDiscountRepository';
import { LegalDiscountOrderService } from '../modules/legal-discounts/legalDiscountOrderService';
import { buildTnDocumentRows } from '../services/tnDocumentRows';
import { issueOrReuse } from '../services/issuedDocumentService';
import { OrderService } from '../modules/orders/services/orderService';
import { invalidateTableSchemaCache } from '../utils/tableSchemaCache';
import { computeOrderAmounts } from '../utils/orderAmounts';
import type { EnginePriceTypeInfo, LegalDiscountGlobalSettings } from '../modules/legal-discounts/types';

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}));

const mockedGetDb = getDb as jest.MockedFunction<typeof getDb>;

async function createTestDb(): Promise<Database> {
  const db = await open({ filename: ':memory:', driver: sqlite3.Database });
  await db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      email TEXT,
      role TEXT DEFAULT 'user',
      name_genitive TEXT,
      signing_basis TEXT
    );
    CREATE TABLE crm_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE price_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      multiplier REAL NOT NULL DEFAULT 1,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    INSERT INTO price_types (key, name, multiplier, sort_order, is_active) VALUES
      ('standard', 'Стандарт', 1.0, 1, 1),
      ('online', 'Онлайн', 0.825, 2, 1),
      ('urgent', 'Срочно', 1.5, 3, 1),
      ('promo', 'Промо', 0.7, 4, 1),
      ('special', 'Спеццена', 0.55, 5, 1);

    CREATE TABLE customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK(type IN ('individual', 'legal')),
      first_name TEXT,
      last_name TEXT,
      company_name TEXT,
      manager_user_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE customer_legal_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      paid_at TEXT NOT NULL,
      notes TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE customer_legal_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      document_kind TEXT NOT NULL,
      issued_at TEXT,
      returned_at TEXT,
      notes TEXT,
      order_id INTEGER,
      issued_document_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE order_statuses (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT,
      color TEXT,
      sort_order INTEGER DEFAULT 0
    );
    INSERT INTO order_statuses (id, name, sort_order) VALUES
      (0, 'Ожидает', 0),
      (1, 'Оформлен', 1),
      (2, 'В работе', 2),
      (3, 'Выполнен', 3),
      (6, 'Завершён', 6);
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT,
      status INTEGER NOT NULL DEFAULT 1,
      customer_id INTEGER,
      userId INTEGER,
      source TEXT DEFAULT 'crm',
      discount_percent REAL DEFAULT 0,
      bonus_spent REAL NOT NULL DEFAULT 0,
      prepaymentAmount REAL DEFAULT 0,
      prepaymentStatus TEXT,
      prepaymentUpdatedAt TEXT,
      paymentMethod TEXT,
      payment_channel TEXT DEFAULT 'invoice',
      is_internal INTEGER NOT NULL DEFAULT 0,
      is_cancelled INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now')),
      updatedAt TEXT DEFAULT (datetime('now')),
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
      sides INTEGER DEFAULT 1,
      waste INTEGER DEFAULT 0,
      clicks INTEGER DEFAULT 0
    );
    CREATE TABLE materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      purchase_price REAL
    );
    CREATE TABLE print_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technology_code TEXT NOT NULL,
      counter_unit TEXT NOT NULL,
      m2_pricing_kind TEXT,
      sheet_width_mm REAL,
      sheet_height_mm REAL,
      cost_per_impression REAL,
      cost_bw_per_meter REAL,
      cost_color_per_meter REAL,
      cost_color_per_m2 REAL,
      cost_white_per_m2 REAL,
      cost_varnish_per_m2 REAL,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT
    );
    CREATE TABLE order_activity_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      message TEXT,
      old_value TEXT,
      new_value TEXT,
      comment TEXT,
      user_id INTEGER,
      meta_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  await migrateIssuedDocs(db);
  await migratePhase0(db);
  await migratePhase1(db);
  invalidateTableSchemaCache();
  clearRepoCache(db);
  mockedGetDb.mockResolvedValue(db as any);
  return db;
}

const DEFAULT_PRICE_TYPES = new Map<string, EnginePriceTypeInfo>([
  ['standard', { key: 'standard', multiplier: 1, applyTarget: 'print_only', legalDiscountPolicy: 'allowed', isUrgent: false }],
  ['online', { key: 'online', multiplier: 0.825, applyTarget: 'print_only', legalDiscountPolicy: 'best_of', isUrgent: false }],
  ['urgent', { key: 'urgent', multiplier: 1.5, applyTarget: 'print_only', legalDiscountPolicy: 'forbidden', isUrgent: true }],
  ['promo', { key: 'promo', multiplier: 0.7, applyTarget: 'print_only', legalDiscountPolicy: 'forbidden', isUrgent: false }],
  ['special', { key: 'special', multiplier: 0.55, applyTarget: 'print_only', legalDiscountPolicy: 'forbidden', isUrgent: false }],
]);

const DEFAULT_SETTINGS: LegalDiscountGlobalSettings = {
  stackingMode: 'max',
  maxDiscountPercent: 25,
  minMarkupPercent: 30,
  marginMode: 'clamp',
};

describe('Legal Discounts Phase 1', () => {
  let db: Database;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    if (db) {
      clearRepoCache(db);
      await db.close();
    }
  });

  test('1. Migration is idempotent and seeds safe inactive template scales and default settings', async () => {
    await migratePhase1(db); // re-run must succeed cleanly
    const settings = await LegalDiscountRepository.getGlobalSettings(db);
    expect(settings).toEqual({
      stackingMode: 'max',
      maxDiscountPercent: 25,
      minMarkupPercent: 30,
      marginMode: 'clamp',
    });

    const scales = await LegalDiscountRepository.listScales(db);
    expect(scales.length).toBe(2);
    expect(scales.every((s) => !s.isActive && !s.isDefault)).toBe(true);
    const turnoverScale = scales.find((s) => s.scaleType === 'cumulative_turnover')!;
    expect(turnoverScale.periodKind).toBe('calendar_quarter');
    expect(turnoverScale.holdPreviousPeriod).toBe(true);
    expect(turnoverScale.turnoverBasis).toBe('completed_or_paid');

    // Legal entity without active contract or active default scales gets 0% discount
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Тест')");
    const ord = await db.run("INSERT INTO orders (status, customer_id) VALUES (1, ?)", cust.lastID);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'business_cards', ?, 10, 100)",
      ord.lastID,
      JSON.stringify({ productName: 'Визитки', priceType: 'standard', storedTotalCost: 1000 }),
    );
    const res = await LegalDiscountOrderService.recalculateOrderLegalDiscount(Number(ord.lastID), { db });
    expect(res.applied).toBe(false);
    expect(res.reason).toBe('no_discount');
    expect(res.breakdown?.totalDiscountAmount).toBe(0);
  });

  test('2. Mixed order applies discount per item only and preserves TN-2 totals without drift', async () => {
    const cust = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Смешанный')");
    await LegalDiscountRepository.createProfile(db, {
      customerId: Number(cust.lastID),
      contractNumber: 'Д-10',
      baseDiscountPercent: 10,
      status: 'active',
    });

    const ord = await db.run(
      "INSERT INTO orders (status, customer_id, prepaymentAmount, prepaymentStatus) VALUES (1, ?, 200, 'paid')",
      cust.lastID,
    );
    const orderId = Number(ord.lastID);

    // 1) Визитки standard 1000 BYN -> скидка 10% -> 900 BYN
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'business_cards', ?, 10, 100)",
      orderId,
      JSON.stringify({ productName: 'Визитки', priceType: 'standard', storedTotalCost: 1000 }),
    );
    // 2) Срочные флаеры urgent 500 BYN -> без скидки -> 500 BYN
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'flyers', ?, 5, 100)",
      orderId,
      JSON.stringify({ productName: 'Флаеры', priceType: 'urgent', storedTotalCost: 500 }),
    );
    // 3) Макет design 100 BYN -> без скидки -> 100 BYN
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'design', ?, 100, 1)",
      orderId,
      JSON.stringify({ productName: 'Макет визитки', storedTotalCost: 100 }),
    );

    const res = await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });
    expect(res.applied).toBe(true);
    expect(res.breakdown?.totalBaseSubtotal).toBe(1600);
    expect(res.breakdown?.totalFinalSubtotal).toBe(1500);
    expect(res.breakdown?.totalDiscountAmount).toBe(100);

    const orderRow = await db.get<any>('SELECT discount_percent, discount_source, prepaymentAmount FROM orders WHERE id = ?', orderId);
    expect(orderRow.discount_percent).toBe(0);
    expect(orderRow.discount_source).toBe('auto_legal');
    expect(orderRow.prepaymentAmount).toBe(200);

    const itemRows = await db.all<any[]>('SELECT * FROM items WHERE orderId = ? ORDER BY id ASC', orderId);
    expect(itemRows[0].price).toBeCloseTo(9, 4);
    expect(JSON.parse(itemRows[0].params).baseTotalCost).toBe(1000);
    expect(JSON.parse(itemRows[0].params).storedTotalCost).toBe(900);
    expect(itemRows[1].price).toBe(5);
    expect(JSON.parse(itemRows[1].params).storedTotalCost).toBe(500);
    expect(itemRows[2].price).toBe(100);
    expect(JSON.parse(itemRows[2].params).storedTotalCost).toBe(100);

    // TN-2 drops design item and keeps exact discounted goods sum: 900 + 500 = 1400
    const tn = buildTnDocumentRows(
      itemRows.map((r) => ({
        orderId,
        price: r.price,
        quantity: r.quantity,
        params: r.params,
        type: r.type,
      })),
      () => Number(orderRow.discount_percent || 0),
    );
    expect(tn.totalAmount).toBe(1400);
    expect(tn.orderTotals.get(orderId)).toBe(1400);
    expect(tn.orderItems.find((row) => row.name === 'Визитки')?.amount).toBe(900);
    expect(tn.orderItems.find((row) => row.name === 'Флаеры')?.amount).toBe(500);
  });

  test('3. best_of for online tariff picks better price without double discounting', () => {
    const baseItem = {
      id: 1,
      type: 'flyers',
      quantity: 100,
      baseTotalCost: 100,
      baseUnitPrice: 1,
      params: {
        productName: 'Листовки',
        priceType: 'online',
        pricingBreakdown: { printCost: 82.5 },
      },
      directCost: null,
    };

    // Standard equivalent = (100 - 82.5) + 82.5 / 0.825 = 117.5
    // Case A: 10% contract -> 117.5 * 0.9 = 105.75 > 100 -> keep online price 100
    const resA = calculateOrderLegalDiscounts({
      customerId: 1,
      legalGroupId: null,
      items: [baseItem],
      profile: {
        id: 1,
        customerId: 1,
        legalGroupId: null,
        contractNumber: 'A',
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
      },
      orderAmountScale: null,
      turnoverScale: null,
      priceTypesByKey: DEFAULT_PRICE_TYPES,
      settings: DEFAULT_SETTINGS,
    });
    expect(resA.items[0].finalTotalCost).toBe(100);
    expect(resA.items[0].effectivePercent).toBe(0);
    expect(resA.items[0].reason).toBe('best_of_kept_price_type');

    // Case B: 20% contract -> 117.5 * 0.8 = 94 < 100 -> legal discount wins!
    const resB = calculateOrderLegalDiscounts({
      customerId: 1,
      legalGroupId: null,
      items: [baseItem],
      profile: {
        id: 2,
        customerId: 1,
        legalGroupId: null,
        contractNumber: 'B',
        contractDate: null,
        validFrom: null,
        validTo: null,
        status: 'active',
        baseDiscountPercent: 20,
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
      },
      orderAmountScale: null,
      turnoverScale: null,
      priceTypesByKey: DEFAULT_PRICE_TYPES,
      settings: DEFAULT_SETTINGS,
    });
    expect(resB.items[0].finalTotalCost).toBe(94);
    expect(resB.items[0].discountAmount).toBe(6);
    expect(resB.items[0].reason).toBe('best_of_legal_discount_won');
  });

  test('4. Stacking modes (max, cascade, exclusive) and global/profile caps', () => {
    const candidates = [
      { kind: 'profile_base' as const, label: 'Договор', percent: 10, applied: false },
      { kind: 'order_amount_scale' as const, label: 'Сумма', percent: 15, applied: false },
    ];

    expect(combineDiscountCandidates(candidates, 'max', 25).percent).toBe(15);
    expect(combineDiscountCandidates(candidates, 'cascade', 25).percent).toBe(23.5);
    expect(combineDiscountCandidates(candidates, 'exclusive', 25).percent).toBe(10);

    // Cascade with two 10% candidates -> 19%
    expect(
      combineDiscountCandidates(
        [
          { kind: 'profile_base', label: 'Договор', percent: 10, applied: false },
          { kind: 'cumulative_turnover_scale', label: 'Оборот', percent: 10, applied: false },
        ],
        'cascade',
        25,
      ).percent,
    ).toBe(19);

    // Cap enforcement
    expect(combineDiscountCandidates(candidates, 'cascade', 18).percent).toBe(18);
  });

  test('5. Margin Guard respects clamp, require_approval, warn_only, and never raises price', () => {
    const makeInput = (baseTotalCost: number, marginMode: 'clamp' | 'require_approval' | 'warn_only') => ({
      customerId: 1,
      legalGroupId: null,
      items: [
        {
          id: 1,
          type: 'cards',
          quantity: 100,
          baseTotalCost,
          baseUnitPrice: baseTotalCost / 100,
          params: { productName: 'Карточки', priceType: 'standard' },
          directCost: 70, // minAllowedPrice = 70 * 1.30 = 91
        },
      ],
      profile: {
        id: 1,
        customerId: 1,
        legalGroupId: null,
        contractNumber: 'M-1',
        contractDate: null,
        validFrom: null,
        validTo: null,
        status: 'active' as const,
        baseDiscountPercent: 15, // 100 -> 85 < 91
        priceTypeKey: null,
        turnoverScaleId: null,
        orderAmountScaleId: null,
        stackingMode: 'max' as const,
        maxTotalDiscountPercent: null,
        excludeUrgent: true,
        excludeDesign: true,
        allowBonuses: false,
        marginMode,
        minMarkupPercent: 30,
        notes: null,
        createdBy: null,
        createdAt: '',
        updatedAt: '',
      },
      orderAmountScale: null,
      turnoverScale: null,
      priceTypesByKey: DEFAULT_PRICE_TYPES,
      settings: DEFAULT_SETTINGS,
    });

    const clamped = calculateOrderLegalDiscounts(makeInput(100, 'clamp'));
    expect(clamped.items[0].finalTotalCost).toBe(91);
    expect(clamped.items[0].effectivePercent).toBe(9);
    expect(clamped.items[0].marginClamped).toBe(true);
    expect(clamped.requiresApproval).toBe(false);

    const approval = calculateOrderLegalDiscounts(makeInput(100, 'require_approval'));
    expect(approval.items[0].finalTotalCost).toBe(91);
    expect(approval.items[0].marginClamped).toBe(true);
    expect(approval.requiresApproval).toBe(true);

    const warned = calculateOrderLegalDiscounts(makeInput(100, 'warn_only'));
    expect(warned.items[0].finalTotalCost).toBe(85);
    expect(warned.items[0].marginWarning).toBe(true);
    expect(warned.items[0].marginClamped).toBe(false);

    // Base price already below minAllowedPrice -> must stay at 85, never increase to 91
    const alreadyBelow = calculateOrderLegalDiscounts(makeInput(85, 'clamp'));
    expect(alreadyBelow.items[0].finalTotalCost).toBe(85);
    expect(alreadyBelow.items[0].effectivePercent).toBe(0);
  });

  test('6. Cumulative turnover enforces anti-abuse completed_or_paid, holding aggregation, and quarterly level-hold', async () => {
    const group = await LegalDiscountRepository.createGroup(db, {
      name: 'Холдинг Альфа',
      aggregateTurnover: true,
    });
    const c1 = await db.run(
      "INSERT INTO customers (type, company_name, legal_group_id) VALUES ('legal', 'Альфа 1', ?)",
      group.id,
    );
    const c2 = await db.run(
      "INSERT INTO customers (type, company_name, legal_group_id) VALUES ('legal', 'Альфа 2', ?)",
      group.id,
    );
    const scale = await LegalDiscountRepository.createScale(db, {
      name: 'Квартальная',
      scaleType: 'cumulative_turnover',
      periodKind: 'calendar_quarter',
      holdPreviousPeriod: true,
      turnoverBasis: 'completed_or_paid',
      isDefault: true,
      isActive: true,
      tiers: [
        { minThreshold: 3000, maxThreshold: 10000, discountPercent: 5, label: '5%' },
        { minThreshold: 10000, maxThreshold: 25000, discountPercent: 10, label: '10%' },
        { minThreshold: 25000, maxThreshold: null, discountPercent: 15, label: '15%' },
      ],
    });

    const refDate = new Date('2026-05-15T12:00:00Z'); // Q2 2026; prev = Q1 2026

    // Unpaid non-completed order in Q2 -> must NOT count
    const fakeOrd = await db.run(
      "INSERT INTO orders (status, customer_id, created_at, createdAt) VALUES (1, ?, '2026-05-01 10:00:00', '2026-05-01 10:00:00')",
      c1.lastID,
    );
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'banners', ?, 100, 300)",
      fakeOrd.lastID,
      JSON.stringify({ storedTotalCost: 30000 }),
    );

    // Completed order in Q1 for c2 (12000 BYN) -> level-hold grants 10% in Q2
    const q1Ord = await db.run(
      "INSERT INTO orders (status, customer_id, created_at, createdAt) VALUES (3, ?, '2026-02-10 10:00:00', '2026-02-10 10:00:00')",
      c2.lastID,
    );
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 12, 1000)",
      q1Ord.lastID,
      JSON.stringify({ storedTotalCost: 12000 }),
    );

    // Small paid order in Q2 for c1 (500 BYN)
    const q2Ord = await db.run(
      "INSERT INTO orders (status, customer_id, prepaymentStatus, prepaymentAmount, created_at, createdAt) VALUES (1, ?, 'paid', 500, '2026-05-05 10:00:00', '2026-05-05 10:00:00')",
      c1.lastID,
    );
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 5, 100)",
      q2Ord.lastID,
      JSON.stringify({ storedTotalCost: 500 }),
    );

    const targetOrd = await db.run(
      "INSERT INTO orders (status, customer_id, created_at, createdAt) VALUES (1, ?, '2026-05-15 10:00:00', '2026-05-15 10:00:00')",
      c1.lastID,
    );
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 10, 100)",
      targetOrd.lastID,
      JSON.stringify({ productName: 'Визитки', priceType: 'standard', storedTotalCost: 1000 }),
    );

    const res1 = await LegalDiscountOrderService.recalculateOrderLegalDiscount(Number(targetOrd.lastID), {
      db,
      referenceDate: refDate,
    });
    expect(res1.applied).toBe(true);
    expect(res1.breakdown?.turnoverSnapshot?.currentPeriodTurnover).toBe(500);
    expect(res1.breakdown?.turnoverSnapshot?.previousPeriodTurnover).toBe(12000);
    expect(res1.breakdown?.turnoverSnapshot?.effectiveTurnover).toBe(12000);
    expect(res1.breakdown?.chosenOrderDiscountPercent).toBe(10);

    // Bank payment in Q2 of 26000 BYN -> instant upgrade to 15%!
    await db.run(
      "INSERT INTO customer_legal_payments (customer_id, amount, paid_at) VALUES (?, 26000, '2026-05-12 10:00:00')",
      c2.lastID,
    );
    const res2 = await LegalDiscountOrderService.recalculateOrderLegalDiscount(Number(targetOrd.lastID), {
      db,
      referenceDate: refDate,
    });
    expect(res2.breakdown?.turnoverSnapshot?.effectiveTurnover).toBe(26000);
    expect(res2.breakdown?.chosenOrderDiscountPercent).toBe(15);
    expect(res2.breakdown?.totalFinalSubtotal).toBe(850);
    expect(scale.id).toBeGreaterThan(0);
  });

  test('7. Lifecycle: idempotency, customer switch restores base, prepayment untouched, lock/unlock, negative markup preserved', async () => {
    const legal = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Цикл')");
    const indiv = await db.run("INSERT INTO customers (type, first_name) VALUES ('individual', 'Иван')");
    await LegalDiscountRepository.createProfile(db, {
      customerId: Number(legal.lastID),
      baseDiscountPercent: 10,
      status: 'active',
    });

    const ord = await db.run(
      "INSERT INTO orders (status, customer_id, prepaymentAmount, prepaymentUpdatedAt, prepaymentStatus) VALUES (1, ?, 150, '2026-05-01 12:00:00', 'paid')",
      legal.lastID,
    );
    const orderId = Number(ord.lastID);
    await db.run(
      "INSERT INTO items (orderId, type, params, price, quantity) VALUES (?, 'cards', ?, 10, 100)",
      orderId,
      JSON.stringify({ productName: 'Визитки', priceType: 'standard', storedTotalCost: 1000 }),
    );

    // Apply twice -> idempotent
    await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });
    await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });
    let item = await db.get<any>('SELECT price, params FROM items WHERE orderId = ?', orderId);
    expect(JSON.parse(item.params).storedTotalCost).toBe(900);
    expect(item.price).toBe(9);

    let ordRow = await db.get<any>('SELECT prepaymentAmount, prepaymentUpdatedAt FROM orders WHERE id = ?', orderId);
    expect(ordRow.prepaymentAmount).toBe(150);
    expect(ordRow.prepaymentUpdatedAt).toBe('2026-05-01 12:00:00');

    // Switch customer legal -> individual restores base prices cleanly
    await OrderService.updateOrderCustomer(orderId, Number(indiv.lastID));
    item = await db.get<any>('SELECT price, params FROM items WHERE orderId = ?', orderId);
    expect(item.price).toBe(10);
    expect(JSON.parse(item.params).storedTotalCost).toBe(1000);
    expect(JSON.parse(item.params).legalDiscount).toBeUndefined();
    expect(JSON.parse(item.params).baseTotalCost).toBeUndefined();

    // Switch back to legal -> reapplies 10%
    await OrderService.updateOrderCustomer(orderId, Number(legal.lastID));
    item = await db.get<any>('SELECT price, params FROM items WHERE orderId = ?', orderId);
    expect(item.price).toBe(9);
    expect(JSON.parse(item.params).storedTotalCost).toBe(900);

    // Issue invoice -> locks discount
    await issueOrReuse({
      kind: 'invoice',
      orderIds: [orderId],
      customerId: Number(legal.lastID),
      organizationId: null,
      sourceHash: 'hash-1',
      totalAmount: 900,
      mimeType: 'application/pdf',
      filenameFor: (n) => `${n}.pdf`,
      render: async () => Buffer.from('pdf'),
    });
    ordRow = await db.get<any>('SELECT discount_locked FROM orders WHERE id = ?', orderId);
    expect(ordRow.discount_locked).toBe(1);

    // Recalculate blocked while locked
    const lockedRes = await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });
    expect(lockedRes.applied).toBe(false);
    expect(lockedRes.reason).toBe('locked');

    // Manager cannot change discount while locked
    await expect(
      OrderService.updateOrderDiscount(orderId, 15, { id: 2, role: 'manager' }),
    ).rejects.toThrow('зафиксирована');

    // Non-admin cannot unlock
    await expect(
      LegalDiscountOrderService.setOrderDiscountLock(orderId, {
        locked: false,
        reason: 'fix',
        actor: { id: 2, role: 'manager' },
        db,
      }),
    ).rejects.toThrow('администратор');

    // Admin unlocks with reason and recalculation works again
    await LegalDiscountOrderService.setOrderDiscountLock(orderId, {
      locked: false,
      reason: 'Перевыставление счёта',
      actor: { id: 1, role: 'admin' },
      db,
    });
    const events = await db.all<any[]>('SELECT event_type FROM order_activity_events WHERE order_id = ?', orderId);
    expect(events.some((e) => e.event_type === 'discount_unlocked')).toBe(true);

    // Negative manual markup is never overwritten by auto discount
    await OrderService.updateOrderDiscount(orderId, -10, { id: 1, role: 'admin' });
    const markupRes = await LegalDiscountOrderService.recalculateOrderLegalDiscount(orderId, { db });
    expect(markupRes.applied).toBe(false);
    expect(markupRes.reason).toBe('manual_override');

    // Verify order amounts still consistent
    const currentOrder = await db.get<any>('SELECT * FROM orders WHERE id = ?', orderId);
    const items = await db.all<any[]>('SELECT * FROM items WHERE orderId = ?', orderId);
    const amounts = computeOrderAmounts({ items, discount_percent: currentOrder.discount_percent });
    expect(amounts.discountPercent).toBe(-10);
    expect(amounts.totalAmount).toBe(990);
  });

  test('8. Status transition to Выполнен (3) automatically locks discount', async () => {
    const legal = await db.run("INSERT INTO customers (type, company_name) VALUES ('legal', 'ООО Статус')");
    const ord = await db.run("INSERT INTO orders (status, customer_id) VALUES (1, ?)", legal.lastID);
    const orderId = Number(ord.lastID);

    await OrderService.updateOrderStatus(orderId, 3, 1);
    const row = await db.get<any>('SELECT status, discount_locked FROM orders WHERE id = ?', orderId);
    expect(row.status).toBe(3);
    expect(row.discount_locked).toBe(1);
  });
});
