import { open, type Database } from 'sqlite';
import sqlite3 from 'sqlite3';

let activeTestDb: Database;

jest.mock('../db', () => ({
  getDb: async () => activeTestDb,
}));

import { up as createPriceTypes } from '../migrations/20260302000000_create_price_types';
import { up as extendPriceTypes } from '../migrations/20261222110000_extend_price_types_for_channels_and_discounts';
import type { PriceTypeDTO } from '../modules/pricing/dtos/priceType.dto';
import {
  PriceTypeRepository,
  PriceTypeValidationError,
} from '../modules/pricing/repositories/priceTypeRepository';
import {
  resolveAllowedPriceTypeKeys,
  filterSimplifiedPriceTypesForChannel,
  isPriceTypeVisibleForContext,
} from '../modules/pricing/services/priceTypeResolver';
import { PriceTypeService } from '../modules/pricing/services/priceTypeService';
import {
  buildSlaOverrideFromPriceTypes,
  getItemReadyLabel,
  getItemReadyOffsetMs,
} from '../utils/orderReadySla';

function makePriceType(overrides: Partial<PriceTypeDTO> & Pick<PriceTypeDTO, 'key' | 'name'>): PriceTypeDTO {
  return {
    id: 1,
    multiplier: 1,
    productionDays: 3,
    sortOrder: 0,
    isSystem: false,
    isActive: true,
    showInCrm: true,
    showOnWebsite: true,
    showInMiniapp: true,
    legalOnly: false,
    applyTarget: 'print_only',
    legalDiscountPolicy: 'allowed',
    isUrgent: false,
    ...overrides,
  };
}

describe('price_types migration, repository, and resolver', () => {
  beforeEach(async () => {
    activeTestDb = await open({ filename: ':memory:', driver: sqlite3.Database });
    await createPriceTypes(activeTestDb);
  });

  afterEach(async () => {
    await activeTestDb.close();
  });

  test('migration extends price_types idempotently and populates defaults for 5 keys', async () => {
    await extendPriceTypes(activeTestDb);
    // Повторный запуск должен быть безопасным и не затирать правки
    await activeTestDb.run(
      `UPDATE price_types SET legal_discount_policy = 'allowed', color = '#123456' WHERE key = 'special'`
    );
    await extendPriceTypes(activeTestDb);

    const all = await PriceTypeRepository.list(false);
    const byKey = new Map(all.map((p) => [p.key, p]));

    expect(byKey.get('standard')?.legalDiscountPolicy).toBe('allowed');
    expect(byKey.get('standard')?.isUrgent).toBe(false);
    expect(byKey.get('standard')?.slaCrmHours).toBe(24);
    expect(byKey.get('standard')?.slaWebsiteHours).toBe(3);

    expect(byKey.get('online')?.legalDiscountPolicy).toBe('best_of');
    expect(byKey.get('urgent')?.legalDiscountPolicy).toBe('forbidden');
    expect(byKey.get('urgent')?.isUrgent).toBe(true);
    expect(byKey.get('promo')?.legalDiscountPolicy).toBe('forbidden');
    // Ручные правки сохраняются при повторном запуске миграции
    expect(byKey.get('special')?.legalDiscountPolicy).toBe('allowed');
    expect(byKey.get('special')?.color).toBe('#123456');
  });

  test('repository works on legacy schema without extended columns', async () => {
    const all = await PriceTypeRepository.list(true);
    expect(all.length).toBe(5);
    const online = all.find((p) => p.key === 'online');
    expect(online?.legalDiscountPolicy).toBe('best_of');
    expect(online?.applyTarget).toBe('print_only');
    expect(online?.showOnWebsite).toBe(true);
  });

  test('repository CRUD supports new fields and validates inputs', async () => {
    await extendPriceTypes(activeTestDb);

    const created = await PriceTypeRepository.create({
      key: 'b2b_opt',
      name: 'B2B Опт',
      multiplier: 0.9,
      productionDays: 2,
      legalOnly: true,
      applyTarget: 'full_item',
      legalDiscountPolicy: 'forbidden',
      isUrgent: false,
      slaCrmHours: 48,
      slaLabelCrm: '2 рабочих дня',
      color: '#0066cc',
    });

    expect(created.key).toBe('b2b_opt');
    expect(created.legalOnly).toBe(true);
    // При legalOnly=true сайт и mini_app автоматически выключаются по умолчанию
    expect(created.showOnWebsite).toBe(false);
    expect(created.showInMiniapp).toBe(false);
    expect(created.showInCrm).toBe(true);
    expect(created.applyTarget).toBe('full_item');
    expect(created.legalDiscountPolicy).toBe('forbidden');

    const policy = await PriceTypeService.getPricingPolicy('b2b_opt');
    expect(policy).toEqual({
      key: 'b2b_opt',
      multiplier: 0.9,
      applyTarget: 'full_item',
      legalDiscountPolicy: 'forbidden',
      isUrgent: false,
    });

    const updated = await PriceTypeRepository.update(created.id, {
      name: 'B2B Партнёр',
      legalDiscountPolicy: 'best_of',
      slaLabelWebsite: 'Недоступно',
    });
    expect(updated?.name).toBe('B2B Партнёр');
    expect(updated?.legalDiscountPolicy).toBe('best_of');

    // Невалидные значения
    await expect(
      PriceTypeRepository.create({ key: 'INVALID KEY!', name: 'Bad', multiplier: 1 })
    ).rejects.toThrow(PriceTypeValidationError);
    await expect(
      PriceTypeRepository.create({ key: 'bad_mult', name: 'Bad', multiplier: 0 })
    ).rejects.toThrow(PriceTypeValidationError);
    await expect(
      PriceTypeRepository.create({
        key: 'bad_target',
        name: 'Bad',
        multiplier: 1,
        applyTarget: 'something' as any,
      })
    ).rejects.toThrow(PriceTypeValidationError);
    await expect(
      PriceTypeRepository.create({
        key: 'bad_policy',
        name: 'Bad',
        multiplier: 1,
        legalDiscountPolicy: 'stack_all' as any,
      })
    ).rejects.toThrow(PriceTypeValidationError);

    // Системный тип нельзя удалить
    const standard = await PriceTypeRepository.getByKey('standard');
    await expect(PriceTypeRepository.delete(standard!.id)).rejects.toThrow();

    // Созданный тип удаляется
    expect(await PriceTypeRepository.delete(created.id)).toBe(true);
    expect(await PriceTypeRepository.getByKey('b2b_opt')).toBeNull();
  });

  test('resolveAllowedPriceTypeKeys blocks legal_only from website and mini_app', () => {
    const catalog: PriceTypeDTO[] = [
      makePriceType({ id: 1, key: 'standard', name: 'Standard', sortOrder: 0 }),
      makePriceType({ id: 2, key: 'online', name: 'Online', sortOrder: 1 }),
      makePriceType({ id: 3, key: 'crm_only', name: 'CRM Only', showOnWebsite: false, showInMiniapp: false, sortOrder: 2 }),
      makePriceType({ id: 4, key: 'b2b_opt', name: 'B2B', legalOnly: true, showOnWebsite: true, showInMiniapp: true, sortOrder: 3 }),
      makePriceType({ id: 5, key: 'inactive', name: 'Off', isActive: false, sortOrder: 4 }),
    ];

    // Пустой productAllowed на сайте не должен вернуть b2b_opt, crm_only или inactive
    expect(
      resolveAllowedPriceTypeKeys({ catalog, productAllowed: [], channel: 'website' })
    ).toEqual(['standard', 'online']);

    // Mini App тоже не получает b2b_opt и crm_only
    expect(
      resolveAllowedPriceTypeKeys({ catalog, productAllowed: [], channel: 'mini_app' })
    ).toEqual(['standard', 'online']);

    // В CRM для физлица b2b_opt скрыт, crm_only виден
    expect(
      resolveAllowedPriceTypeKeys({
        catalog,
        productAllowed: [],
        channel: 'crm',
        customerType: 'individual',
      })
    ).toEqual(['standard', 'online', 'crm_only']);

    // В CRM для юрлица (или includeLegalOnly) видны все активные для CRM
    expect(
      resolveAllowedPriceTypeKeys({
        catalog,
        productAllowed: [],
        channel: 'crm',
        customerType: 'legal',
      })
    ).toEqual(['standard', 'online', 'crm_only', 'b2b_opt']);

    // Пересечение productAllowed и subtypeAllowed с сохранением порядка productAllowed
    expect(
      resolveAllowedPriceTypeKeys({
        catalog,
        productAllowed: ['online', 'standard', 'b2b_opt'],
        subtypeAllowed: ['standard', 'online', 'b2b_opt'],
        channel: 'website',
      })
    ).toEqual(['online', 'standard']);

    expect(
      isPriceTypeVisibleForContext(catalog[3], { channel: 'website' })
    ).toBe(false);
  });

  test('filterSimplifiedPriceTypesForChannel cleans subtype allowed_price_types without mutation', () => {
    const catalog: PriceTypeDTO[] = [
      makePriceType({ id: 1, key: 'standard', name: 'Standard' }),
      makePriceType({ id: 2, key: 'online', name: 'Online' }),
      makePriceType({ id: 3, key: 'b2b_opt', name: 'B2B', legalOnly: true }),
    ];

    const simplified = {
      typeConfigs: {
        '10': { allowed_price_types: ['standard', 'b2b_opt'] },
        '20': { sizes: [] },
      },
    };

    const filtered = filterSimplifiedPriceTypesForChannel(
      simplified,
      ['standard', 'online', 'b2b_opt'],
      catalog,
      { channel: 'website' }
    );

    expect(filtered.typeConfigs['10'].allowed_price_types).toEqual(['standard']);
    expect(filtered.typeConfigs['20']).toEqual({ sizes: [] });
    // Входной объект не мутирован
    expect(simplified.typeConfigs['10'].allowed_price_types).toEqual(['standard', 'b2b_opt']);
  });

  test('orderReadySla supports dynamic overrides from price_types', () => {
    const override = buildSlaOverrideFromPriceTypes([
      {
        key: 'b2b_express',
        slaCrmHours: 6,
        slaWebsiteHours: 12,
        slaLabelCrm: '6 часов (B2B)',
        slaLabelWebsite: '12 часов',
        isUrgent: true,
      },
    ]);

    const item = { priceType: 'b2b_express' };
    expect(getItemReadyOffsetMs(item, 'crm', override)).toBe(6 * 60 * 60 * 1000);
    expect(getItemReadyLabel(item, 'crm', override)).toBe('6 часов (B2B)');
    expect(getItemReadyOffsetMs(item, 'website', override)).toBe(12 * 60 * 60 * 1000);
    expect(getItemReadyLabel(item, 'website', override)).toBe('12 часов');
  });

  test('resolveAllowedPriceTypeKeys matches keys case-insensitively and preserves canonical casing', () => {
    const catalog: PriceTypeDTO[] = [
      makePriceType({ id: 1, key: 'Standard', name: 'Standard', sortOrder: 0 }),
      makePriceType({ id: 2, key: 'online', name: 'Online', sortOrder: 1 }),
      makePriceType({ id: 3, key: 'b2b_opt', name: 'B2B', legalOnly: true, sortOrder: 2 }),
    ];

    expect(
      resolveAllowedPriceTypeKeys({
        catalog,
        productAllowed: ['ONLINE', 'standard', 'B2B_OPT'],
        subtypeAllowed: ['Standard', 'ONLINE'],
        channel: 'website',
      })
    ).toEqual(['online', 'Standard']);
  });

  test('extractProductAllowedPriceTypes handles constraints, overrides, and legacy simplified', () => {
    const { extractProductAllowedPriceTypes } = require('../modules/pricing/services/priceTypeResolver');

    expect(
      extractProductAllowedPriceTypes(JSON.stringify({ allowed_price_types: ['Standard', 'online'] }))
    ).toEqual(['standard', 'online']);

    expect(
      extractProductAllowedPriceTypes({ overrides: { allowed_price_types: ['PROMO', 'urgent'] } })
    ).toEqual(['promo', 'urgent']);

    expect(
      extractProductAllowedPriceTypes({}, { allowed_price_types: ['special'] })
    ).toEqual(['special']);

    expect(extractProductAllowedPriceTypes(null, null)).toEqual([]);
  });
});
