import { OrderPricingService } from '../modules/orders/services/orderPricingService';
import { getDb } from '../config/database';
import * as pricingGroupService from '../modules/pricing/services/pricingGroupService';

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}));

describe('OrderPricingService.extractPricingLineFromItem', () => {
  it('does not requote custom products even if productId leftover exists', () => {
    expect(
      OrderPricingService.extractPricingLineFromItem({
        id: 1,
        quantity: 2,
        params: { customProduct: true, productId: 12, customName: 'Табличка' },
      })
    ).toBeNull();
  });

  it('does not requote postprint products', () => {
    expect(
      OrderPricingService.extractPricingLineFromItem({
        id: 2,
        quantity: 1,
        params: { postprintProduct: true, productId: 12 },
      })
    ).toBeNull();
  });

  it('extracts kit lines without material_id so checkout can reprice them', () => {
    const line = OrderPricingService.extractPricingLineFromItem({
      id: 9,
      quantity: 3,
      params: {
        productId: 910,
        specifications: {
          type_id: 910004,
          size_id: 910104,
          print_technology: 'laser_sheet',
          print_color_mode: 'color',
          print_sides_mode: 'single',
        },
      },
    });
    expect(line).toMatchObject({
      lineId: 9,
      productId: 910,
      quantity: 3,
    });
    expect(line?.configuration).not.toHaveProperty('material_id');
  });
});

describe('OrderPricingService.recalculateOrderPrices', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('adds authoritative design_templates.usage_fee and syncs services on recalculate', async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    const db = {
      all: jest.fn().mockResolvedValue([
        {
          id: 501,
          quantity: 36,
          price: 1.6181,
          params: JSON.stringify({
            productId: 141,
            designTemplateId: 141,
            designUsageFee: 0.8,
            specifications: {
              size_id: '89x64',
              material_id: 42,
              print_technology: 'laser_prof',
              print_color_mode: 'color',
              print_sides_mode: 'single',
              finishing: [{ service_id: 10 }, { service_id: 11, variant_id: 22 }],
            },
          }),
        },
      ]),
      get: jest.fn().mockResolvedValue({ usage_fee: 0.8 }),
      run,
    };
    (getDb as jest.Mock).mockResolvedValue(db);
    jest.spyOn(pricingGroupService, 'isSimplifiedProduct').mockResolvedValue(true);
    jest.spyOn(pricingGroupService, 'quoteLines').mockResolvedValue({
      lines: [
        {
          lineId: 501,
          productId: 141,
          quantity: 36,
          finalPrice: 57.45,
          pricePerUnit: 1.6,
          sheetsNeeded: 2,
          groupKey: '42|laser_prof|color|single',
          groupTotalSheets: 2,
          groupTotalTierVolume: 36,
          tierMinQty: null,
          pricingMeta: {
            groupKey: '42|laser_prof|color|single',
            groupTotalSheets: 2,
            groupTotalTierVolume: 36,
            tierMinQty: null,
            sheetsNeeded: 2,
          },
          operations: [
            {
              operationId: 0,
              operationName: 'Печать односторонняя, цвет',
              operationType: 'print',
              priceUnit: 'per_sheet',
              unitPrice: 11.6,
              quantity: 2,
              setupCost: 0,
              totalCost: 23.2,
            },
            {
              operationId: 10,
              operationName: 'Скругление',
              operationType: 'finishing',
              priceUnit: 'per_sheet',
              unitPrice: 2.5,
              quantity: 2,
              setupCost: 0,
              totalCost: 5,
            },
          ],
        },
      ],
      groups: [],
      cartTotal: 57.45,
    });

    const result = await OrderPricingService.recalculateOrderPrices(17688);

    expect(result.updatedCount).toBe(1);
    expect(result.cartTotal).toBe(58.25);
    expect(run).toHaveBeenCalledTimes(1);
    const [, sqlArgs] = run.mock.calls[0];
    expect(sqlArgs[0]).toBe(1.6181);
    const savedParams = JSON.parse(sqlArgs[1]);
    expect(savedParams.storedTotalCost).toBe(58.25);
    expect(savedParams.services).toHaveLength(2);
    expect(savedParams.services[0].totalCost).toBe(23.2);
  });
});
