import { Router } from 'express';
import { getDb } from '../../../db';
import { ProductConfiguration } from '../../../types/products';
import { rateLimiter } from '../../../middleware/rateLimiter';
import { logger } from '../../../utils/logger';
import { UnifiedPricingService } from '../../pricing/services/unifiedPricingService';
import { stripClientPrintWithoutMaterial } from '../../pricing/uvPrintWithoutMaterial';

const router = Router();

function envPositiveInt(envKey: string, fallback: number): number {
  const raw = process.env[envKey];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), 100_000);
}

const calculateRateLimit = rateLimiter.middleware({
  windowMs: envPositiveInt('RATE_LIMIT_CALCULATE_WINDOW_MS', 60 * 1000),
  max: envPositiveInt('RATE_LIMIT_CALCULATE_MAX', 300),
  maxAuthenticated: envPositiveInt('RATE_LIMIT_CALCULATE_AUTH_MAX', 600),
  keyPrefix: 'calculate',
  message: 'Too many price calculations, please slow down'
});
const validateRateLimit = rateLimiter.middleware({
  windowMs: envPositiveInt('RATE_LIMIT_VALIDATE_WINDOW_MS', 60 * 1000),
  max: envPositiveInt('RATE_LIMIT_VALIDATE_MAX', 300),
  maxAuthenticated: envPositiveInt('RATE_LIMIT_VALIDATE_AUTH_MAX', 600),
  keyPrefix: 'validate',
  message: 'Too many size validations, please slow down'
});

/**
 * @swagger
 * /api/products/{productId}/calculate:
 *   post:
 *     summary: Расчёт цены продукта
 *     description: |
 *       Рассчитывает финальную цену для выбранных параметров (размер, материал, печать, отделка).
 *       В ответе также возвращаются **tier_prices** — цены за единицу по диапазонам тиража для этой конфигурации
 *       (для продуктов с calculator_type=simplified).
 *     tags: [Products, Website Catalog]
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [quantity]
 *             properties:
 *               quantity: { type: integer, description: Тираж (шт) }
 *               size_id: { type: integer, description: ID размера из simplified (или строка для кастомного ключа) }
 *               type_id: { type: integer, description: ID подтипа (для продуктов с typeConfigs) }
 *               trim_size: { type: object, properties: { width: { type: number }, height: { type: number } }, description: Размер в мм (альтернатива size_id) }
 *               material_id: { type: integer, description: ID материала }
 *               base_material_id: { type: integer, description: ID материала-основы (заготовка) }
 *               print_technology: { type: string, description: Код технологии (digital_toner и т.д.) }
 *               print_color_mode: { type: string, enum: [color, bw] }
 *               print_sides_mode: { type: string, enum: [single, duplex, duplex_bw_back] }
 *               sides: { type: integer, enum: [1, 2], description: 1=односторонняя, 2=двусторонняя }
 *               cutting: { type: boolean, description: Резка стопой по раскладке }
 *               pages: { type: integer, description: Количество страниц (multi_page) }
 *               finishing:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     service_id: { type: integer }
 *                     variant_id: { type: integer, description: ID варианта (ламинация и др.) }
 *                     price_unit: { type: string, enum: [per_cut, per_item] }
 *                     units_per_item: { type: number, description: Кол-во операций на изделие }
 *     responses:
 *       200:
 *         description: Результат расчёта
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     productId: { type: integer }
 *                     productName: { type: string }
 *                     quantity: { type: integer }
 *                     finalPrice: { type: number }
 *                     pricePerUnit: { type: number }
 *                     tier_prices:
 *                       type: array
 *                       description: Цены за единицу по диапазонам тиража (от min_qty шт)
 *                       items:
 *                         type: object
 *                         properties:
 *                           min_qty: { type: integer }
 *                           max_qty: { type: integer, nullable: true }
 *                           unit_price: { type: number }
 *       404: { description: Продукт не найден }
 *       500: { description: Ошибка расчёта }
 */
router.post('/:productId/calculate', calculateRateLimit, async (req, res) => {
  try {
    const { productId } = req.params;
    // Публичный calculate: клиентский print_without_material обнулял носитель УФ.
    const configuration = stripClientPrintWithoutMaterial(
      (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
    ) as unknown as ProductConfiguration;

    logger.debug('Calculating price for product', { productId, configuration });

    const result = await UnifiedPricingService.calculatePrice(
      parseInt(productId, 10),
      configuration,
      configuration.quantity
    );

    logger.info('Price calculated', { finalPrice: result.finalPrice, method: result.calculationMethod });
    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('Error calculating product price', { productId: req.params.productId, error });
    const status = typeof (error as any)?.status === 'number' ? (error as any).status : 500;
    res.status(status).json({
      success: false,
      message: status === 500 ? 'Ошибка расчета цены' : (error as Error)?.message,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

router.post('/:productId/validate-size', validateRateLimit, async (req, res) => {
  try {
    const { productId } = req.params;
    const { width, height } = req.body;

    logger.debug('Validating size for product', { productId, size: `${width}x${height}mm` });

    const { LayoutCalculationService } = await import('../../pricing/services/layoutCalculationService');

    const db = await getDb();

    const product = await db.get(`
      SELECT p.*, pc.name as category_name
      FROM products p
      JOIN product_categories pc ON p.category_id = pc.id
      WHERE p.id = ?
    `, [productId]);

    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const productSize = { width: Number(width), height: Number(height) };
    const validation = LayoutCalculationService.validateProductSize(
      (product as any).category_name,
      productSize
    );

    if (!validation.isValid) {
      return res.json({
        isValid: false,
        message: validation.message,
        recommendedSize: validation.recommendedSize
      });
    }

    const layout = LayoutCalculationService.findOptimalSheetSize(productSize);

    res.json({
      isValid: true,
      layout: {
        fitsOnSheet: layout.fitsOnSheet,
        itemsPerSheet: layout.itemsPerSheet,
        wastePercentage: layout.wastePercentage,
        sheetSize: layout.recommendedSheetSize,
        layout: layout.layout
      }
    });
  } catch (error) {
    logger.error('Error validating product size', error);
    res.status(500).json({ error: 'Failed to validate product size' });
  }
});

export default router;
