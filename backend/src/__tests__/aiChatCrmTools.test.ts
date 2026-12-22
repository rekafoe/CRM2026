import type { PriceTypeDTO } from '../modules/pricing/dtos/priceType.dto';

const mockCatalog: PriceTypeDTO[] = [
  {
    id: 1,
    key: 'standard',
    name: 'Стандарт',
    multiplier: 1,
    productionDays: 3,
    sortOrder: 0,
    isSystem: true,
    isActive: true,
    showInCrm: true,
    showOnWebsite: true,
    showInMiniapp: true,
    legalOnly: false,
    applyTarget: 'print_only',
    legalDiscountPolicy: 'allowed',
    isUrgent: false,
    slaCrmHours: 24,
    slaWebsiteHours: 3,
    slaLabelCrm: '24 часа',
    slaLabelWebsite: '1–3 часа',
    description: null,
  },
  {
    id: 2,
    key: 'online',
    name: 'Онлайн',
    multiplier: 0.825,
    productionDays: 2,
    sortOrder: 1,
    isSystem: false,
    isActive: true,
    showInCrm: true,
    showOnWebsite: true,
    showInMiniapp: true,
    legalOnly: false,
    applyTarget: 'print_only',
    legalDiscountPolicy: 'best_of',
    isUrgent: false,
    slaCrmHours: 24,
    slaWebsiteHours: 48,
    slaLabelCrm: '24 часа',
    slaLabelWebsite: '48 часов',
    description: null,
  },
  {
    id: 3,
    key: 'urgent',
    name: 'Срочно',
    multiplier: 1.3,
    productionDays: 1,
    sortOrder: 2,
    isSystem: false,
    isActive: true,
    showInCrm: true,
    showOnWebsite: true,
    showInMiniapp: true,
    legalOnly: false,
    applyTarget: 'print_only',
    legalDiscountPolicy: 'forbidden',
    isUrgent: true,
    slaCrmHours: 3,
    slaWebsiteHours: 3,
    slaLabelCrm: '1–3 часа',
    slaLabelWebsite: '1–3 часа',
    description: null,
  },
  {
    id: 4,
    key: 'special',
    name: 'Спеццена',
    multiplier: 0.55,
    productionDays: 5,
    sortOrder: 3,
    isSystem: false,
    isActive: true,
    showInCrm: true,
    showOnWebsite: false,
    showInMiniapp: false,
    legalOnly: false,
    applyTarget: 'print_only',
    legalDiscountPolicy: 'forbidden',
    isUrgent: false,
    slaCrmHours: 120,
    slaWebsiteHours: 48,
    slaLabelCrm: '4–5 дней',
    slaLabelWebsite: '48 часов',
    description: null,
  },
  {
    id: 5,
    key: 'b2b_opt',
    name: 'B2B Опт',
    multiplier: 0.5,
    productionDays: 2,
    sortOrder: 4,
    isSystem: false,
    isActive: true,
    showInCrm: true,
    showOnWebsite: false,
    showInMiniapp: false,
    legalOnly: true,
    applyTarget: 'full_item',
    legalDiscountPolicy: 'forbidden',
    isUrgent: false,
    slaCrmHours: 48,
    slaWebsiteHours: null,
    slaLabelCrm: '2 рабочих дня',
    slaLabelWebsite: null,
    description: null,
  },
];

let mockTemplateRow: { config_data: string; constraints: string } | null = null;
const mockDb = {
  get: jest.fn(async (sql: string) => {
    if (sql.includes('FROM products')) {
      return { id: 10, name: 'Визитки', category_name: 'Полиграфия', calculator_type: 'simplified', description: '' };
    }
    if (sql.includes('FROM product_template_configs')) {
      return mockTemplateRow;
    }
    return null;
  }),
  all: jest.fn(async () => []),
};

jest.mock('../db', () => ({
  getDb: async () => mockDb,
}));

jest.mock('../modules/pricing/services/priceTypeService', () => ({
  PriceTypeService: {
    list: jest.fn(async () => mockCatalog),
  },
}));

const mockCalculatePrice = jest.fn(async (_productId: number, cfg: any, quantity: number) => {
  const prices: Record<string, number> = {
    standard: 100,
    online: 82.5,
    urgent: 130,
    special: 55,
    b2b_opt: 50,
  };
  const finalPrice = prices[cfg.priceType] ?? 100;
  return {
    productName: 'Визитки',
    quantity,
    finalPrice,
    pricePerUnit: finalPrice / quantity,
    materialCost: 10,
    operationsCost: finalPrice - 10,
    sheetsNeeded: 1,
    itemsPerSheet: 24,
    cutsPerSheet: 10,
    materials: [],
    operations: [],
    tier_prices: [],
    warnings: [],
  };
});

jest.mock('../modules/pricing/services/unifiedPricingService', () => ({
  UnifiedPricingService: {
    calculatePrice: (...args: any[]) => (mockCalculatePrice as any)(...args),
  },
}));

import {
  extractProductAllowedPriceTypes,
  filterSimplifiedPriceTypesForChannel,
  resolveAllowedPriceTypeKeys,
} from '../modules/pricing/services/priceTypeResolver';
import { executeCrmTool, selectClientQuotes } from '../modules/ai-chat/crmTools';

describe('ai-chat crmTools price type resolver integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTemplateRow = {
      config_data: JSON.stringify({
        simplified: {
          types: [{ id: 1, name: 'Стандарт' }],
          price_type_multipliers: { online: 0.75 },
          typeConfigs: {
            '1': {
              allowed_price_types: ['standard', 'online', 'special', 'b2b_opt', 'urgent'],
              sizes: [],
            },
          },
        },
      }),
      constraints: JSON.stringify({
        overrides: {
          allowed_price_types: ['standard', 'online', 'special', 'b2b_opt'],
        },
      }),
    };
  });

  test('resolveAllowedPriceTypeKeys and extractProductAllowedPriceTypes handle casing and overrides', () => {
    expect(
      extractProductAllowedPriceTypes(JSON.stringify({ allowed_price_types: ['Standard', 'ONLINE'] })),
    ).toEqual(['standard', 'online']);
    expect(
      extractProductAllowedPriceTypes({ overrides: { allowed_price_types: ['PROMO', 'urgent'] } }),
    ).toEqual(['promo', 'urgent']);
    expect(
      extractProductAllowedPriceTypes({}, { allowed_price_types: ['special'] }),
    ).toEqual(['special']);

    const mixedCaseCatalog: PriceTypeDTO[] = [
      { ...mockCatalog[0], key: 'Standard' },
      { ...mockCatalog[1], key: 'online' },
      { ...mockCatalog[4], key: 'b2b_opt' },
    ];
    expect(
      resolveAllowedPriceTypeKeys({
        catalog: mixedCaseCatalog,
        productAllowed: ['ONLINE', 'standard', 'B2B_OPT'],
        subtypeAllowed: ['Standard', 'ONLINE'],
        channel: 'website',
      }),
    ).toEqual(['online', 'Standard']);

    const filtered = filterSimplifiedPriceTypesForChannel(
      { typeConfigs: { '1': { allowed_price_types: ['STANDARD', 'b2b_opt'] } } },
      ['Standard', 'online', 'b2b_opt'],
      mixedCaseCatalog,
      { channel: 'website' },
    );
    expect(filtered.typeConfigs['1'].allowed_price_types).toEqual(['Standard']);
  });

  test('selectClientQuotes excludes legalOnly and non-website tariffs and tags roles', () => {
    const selected = selectClientQuotes([
      { priceTypeKey: 'standard', finalPrice: 100, isUrgent: false, showOnWebsite: true, legalOnly: false },
      { priceTypeKey: 'urgent', finalPrice: 130, isUrgent: true, showOnWebsite: true, legalOnly: false },
      { priceTypeKey: 'online', finalPrice: 82.5, isUrgent: false, showOnWebsite: true, legalOnly: false },
      { priceTypeKey: 'special', finalPrice: 55, isUrgent: false, showOnWebsite: false, legalOnly: false },
      { priceTypeKey: 'b2b_opt', finalPrice: 50, isUrgent: false, showOnWebsite: true, legalOnly: true },
    ]);

    expect(selected.map((q) => ({ key: q.priceTypeKey, role: q.role, price: q.finalPrice }))).toEqual([
      { key: 'standard', role: 'base_fast', price: 100 },
      { key: 'online', role: 'promo_online', price: 82.5 },
    ]);
  });

  test('list_price_types hides legalOnly and crm-only tariffs in client mode and exposes SLA metadata', async () => {
    const clientRes = await executeCrmTool('list_price_types', {}, { mode: 'client' });
    expect(clientRes.ok).toBe(true);
    const clientKeys = (clientRes.result as any).priceTypes.map((p: any) => p.key);
    expect(clientKeys).toEqual(['standard', 'online', 'urgent']);

    const standardClient = (clientRes.result as any).priceTypes.find((p: any) => p.key === 'standard');
    expect(standardClient.slaLabel).toBe('1–3 часа');

    const managerRes = await executeCrmTool('list_price_types', {}, { mode: 'manager' });
    expect(managerRes.ok).toBe(true);
    const managerKeys = (managerRes.result as any).priceTypes.map((p: any) => p.key);
    expect(managerKeys).toEqual(['standard', 'online', 'urgent', 'special', 'b2b_opt']);

    const b2bManager = (managerRes.result as any).priceTypes.find((p: any) => p.key === 'b2b_opt');
    expect(b2bManager.legalOnly).toBe(true);
    expect(b2bManager.applyTarget).toBe('full_item');
    expect(b2bManager.slaLabel).toBe('2 рабочих дня');
  });

  test('get_product_schema intersects overrides, subtype, channel and exposes product multipliers', async () => {
    const managerSchema = await executeCrmTool('get_product_schema', { productId: 10 }, { mode: 'manager' });
    const mr = managerSchema.result as any;
    expect(mr.allowed_price_types).toEqual(['standard', 'online', 'special', 'b2b_opt']);
    // urgent есть в подтипе, но отсутствует в overrides продукта -> пересечение должно его отсечь
    expect(mr.simplified.types[0].allowed_price_types).toEqual(['standard', 'online', 'special', 'b2b_opt']);
    expect(mr.simplified.price_type_multipliers).toEqual({ online: 0.75 });
    const onlineMeta = mr.activePriceTypes.find((p: any) => p.key === 'online');
    expect(onlineMeta.multiplier).toBe(0.75);
    expect(onlineMeta.globalMultiplier).toBe(0.825);
    expect(onlineMeta.isProductMultiplierOverride).toBe(true);

    const clientSchema = await executeCrmTool('get_product_schema', { productId: 10 }, { mode: 'client' });
    const cr = clientSchema.result as any;
    expect(cr.allowed_price_types).toEqual(['standard', 'online']);
    expect(cr.simplified.types[0].allowed_price_types).toEqual(['standard', 'online']);
    expect(cr.activePriceTypes.map((p: any) => p.key)).toEqual(['standard', 'online']);
  });

  test('get_product_schema does not fall back to all price types when channel blocks everything', async () => {
    mockTemplateRow = {
      config_data: JSON.stringify({ simplified: { types: [], sizes: [] } }),
      constraints: JSON.stringify({ allowed_price_types: ['b2b_opt'] }),
    };

    const clientSchema = await executeCrmTool('get_product_schema', { productId: 10 }, { mode: 'client' });
    const cr = clientSchema.result as any;
    expect(cr.allowed_price_types).toEqual([]);
    expect(cr.activePriceTypes).toEqual([]);
  });

  test('calculate_price_matrix returns all CRM tariffs in manager mode and strictly 2 website-safe tariffs in client mode', async () => {
    const managerRes = await executeCrmTool(
      'calculate_price_matrix',
      { productId: 10, quantity: 100, configuration: { type_id: 1 } },
      { mode: 'manager' },
    );
    const mq = (managerRes.result as any).quotes;
    expect(mq.map((q: any) => q.priceTypeKey)).toEqual(['standard', 'online', 'special', 'b2b_opt']);
    expect(mq.find((q: any) => q.priceTypeKey === 'b2b_opt').legalOnly).toBe(true);
    expect(mq.find((q: any) => q.priceTypeKey === 'online').multiplier).toBe(0.75);

    const clientRes = await executeCrmTool(
      'calculate_price_matrix',
      { productId: 10, quantity: 100, configuration: { type_id: 1 }, priceTypes: ['b2b_opt', 'special'] },
      { mode: 'client' },
    );
    const cq = (clientRes.result as any).quotes;
    expect(cq.map((q: any) => ({ key: q.priceTypeKey, role: q.role, sla: q.slaLabel }))).toEqual([
      { key: 'standard', role: 'base_fast', sla: '1–3 часа' },
      { key: 'online', role: 'promo_online', sla: '48 часов' },
    ]);
  });
});
