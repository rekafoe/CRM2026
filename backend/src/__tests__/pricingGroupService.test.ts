jest.mock('../modules/pricing/services/unifiedPricingService', () => ({
  UnifiedPricingService: {
    calculatePrice: jest.fn(),
  },
}));

import {
  buildGroupKey,
  buildPricingGroups,
  configurationFromItemParams,
  quoteLines,
} from '../modules/pricing/services/pricingGroupService';
import { UnifiedPricingService } from '../modules/pricing/services/unifiedPricingService';

describe('pricingGroupService', () => {
  describe('buildGroupKey', () => {
    it('строит ключ по материалу и печати без priceType', () => {
      const key = buildGroupKey({
        material_id: 12,
        print_technology: 'laser_prof',
        print_color_mode: 'color',
        print_sides_mode: 'single',
        priceType: 'online',
      });
      expect(key).toBe('12|laser_prof|color|single');
    });

    it('возвращает null без material_id', () => {
      expect(
        buildGroupKey({
          print_technology: 'laser_prof',
          print_color_mode: 'color',
          print_sides_mode: 'single',
        })
      ).toBeNull();
    });

    it('нормализует sides 2 в duplex', () => {
      const key = buildGroupKey({
        material_id: 5,
        print_technology: 'laser_prof',
        print_color_mode: 'bw',
        sides: 2,
      });
      expect(key).toBe('5|laser_prof|bw|duplex');
    });
  });

  describe('buildPricingGroups', () => {
    it('суммирует листы в группе', () => {
      const config = {
        material_id: 1,
        print_technology: 'laser_prof',
        print_color_mode: 'color',
        print_sides_mode: 'single',
      };
      const groups = buildPricingGroups([
        {
          lineId: 'a',
          productId: 10,
          quantity: 100,
          configuration: config,
          sheetsNeeded: 10,
          tierVolume: 10,
        },
        {
          lineId: 'b',
          productId: 11,
          quantity: 200,
          configuration: config,
          sheetsNeeded: 20,
          tierVolume: 20,
        },
      ]);
      expect(groups.size).toBe(1);
      const g = groups.get('1|laser_prof|color|single');
      expect(g?.totalSheets).toBe(30);
      expect(g?.totalTierVolume).toBe(30);
      expect(g?.lineIds).toEqual(['a', 'b']);
    });

    it('разделяет разный material_id', () => {
      const base = {
        print_technology: 'laser_prof',
        print_color_mode: 'color',
        print_sides_mode: 'single',
      };
      const groups = buildPricingGroups([
        {
          lineId: 1,
          productId: 10,
          quantity: 50,
          configuration: { ...base, material_id: 1 },
          sheetsNeeded: 5,
          tierVolume: 5,
        },
        {
          lineId: 2,
          productId: 10,
          quantity: 50,
          configuration: { ...base, material_id: 2 },
          sheetsNeeded: 5,
          tierVolume: 5,
        },
      ]);
      expect(groups.size).toBe(2);
    });
  });

  describe('configurationFromItemParams', () => {
    it('извлекает productId и sheetsNeeded из params', () => {
      const { productId, configuration, sheetsNeeded } = configurationFromItemParams({
        productId: 58,
        sheetsNeeded: 25,
        specifications: {
          size_id: '90x50',
          material_id: 12,
          print_technology: 'laser_prof',
          print_color_mode: 'color',
          print_sides_mode: 'single',
        },
        priceType: 'online',
      });
      expect(productId).toBe(58);
      expect(sheetsNeeded).toBe(25);
      expect(configuration.material_id).toBe(12);
      expect(configuration.priceType).toBe('online');
    });

    it('восстанавливает finishing из selectedOperations и пробрасывает size_id/print_technology', () => {
      const { productId, configuration } = configurationFromItemParams({
        productId: 141,
        size_id: '89x64',
        print_technology: 'laser_prof',
        specifications: {
          material_id: 42,
          print_color_mode: 'color',
          sides: 1,
          selectedOperations: [
            { operationId: 0, operationType: 'print', quantity: 2 },
            { operationId: 10, quantity: 2 },
            { operationId: 11, variantId: 22, quantity: 3 },
          ],
        },
      });
      expect(productId).toBe(141);
      expect(configuration.size_id).toBe('89x64');
      expect(configuration.print_technology).toBe('laser_prof');
      expect(configuration.finishing).toEqual([
        { service_id: 10 },
        { service_id: 11, variant_id: 22 },
      ]);
    });
  });

  describe('quoteLines', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('передаёт в grouped tier тираж изделий для листовых продуктов, а не физические листы', async () => {
      const calculatePrice = UnifiedPricingService.calculatePrice as jest.Mock;
      calculatePrice
        .mockResolvedValueOnce({
          finalPrice: 100,
          pricePerUnit: 1,
          sheetsNeeded: 5,
          tierVolumeForGrouping: 100,
        })
        .mockResolvedValueOnce({
          finalPrice: 100,
          pricePerUnit: 1,
          sheetsNeeded: 5,
        });

      await quoteLines([
        {
          lineId: 'cards',
          productId: 58,
          quantity: 100,
          configuration: {
            material_id: 12,
            print_technology: 'digital_toner',
            print_color_mode: 'color',
            print_sides_mode: 'single',
          },
        },
      ]);

      expect(calculatePrice).toHaveBeenNthCalledWith(
        2,
        58,
        expect.objectContaining({
          orderPricingContext: { tierSheetsOverride: 100 },
        }),
        100
      );
    });

    it('сначала резолвит material-driven маршрут и затем группирует без технологии от клиента', async () => {
      const calculatePrice = UnifiedPricingService.calculatePrice as jest.Mock;
      const productionPlan = {
        usageContext: 'outdoor',
        technologyCode: 'inkjet_solvent',
        technologyName: 'Сольвентная',
        materialId: 55,
        materialName: 'Oracal матовая',
        materialKind: 'roll',
        materialWidthMm: 630,
        stockSufficient: true,
        steps: [],
      };
      calculatePrice
        .mockResolvedValueOnce({
          finalPrice: 30,
          pricePerUnit: 0.3,
          sheetsNeeded: 1,
          tierVolumeForGrouping: 100,
          productionPlan,
        })
        .mockResolvedValueOnce({
          finalPrice: 30,
          pricePerUnit: 0.3,
          sheetsNeeded: 1,
          productionPlan,
          materials: [{ materialId: 55, quantity: 1.2 }],
          operations: [{ operationId: 0, operationName: 'Печать' }],
        });

      const result = await quoteLines([
        {
          lineId: 'stickers',
          productId: 10,
          quantity: 100,
          configuration: {
            material_id: 41,
            usage_context: 'outdoor',
            print_color_mode: 'color',
            print_sides_mode: 'single',
          },
        },
      ]);

      expect(calculatePrice).toHaveBeenNthCalledWith(
        2,
        10,
        expect.objectContaining({
          material_id: 55,
          print_technology: 'inkjet_solvent',
          usage_context: 'outdoor',
          orderPricingContext: { tierSheetsOverride: 100 },
        }),
        100,
      );
      expect(result.lines[0]).toMatchObject({
        groupKey: '55|inkjet_solvent|color|single',
        productionPlan,
      });
    });

    it('prices kit lines without material_id individually instead of $0 skip', async () => {
      const calculatePrice = UnifiedPricingService.calculatePrice as jest.Mock;
      calculatePrice
        .mockResolvedValueOnce({
          finalPrice: 41.4,
          pricePerUnit: 41.4,
          sheetsNeeded: 1,
          tierVolumeForGrouping: 1,
        })
        .mockResolvedValueOnce({
          finalPrice: 41.4,
          pricePerUnit: 41.4,
          sheetsNeeded: 1,
        });

      const result = await quoteLines([
        {
          lineId: 'calendar',
          productId: 910,
          quantity: 1,
          configuration: {
            type_id: 910004,
            size_id: 910104,
            print_technology: 'laser_sheet',
            print_color_mode: 'color',
            print_sides_mode: 'single',
          },
        },
      ]);

      expect(result.lines[0]).toMatchObject({
        lineId: 'calendar',
        finalPrice: 41.4,
        pricePerUnit: 41.4,
        groupKey: null,
      });
      expect(result.lines[0].skipped).toBeFalsy();
      expect(result.cartTotal).toBe(41.4);
      expect(calculatePrice).toHaveBeenCalledTimes(2);
      expect(calculatePrice).toHaveBeenLastCalledWith(
        910,
        expect.not.objectContaining({
          orderPricingContext: expect.anything(),
        }),
        1
      );
    });

    it('does not pool tier volume across sizes for fixed_unit_prices products', async () => {
      const calculatePrice = UnifiedPricingService.calculatePrice as jest.Mock;
      const sharedMaterialConfig = {
        material_id: 74,
        print_technology: 'sol_m',
        print_color_mode: 'color',
        print_sides_mode: 'single',
      };
      calculatePrice.mockImplementation(async (_productId: number, configuration: Record<string, unknown>, quantity: number) => {
        expect(configuration).not.toHaveProperty('orderPricingContext');
        return {
          finalPrice: quantity === 1 ? 33.34 : 3000,
          pricePerUnit: quantity === 1 ? 33.34 : 30.3,
          sheetsNeeded: quantity,
          tierVolumeForGrouping: quantity,
          suppressCartTierGrouping: true,
          productionPlan: {
            materialId: 74,
            technologyCode: 'sol_m',
            usageContext: 'indoor',
          },
        };
      });

      const result = await quoteLines([
        {
          lineId: 'small',
          productId: 137,
          quantity: 1,
          configuration: { ...sharedMaterialConfig, size_id: 1371101, type_id: 1371001 },
        },
        {
          lineId: 'large',
          productId: 137,
          quantity: 99,
          configuration: { ...sharedMaterialConfig, size_id: 1371107, type_id: 1371001 },
        },
      ]);

      expect(result.lines.map((line) => line.groupKey)).toEqual([null, null]);
      expect(result.cartTotal).toBeCloseTo(33.34 + 3000, 2);
      // volume pass + price pass for each line; never a grouped override call
      expect(calculatePrice).toHaveBeenCalledTimes(4);
      for (const call of calculatePrice.mock.calls) {
        expect(call[1]).not.toHaveProperty('orderPricingContext');
      }
    });
  });
});
