import { Router } from 'express';
import { getDb, getReadDb } from '../../../db';
import { logger } from '../../../utils/logger';
import { getCachedData, invalidateCacheByPattern } from '../../../utils/dataCache';
import { hasColumn } from '../../../utils/tableSchemaCache';
import { extractMinUnitPrice } from './helpers';
import { MAX_UPLOAD_FILE_SIZE_BYTES, uploadMemory, saveBufferToUploads } from '../../../config/upload';
import {
  assertCategoryRouteKeyAllowed,
  normalizeCategoryRouteKey,
} from '../utils/categoryRouteKeys';
import { loadSiteCategoryCatalog } from '../services/siteCategoryCatalogService';

const router = Router();
const SITE_CATEGORY_CATALOG_CACHE_PREFIX = 'site_category_catalog:';
const SITE_CATEGORY_CATALOG_NOT_FOUND = Symbol('SITE_CATEGORY_CATALOG_NOT_FOUND');

/**
 * @swagger
 * /api/products/categories:
 *   get:
 *     summary: Список категорий продуктов
 *     tags: [Products, Website Catalog]
 *     parameters:
 *       - in: query
 *         name: activeOnly
 *         schema: { type: string, enum: [true, false] }
 *       - in: query
 *         name: withMinPrice
 *         schema: { type: string, enum: ['1'] }
 *         description: "Добавить min_price — минимальная цена за 1 ед. среди всех продуктов категории"
 *     responses:
 *       200:
 *         description: Массив категорий
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items: { $ref: '#/components/schemas/ProductCategory' }
 */
router.get('/', async (req, res) => {
  try {
    logger.debug('Fetching product categories');
    const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb();
    const { activeOnly, withMinPrice } = req.query;
    const wantMinPrice = withMinPrice === '1';
    const cacheKey = `product_categories_${activeOnly === 'true' ? 'active' : 'all'}${wantMinPrice ? '_mp' : ''}`;

    const categories = await getCachedData(
      cacheKey,
      async () => {
        const whereClause = activeOnly === 'true' ? 'WHERE is_active = 1' : 'WHERE 1=1';
        const rows = await db.all(`
          SELECT * FROM product_categories 
          ${whereClause}
          ORDER BY sort_order, name
        `);

        if (!wantMinPrice) return rows;

        const configs = await db.all(`
          SELECT ptc.product_id, p.category_id, ptc.config_data
          FROM product_template_configs ptc
          JOIN products p ON p.id = ptc.product_id AND p.is_active = 1
          WHERE ptc.name = 'template' AND ptc.is_active = 1
        `) as any[];

        const minByCategory = new Map<number, number>();
        for (const c of configs) {
          const price = extractMinUnitPrice(c.config_data);
          if (price == null) continue;
          const prev = minByCategory.get(c.category_id);
          if (prev === undefined || price < prev) minByCategory.set(c.category_id, price);
        }

        return rows.map((cat: any) => ({
          ...cat,
          min_price: minByCategory.get(cat.id) ?? null,
        }));
      },
      10 * 60 * 1000
    );

    logger.debug('Found categories', { count: categories.length });
    res.json(categories);
  } catch (error) {
    logger.error('Error fetching product categories', { error });
    res.status(500).json({ error: 'Failed to fetch product categories' });
  }
});

/**
 * @swagger
 * /api/products/categories/by-route-key/{routeKey}/catalog:
 *   get:
 *     summary: Публичная витрина категории по стабильному ключу
 *     tags: [Products, Website Catalog]
 *     parameters:
 *       - in: path
 *         name: routeKey
 *         required: true
 *         schema: { type: string }
 *         example: stickers
 *       - in: query
 *         name: withMinPrice
 *         schema: { type: string, enum: ['1'] }
 *     responses:
 *       200:
 *         description: Категория и активные для сайта продукты
 *       400: { description: Некорректный ключ }
 *       404: { description: Категория не найдена или выключена }
 */
router.get('/by-route-key/:routeKey/catalog', async (req, res) => {
  try {
    const routeKey = normalizeCategoryRouteKey(req.params.routeKey);
    if (!routeKey) {
      res.status(400).json({ error: 'Не указан ключ категории' });
      return;
    }
    const wantMinPrice = req.query.withMinPrice === '1';
    const cacheKey = `${SITE_CATEGORY_CATALOG_CACHE_PREFIX}${routeKey}:${wantMinPrice ? 'mp' : 'plain'}`;
    const catalog = await getCachedData(
      cacheKey,
      async () => {
        const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb();
        const loaded = await loadSiteCategoryCatalog(db, routeKey, wantMinPrice);
        if (!loaded) {
          throw SITE_CATEGORY_CATALOG_NOT_FOUND;
        }
        return loaded;
      },
      60_000,
    );
    res.json(catalog);
  } catch (error) {
    if (error === SITE_CATEGORY_CATALOG_NOT_FOUND) {
      res.status(404).json({ error: 'Категория не найдена или выключена' });
      return;
    }
    logger.error('Error fetching site category catalog', { error });
    res.status(500).json({ error: 'Failed to fetch site category catalog' });
  }
});

/**
 * @swagger
 * /api/products/categories:
 *   post:
 *     summary: Создать категорию продуктов
 *     tags: [Products]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string, description: "Название категории" }
 *               route_key: { type: string, description: "Стабильный ключ раздела на сайте, например stickers" }
 *               icon: { type: string, description: "Эмодзи или символ" }
 *               description: { type: string }
 *               sort_order: { type: integer }
 *               image_url: { type: string, description: "URL изображения" }
 *     responses:
 *       200: { description: Категория создана }
 *       500: { description: Ошибка сервера }
 */
router.post('/', async (req, res) => {
  try {
    const { name, route_key, icon, description, sort_order, image_url } = req.body;
    const db = await getDb();

    const hasImageUrl = await hasColumn('product_categories', 'image_url').catch(() => false);
    const hasRouteKey = await hasColumn('product_categories', 'route_key').catch(() => false);

    const columns = ['name', 'icon', 'description', 'sort_order'];
    const values: any[] = [name, icon, description, sort_order || 0];
    if (hasImageUrl) {
      columns.push('image_url');
      values.push(image_url || null);
    }
    let normalizedRouteKey: string | null = null;
    if (hasRouteKey) {
      normalizedRouteKey = normalizeCategoryRouteKey(route_key);
      if (normalizedRouteKey) {
        await assertCategoryRouteKeyAllowed(db, normalizedRouteKey, -1);
      }
      columns.push('route_key');
      values.push(normalizedRouteKey);
    }

    const result = await db.run(
      `INSERT INTO product_categories (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      values
    );

    invalidateCacheByPattern('product_categories');
    invalidateCacheByPattern('site_category_catalog:');
    res.json({
      id: result.lastID,
      name,
      route_key: normalizedRouteKey,
      icon,
      description,
      sort_order,
      image_url,
    });
  } catch (error: any) {
    logger.error('Error creating product category', error);
    const status = Number(error?.statusCode);
    res.status(status === 400 || status === 409 ? status : 500).json({
      error: error?.message || 'Failed to create product category',
    });
  }
});

/**
 * @swagger
 * /api/products/categories/upload-image:
 *   post:
 *     summary: Загрузить изображение категории
 *     tags: [Products]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               image: { type: string, format: binary }
 *     responses:
 *       200: { description: URL загруженного файла }
 *       400: { description: Файл не передан или неверный формат }
 */
router.post('/upload-image', uploadMemory.single('image'), async (req, res) => {
  try {
    const file = (req as any).file;
    if (!file) {
      return res.status(400).json({ error: 'Файл не передан' });
    }

    const allowedMime = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml'];
    if (!allowedMime.includes(file.mimetype)) {
      return res.status(400).json({ error: 'Допустимы только изображения (JPEG, PNG, WebP, GIF, SVG)' });
    }

    if (file.size > MAX_UPLOAD_FILE_SIZE_BYTES) {
      const mb = Math.round(MAX_UPLOAD_FILE_SIZE_BYTES / (1024 * 1024))
      return res.status(400).json({ error: `Максимальный размер файла — ${mb} МБ (UPLOAD_MAX_FILE_SIZE_BYTES)` });
    }

    const saved = saveBufferToUploads(file.buffer, file.originalname);
    if (!saved) {
      return res.status(400).json({ error: 'Пустой файл' });
    }

    const imageUrl = `/api/uploads/${saved.filename}`;
    res.json({ image_url: imageUrl, filename: saved.filename, size: saved.size });
  } catch (error) {
    logger.error('Error uploading category image', error);
    res.status(500).json({ error: 'Ошибка загрузки изображения' });
  }
});

/**
 * @swagger
 * /api/products/categories/{id}:
 *   put:
 *     summary: Обновить категорию
 *     tags: [Products]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               route_key: { type: string }
 *               icon: { type: string }
 *               description: { type: string }
 *               sort_order: { type: integer }
 *               is_active: { type: boolean }
 *               image_url: { type: string }
 *     responses:
 *       200: { description: Успешно }
 *       500: { description: Ошибка сервера }
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, route_key, icon, description, sort_order, is_active, image_url } = req.body;
    const db = await getDb();

    const hasImageUrl = await hasColumn('product_categories', 'image_url').catch(() => false);
    const hasRouteKey = await hasColumn('product_categories', 'route_key').catch(() => false);

    const setParts = ['name = ?', 'icon = ?', 'description = ?', 'sort_order = ?', 'is_active = ?'];
    const values: any[] = [name, icon, description, sort_order, is_active];
    if (hasImageUrl) {
      setParts.push('image_url = ?');
      values.push(image_url ?? null);
    }
    if (hasRouteKey && route_key !== undefined) {
      const normalizedRouteKey = normalizeCategoryRouteKey(route_key);
      if (normalizedRouteKey) {
        await assertCategoryRouteKeyAllowed(db, normalizedRouteKey, Number(id));
      }
      setParts.push('route_key = ?');
      values.push(normalizedRouteKey);
    }
    setParts.push("updated_at = datetime('now')");
    values.push(id);

    await db.run(
      `UPDATE product_categories SET ${setParts.join(', ')} WHERE id = ?`,
      values
    );

    invalidateCacheByPattern('product_categories');
    invalidateCacheByPattern('site_category_catalog:');
    res.json({ success: true });
  } catch (error: any) {
    logger.error('Error updating product category', error);
    const status = Number(error?.statusCode);
    res.status(status === 400 || status === 409 ? status : 500).json({
      error: error?.message || 'Failed to update product category',
    });
  }
});

export default router;
