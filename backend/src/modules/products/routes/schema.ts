import { Router } from 'express';
import { getDb, getReadDb } from '../../../db';
import { logger } from '../../../utils/logger';
import { getCachedData } from '../../../utils/dataCache';
import { getTableColumns } from '../../../utils/tableSchemaCache';
import {
  normalizeConfigDataForPersistence,
  normalizeSimplifiedTypeIds,
  sortSimplifiedTypesStable,
  simplifiedHasRollPlotterSubtype,
  compactSimplifiedForSite,
  compactServiceVariantParametersForSite,
  collectMaterialIdsFromSimplified,
  collectServiceIdsFromSimplified,
  collectTierBoundariesFromSimplified,
  collectPriceTypeKeysFromSimplified,
  extractTierPricesFromSimplified,
  parseParameterOptions,
  loadPrintTechnologies,
  DEFAULT_COLOR_MODE_OPTIONS,
} from './helpers';
import { PricingServiceRepository } from '../../pricing/repositories/serviceRepository';
import { PriceTypeRepository } from '../../pricing/repositories/priceTypeRepository';
import {
  resolveAllowedPriceTypeKeys,
  filterSimplifiedPriceTypesForChannel,
} from '../../pricing/services/priceTypeResolver';
import type { PriceTypeChannel, PriceTypeDTO } from '../../pricing/dtos/priceType.dto';
import { chooseClientPrintTechnologyNames } from './clientPrintTechnologyLabel';

const router = Router();

async function loadMaterialUsageByType(
  db: Awaited<ReturnType<typeof getDb>>,
  materialTypeIds: unknown[],
): Promise<Map<number, Array<'indoor' | 'outdoor'>>> {
  const ids = [...new Set(
    materialTypeIds
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0),
  )];
  if (ids.length === 0) return new Map();
  try {
    const table = await db.get(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'material_type_print_technologies'",
    );
    if (!table) return new Map();
    const rows = await db.all<Array<{
      material_type_id: number;
      supports_indoor: number;
      supports_outdoor: number;
    }>>(
      `SELECT
         material_type_id,
         MAX(CASE WHEN supports_indoor = 1 THEN 1 ELSE 0 END) as supports_indoor,
         MAX(CASE WHEN supports_outdoor = 1 THEN 1 ELSE 0 END) as supports_outdoor
       FROM material_type_print_technologies
       WHERE material_type_id IN (${ids.map(() => '?').join(',')})
         AND is_active = 1
       GROUP BY material_type_id`,
      ids,
    );
    return new Map(
      rows.map((row) => {
        const usage: Array<'indoor' | 'outdoor'> = [];
        if (Number(row.supports_indoor) === 1) usage.push('indoor');
        if (Number(row.supports_outdoor) === 1) usage.push('outdoor');
        return [Number(row.material_type_id), usage];
      }),
    );
  } catch {
    return new Map();
  }
}

async function loadClientPrintTechnologyNames(
  db: Awaited<ReturnType<typeof getDb>>,
  materialTypeIds: unknown[],
): Promise<Map<number, string>> {
  const ids = [...new Set(
    materialTypeIds
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0),
  )];
  if (ids.length === 0) return new Map();
  try {
    const table = await db.get(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'material_type_print_technologies'",
    );
    if (!table) return new Map();
    const rows = await db.all<Array<{
      material_type_id: number;
      technology_name: string;
      is_default: number;
      priority: number;
      supports_indoor: number;
      supports_outdoor: number;
    }>>(
      `SELECT
         mpt.material_type_id,
         t.name as technology_name,
         mpt.is_default,
         mpt.priority,
         mpt.supports_indoor,
         mpt.supports_outdoor
       FROM material_type_print_technologies mpt
       JOIN print_technologies t ON LOWER(t.code) = LOWER(mpt.technology_code)
       WHERE mpt.material_type_id IN (${ids.map(() => '?').join(',')})
         AND mpt.is_active = 1
         AND t.is_active = 1`,
      ids,
    );
    return chooseClientPrintTechnologyNames(rows);
  } catch {
    return new Map();
  }
}

/**
 * @swagger
 * /api/products/{productId}/schema:
 *   get:
 *     summary: Схема продукта (калькулятор + каталог для сайта)
 *     description: Возвращает fields, materials, operations, template (в т.ч. simplified с types и typeConfigs)
 *     tags: [Products, Website Catalog]
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: compact
 *         schema: { type: string, enum: ['1', 'true', 'yes'] }
 *         description: Компактная схема без тяжёлых блоков (для каталога)
 *     responses:
 *       200:
 *         description: Схема продукта
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     id: { type: integer }
 *                     key: { type: string }
 *                     name: { type: string }
 *                     fields: { type: array }
 *                     materials: { type: array }
 *                     operations: { type: array }
 *                     template: { type: object }
 *                     constraints: { type: object }
 *                 meta: { type: object }
 *       404: { description: Продукт не найден }
 */
/**
 * @swagger
 * /api/products/{productId}/tier-prices:
 *   get:
 *     summary: Цены по диапазонам тиража
 *     description: Возвращает цены по тиражам (print_prices, material_prices, finishing) для продукта. Используется для отображения прайс-листа на сайте.
 *     tags: [Products, Website Catalog]
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema: { type: integer }
 *         description: ID продукта
 *     responses:
 *       200:
 *         description: Цены по диапазонам тиража
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     product_id: { type: integer }
 *                     product_name: { type: string }
 *                     tier_boundaries: { type: array, items: { type: integer } }
 *                     sizes:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           size_id: { type: integer }
 *                           label: { type: string }
 *                           print_prices: { type: array }
 *                           material_prices: { type: array }
 *                           finishing: { type: array }
 *                     type_configs: { type: object }
 *       404: { description: Продукт не найден }
 */
router.get('/:productId/tier-prices', async (req, res) => {
  try {
    const { productId } = req.params;
    const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb();

    const product = await db.get('SELECT id, name FROM products WHERE id = ?', [productId]);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const templateConfig = await db.get(
      `SELECT config_data FROM product_template_configs WHERE product_id = ? AND name = 'template' AND is_active = 1 ORDER BY id DESC LIMIT 1`,
      [productId]
    );

    let configData: any = null;
    if (templateConfig?.config_data) {
      configData = typeof templateConfig.config_data === 'string' ? JSON.parse(templateConfig.config_data) : templateConfig.config_data;
    }

    const simplified = configData?.simplified;
    if (!simplified) {
      return res.json({ data: { product_id: Number(productId), product_name: (product as any).name, tier_boundaries: [], sizes: [], type_configs: {} } });
    }

    const normalized = normalizeSimplifiedTypeIds(simplified);
    const extracted = extractTierPricesFromSimplified(normalized);
    if (!extracted) {
      return res.json({ data: { product_id: Number(productId), product_name: (product as any).name, tier_boundaries: [], sizes: [], type_configs: {} } });
    }

    const enrichFinishingWithTiers = async (sizes: typeof extracted.sizes) => {
      const result: typeof sizes = [];
      for (const size of sizes) {
        const finishingEnriched: Array<{ service_id: number; variant_id?: number; tiers: Array<{ min_qty: number; max_qty?: number; unit_price: number }> }> = [];
        for (const f of size.finishing) {
          let tiers: Array<{ min_qty: number; max_qty?: number; unit_price: number }> = [];
          try {
            const svcTiers = await PricingServiceRepository.listServiceTiers(f.service_id, f.variant_id);
            if (svcTiers && svcTiers.length > 0) {
              const sorted = [...svcTiers].sort((a, b) => a.minQuantity - b.minQuantity);
              tiers = sorted.map((t, idx) => ({
                min_qty: t.minQuantity,
                max_qty: idx < sorted.length - 1 ? sorted[idx + 1].minQuantity - 1 : undefined,
                unit_price: t.rate,
              }));
            }
          } catch {
            tiers = [];
          }
          finishingEnriched.push({ ...f, tiers });
        }
        result.push({ ...size, finishing: finishingEnriched });
      }
      return result;
    };

    const sizes = await enrichFinishingWithTiers(extracted.sizes);
    let type_configs = extracted.type_configs;
    if (type_configs) {
      type_configs = {};
      for (const [key, cfg] of Object.entries(extracted.type_configs!)) {
        type_configs[key] = { sizes: await enrichFinishingWithTiers(cfg.sizes) };
      }
    }

    const data = {
      product_id: Number(productId),
      product_name: (product as any).name,
      tier_boundaries: extracted.tier_boundaries,
      sizes,
      ...(type_configs && Object.keys(type_configs).length > 0 ? { type_configs } : {}),
    };

    return res.json({ data });
  } catch (error) {
    logger.error('Error fetching tier prices', error);
    res.status(500).json({ error: 'Failed to fetch tier prices' });
  }
});

const PRODUCT_SCHEMA_NOT_FOUND = Symbol('PRODUCT_SCHEMA_NOT_FOUND');

router.get('/:productId/schema', async (req, res) => {
  try {
    const { productId } = req.params;
    const compactMode = String(req.query.compact || '').toLowerCase();
    const isCompact = compactMode === '1' || compactMode === 'true' || compactMode === 'yes';
    const compactChannel: PriceTypeChannel = req.query.channel === 'mini_app' ? 'mini_app' : 'website';
    const cacheKey = `product_schema:${productId}:${isCompact ? `compact:${compactChannel}` : 'full'}`;

    const responseBody = await getCachedData(
      cacheKey,
      async () => {
        logger.info('[GET /products/:id/schema] Эндпоинт вызван', { productId });
        const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb();

        const product = await db.get('SELECT * FROM products WHERE id = ?', [productId]);
        if (!product) {
          throw PRODUCT_SCHEMA_NOT_FOUND;
        }

        let productPrintSettings: any = null;
        try {
          const raw = (product as any)?.print_settings;
          if (raw) productPrintSettings = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch { productPrintSettings = null; }

        let allowedPaperTypes: string[] | null = null;
        let templateConfigData: any = null;
        let templateConstraints: any = null;

        try {
          const templateConfig = await db.get(`
            SELECT constraints, config_data FROM product_template_configs 
            WHERE product_id = ? AND name = 'template' AND is_active = 1
            ORDER BY id DESC LIMIT 1
          `, [productId]);

          if (templateConfig) {
            if (templateConfig.constraints) {
              templateConstraints = typeof templateConfig.constraints === 'string'
                ? JSON.parse(templateConfig.constraints)
                : templateConfig.constraints;

              const rawAllowedPaperTypes = templateConstraints?.overrides?.allowed_paper_types;
              if (Array.isArray(rawAllowedPaperTypes) && rawAllowedPaperTypes.length === 0) {
                allowedPaperTypes = null;
              } else if (rawAllowedPaperTypes) {
                allowedPaperTypes = rawAllowedPaperTypes;
              }
            }

            if (templateConfig.config_data) {
              templateConfigData = typeof templateConfig.config_data === 'string'
                ? JSON.parse(templateConfig.config_data)
                : templateConfig.config_data;
              templateConfigData = normalizeConfigDataForPersistence(templateConfigData);
            }
          }
        } catch (error) {
          logger.warn('Failed to load template config', error);
        }

    let productMaterialsQuery = `
      SELECT 
        m.id, m.name, m.sheet_price_single as price, m.unit, m.paper_type_id, m.density,
        pt.name as paper_type_name, pm.is_required
      FROM product_materials pm
      JOIN materials m ON m.id = pm.material_id
      LEFT JOIN paper_types pt ON pt.id = m.paper_type_id
      WHERE pm.product_id = ?
    `;
    const queryParams: any[] = [productId];

    if (allowedPaperTypes && allowedPaperTypes.length > 0) {
      const paperTypeIdsResult = await db.all(`
        SELECT id FROM paper_types WHERE name IN (${allowedPaperTypes.map(() => '?').join(',')})
      `, allowedPaperTypes) as any[];

      const paperTypeIds = Array.isArray(paperTypeIdsResult) ? paperTypeIdsResult : [];

      if (paperTypeIds.length > 0) {
        const ids = paperTypeIds.map((pt: { id: number }) => pt.id);
        productMaterialsQuery += ` AND m.paper_type_id IN (${ids.map(() => '?').join(',')})`;
        queryParams.push(...ids);
      } else {
        productMaterialsQuery += ` AND 1=0`;
      }
    }
    productMaterialsQuery += ` ORDER BY m.name`;

    const productMaterials = await db.all(productMaterialsQuery, queryParams);

    const parameters = await db.all(`
      SELECT * FROM product_parameters WHERE product_id = ? ORDER BY sort_order
    `, [productId]);

    const printTechEnum = await loadPrintTechnologies(db);

    const fields = parameters.map((p: any) => {
      let parsedOptions = parseParameterOptions(p.options);
      if (p.type === 'select' && p.name === 'print_technology') {
        parsedOptions = printTechEnum || parsedOptions || [];
      }
      if (p.type === 'select' && p.name === 'print_color_mode') {
        parsedOptions = parsedOptions || DEFAULT_COLOR_MODE_OPTIONS;
      }

      const field: any = {
        name: p.name,
        label: p.label || p.name,
        type: p.type === 'select' ? 'string' : p.type === 'checkbox' ? 'boolean' : p.type,
        required: !!p.is_required,
      };
      if (p.type === 'select' && parsedOptions) field.enum = parsedOptions;
      if (p.type === 'number') {
        if (p.min_value !== null) field.min = p.min_value;
        if (p.max_value !== null) field.max = p.max_value;
      }
      return field;
    });

    if (productMaterials.length > 0) {
      const hasMaterialParam = fields.some((f: any) => f.name === 'material_id');
      if (!hasMaterialParam) {
        fields.unshift({
          name: 'material_id',
          label: 'Материал',
          type: 'string',
          required: productMaterials.some((m: any) => m.is_required),
          enum: productMaterials.map((m: any) => ({
            value: m.id,
            label: `${m.name} (${m.price} ${m.unit})`,
            price: m.price,
          })),
        });
      }
    }

    if (templateConfigData?.trim_size?.width && templateConfigData?.trim_size?.height) {
      const formatValue = `${templateConfigData.trim_size.width}×${templateConfigData.trim_size.height}`;
      const formatField = fields.find((f: any) => f.name === 'format');
      if (formatField) {
        if (Array.isArray(formatField.enum)) {
          if (!formatField.enum.includes(formatValue)) formatField.enum.unshift(formatValue);
        } else {
          formatField.enum = [formatValue];
        }
      } else {
        fields.unshift({ name: 'format', label: 'Формат', type: 'string', required: true, enum: [formatValue] });
      }
    }

    const simplifiedCutting = templateConfigData?.simplified?.cutting;
    if (simplifiedCutting === true) {
      if (!fields.some((f: any) => f.name === 'cutting')) {
        fields.push({ name: 'cutting', label: 'Резка', type: 'boolean', required: false });
      }
    }

    const simplifiedPages = templateConfigData?.simplified?.pages;
    if (Array.isArray(simplifiedPages?.options) && simplifiedPages.options.length > 0) {
      const rawOptions = simplifiedPages.options
        .map((value: any) => Number(value))
        .filter((value: number) => Number.isFinite(value) && value > 0);
      const uniqueOptions = (Array.from(new Set(rawOptions)) as number[]).sort((a: number, b: number) => a - b);
      if (uniqueOptions.length > 0) {
        const defaultPage = Number(simplifiedPages.default);
        const orderedOptions =
          Number.isFinite(defaultPage) && uniqueOptions.includes(defaultPage)
            ? [defaultPage, ...uniqueOptions.filter((opt) => opt !== defaultPage)]
            : uniqueOptions;
        const pagesField = fields.find((f: any) => f.name === 'pages');
        if (pagesField) {
          pagesField.type = pagesField.type || 'number';
          pagesField.enum = orderedOptions;
        } else {
          fields.push({ name: 'pages', label: 'Страницы', type: 'number', required: true, enum: orderedOptions });
        }
      }
    }

    let productOperations: any[] = [];
    try {
      const cols = await getTableColumns('product_operations_link');
      const hasIsOptional = cols.has('is_optional');
      const hasLinkedParam = cols.has('linked_parameter_name');

      const selectFields = [
        'pol.id as link_id', 'pol.sequence', 'pol.sort_order',
        'pol.is_required', 'pol.is_default',
        hasIsOptional ? 'pol.is_optional' : '0 as is_optional',
        hasLinkedParam ? 'pol.linked_parameter_name' : 'NULL as linked_parameter_name',
        'pol.price_multiplier', 'pol.conditions', 'pol.default_params',
        'pps.id as operation_id', 'pps.name as operation_name', 'pps.description as operation_description',
        'pps.price', 'pps.unit', 'pps.operation_type', 'pps.price_unit',
        'pps.setup_cost', 'pps.min_quantity', 'pps.max_quantity', 'pps.parameters',
      ];

      productOperations = await db.all(`
        SELECT ${selectFields.join(', ')}
        FROM product_operations_link pol
        JOIN post_processing_services pps ON pol.operation_id = pps.id
        WHERE pol.product_id = ? AND pps.is_active = 1
        ORDER BY pol.sequence, pol.sort_order
      `, [productId]);

      productOperations = productOperations.map((op: any) => {
        const parsed: any = { ...op };
        try { if (op.parameters) parsed.parameters = typeof op.parameters === 'string' ? JSON.parse(op.parameters) : op.parameters; } catch { parsed.parameters = null; }
        try { if (op.conditions) parsed.conditions = typeof op.conditions === 'string' ? JSON.parse(op.conditions) : op.conditions; } catch { parsed.conditions = null; }
        try { if (op.default_params) parsed.default_params = typeof op.default_params === 'string' ? JSON.parse(op.default_params) : op.default_params; } catch { parsed.default_params = null; }
        return parsed;
      });
    } catch (error) {
      logger.warn('Failed to load product operations', { productId, error });
    }

    const normalizedSimplified = sortSimplifiedTypesStable(
      normalizeSimplifiedTypeIds(templateConfigData?.simplified),
    );

    if (simplifiedHasRollPlotterSubtype(normalizedSimplified)) {
      const plotterRollFinFields: Array<{ name: string; label: string; type: string; required: boolean }> = [
        {
          name: 'plotter_weeding',
          label: 'Выборка',
          type: 'boolean',
          required: false,
        },
        {
          name: 'plotter_mounting',
          label: 'Накатка',
          type: 'boolean',
          required: false,
        },
      ];
      for (const f of plotterRollFinFields) {
        if (!fields.some((x: any) => x.name === f.name)) {
          fields.push(f);
        }
      }
    }

    // Для full schema CRM подгружаем полную складскую иерархию:
    // категория → тип материала → SKU. Для рулонов ширина нужна оператору в калькуляторе.
    // Compact schema ниже собирается отдельно и по-прежнему не содержит ширину рулона.
    const simplified = normalizedSimplified;
    let schemaMaterials = productMaterials;
    if (!isCompact && simplified && typeof simplified === 'object') {
      const materialIds = collectMaterialIdsFromSimplified(simplified);
      if (materialIds.length > 0) {
        const placeholders = materialIds.map(() => '?').join(',');
        const rows = await db.all<any>(
          `SELECT m.id, m.name, m.density, m.unit, m.sheet_price_single as price,
                  m.category_id, c.name as category_name, c.color as category_color,
                  m.material_type_id, mt.name as material_type_name, m.material_kind,
                  m.paper_type_id, pt.display_name as paper_type_name,
                  m.sheet_width, m.sheet_height, m.printable_width
           FROM materials m
           LEFT JOIN material_categories c ON c.id = m.category_id
           LEFT JOIN material_types mt ON mt.id = m.material_type_id
           LEFT JOIN paper_types pt ON pt.id = m.paper_type_id
           WHERE m.id IN (${placeholders}) AND m.is_active = 1`,
          materialIds
        );
        const materialUsageByType = await loadMaterialUsageByType(
          db,
          rows.map((row: any) => row.material_type_id),
        );
        schemaMaterials = rows.map((r: any) => ({
          id: r.id,
          name: r.name,
          density: r.density,
          category_id: r.category_id,
          category_name: r.category_name,
          category_color: r.category_color,
          material_type_id: r.material_type_id,
          material_type_name: r.material_type_name,
          ...(materialUsageByType.has(Number(r.material_type_id))
            ? { usage: materialUsageByType.get(Number(r.material_type_id)) }
            : {}),
          material_kind: r.material_kind,
          paper_type_name: r.paper_type_name,
          paper_type_id: r.paper_type_id,
          sheet_width: r.sheet_width,
          sheet_height: r.sheet_height,
          printable_width: r.printable_width,
          price: r.price ?? 0,
          unit: r.unit ?? 'лист',
        }));
        logger.info('[schema] Материалы из typeConfigs для simplified (полная складская иерархия)', { productId, count: schemaMaterials.length });
      }
    }

    const schema = {
      id: Number(productId),
      key: product.name.toLowerCase().replace(/\s+/g, '_'),
      name: product.name,
      type: product.name,
      description: product.description || '',
      fields,
      materials: schemaMaterials,
      operations: productOperations || [],
      template: {
        trim_size: templateConfigData?.trim_size || null,
        print_sheet: templateConstraints?.print_sheet || null,
        print_run: templateConfigData?.print_run || null,
        finishing: templateConfigData?.finishing || null,
        packaging: templateConfigData?.packaging || null,
        price_rules: templateConfigData?.price_rules || null,
        simplified: normalizedSimplified,
      },
      constraints: {
        allowed_paper_types: allowedPaperTypes || null,
        print_sheet: templateConstraints?.print_sheet || null,
        allowed_print_technologies: Array.isArray(productPrintSettings?.allowedTechnologies) ? productPrintSettings.allowedTechnologies : null,
        allowed_color_modes: Array.isArray(productPrintSettings?.allowedColorModes) ? productPrintSettings.allowedColorModes : null,
        allowed_sides: Array.isArray(productPrintSettings?.allowedSides) ? productPrintSettings.allowedSides : null,
        allowed_price_types: Array.isArray(templateConstraints?.allowed_price_types)
          ? templateConstraints.allowed_price_types
          : Array.isArray(templateConstraints?.overrides?.allowed_price_types)
            ? templateConstraints.overrides.allowed_price_types
            : [],
      },
    };

    if (isCompact) {
      const compactSimplified = compactSimplifiedForSite(schema.template.simplified);
      const materialIds = collectMaterialIdsFromSimplified(schema.template.simplified);
      let compactMaterials: Array<{
        id: number;
        name: string;
        density?: number;
        paper_type_id?: number;
        paper_type_name?: string;
        material_type_id?: number;
        material_type_name?: string;
        print_technology_name?: string;
        unit?: string;
      }> = [];
      if (materialIds.length > 0) {
        const placeholders = materialIds.map(() => '?').join(',');
        const rows = await db.all<any>(
          `SELECT m.id, m.name, m.density, m.unit, m.paper_type_id, pt.display_name as paper_type_name,
                  m.material_type_id, mt.name as material_type_name, m.material_kind
           FROM materials m
           LEFT JOIN paper_types pt ON pt.id = m.paper_type_id
           LEFT JOIN material_types mt ON mt.id = m.material_type_id
           WHERE m.id IN (${placeholders}) AND m.is_active = 1`,
          materialIds
        );
        const materialDriven = schema.template.simplified?.material_driven_printing === true;
        const materialUsageByType = materialDriven
          ? await loadMaterialUsageByType(
              db,
              rows.map((row: any) => row.material_type_id),
            )
          : new Map<number, Array<'indoor' | 'outdoor'>>();
        const printTechnologyByType = materialDriven
          ? await loadClientPrintTechnologyNames(
              db,
              rows.map((row: any) => row.material_type_id),
            )
          : new Map<number, string>();
        compactMaterials = rows.map((r) => ({
          id: r.id,
          name:
            r.material_kind === 'roll' && r.material_type_name
              ? r.material_type_name
              : r.name,
          ...(r.density != null ? { density: r.density } : {}),
          ...(r.paper_type_id != null && Number.isFinite(Number(r.paper_type_id))
            ? { paper_type_id: Number(r.paper_type_id) }
            : {}),
          ...(r.paper_type_name ? { paper_type_name: r.paper_type_name } : {}),
          ...(r.material_type_id != null && Number.isFinite(Number(r.material_type_id))
            ? { material_type_id: Number(r.material_type_id) }
            : {}),
          ...(r.material_type_name ? { material_type_name: r.material_type_name } : {}),
          ...(printTechnologyByType.get(Number(r.material_type_id))
            ? { print_technology_name: printTechnologyByType.get(Number(r.material_type_id)) }
            : {}),
          ...(materialUsageByType.has(Number(r.material_type_id))
            ? { usage: materialUsageByType.get(Number(r.material_type_id)) }
            : {}),
          ...(r.unit ? { unit: r.unit } : {}),
        }));
      }
      const serviceIds = collectServiceIdsFromSimplified(schema.template.simplified);
      // На сайт клиенту — только клиентские варианты (напр. матовая/глянцевая).
      // Ширину рулона в compact не отдаём: она для оператора в CRM и для биллинга на бэкенде.
      let serviceVariants: Record<string, Array<{ id: number; variantName: string; parameters?: Record<string, unknown>; sortOrder?: number }>> = {};
      if (serviceIds.length > 0) {
        try {
          const variantCols = await getTableColumns('service_variants');
          const hasParentCol = variantCols.has('parent_variant_id');
          const placeholders = serviceIds.map(() => '?').join(',');
          const variantRows = await db.all<any>(
            `SELECT id, service_id, variant_name, parameters, sort_order${hasParentCol ? ', parent_variant_id' : ''}
             FROM service_variants
             WHERE service_id IN (${placeholders}) AND (is_active = 1 OR is_active IS NULL)
             ORDER BY sort_order, id`,
            serviceIds
          );
          for (const row of variantRows) {
            const sid = String(row.service_id);
            if (!serviceVariants[sid]) serviceVariants[sid] = [];
            const parentId = hasParentCol ? Number(row.parent_variant_id) : null;
            const parameters = compactServiceVariantParametersForSite(
              row.parameters,
              Number.isFinite(parentId) ? parentId : null
            );
            serviceVariants[sid].push({
              id: row.id,
              variantName: row.variant_name,
              ...(parameters ? { parameters } : {}),
              ...(row.sort_order != null ? { sortOrder: row.sort_order } : {}),
            });
          }
        } catch (err) {
          logger.warn('[schema] Не удалось загрузить варианты услуг для compact', { error: (err as Error).message });
        }
      }
      const tierBoundaries = collectTierBoundariesFromSimplified(schema.template.simplified);
      let channelCatalog: PriceTypeDTO[] | null = null;
      try {
        channelCatalog = await PriceTypeRepository.list(true);
      } catch (err) {
        logger.warn('[schema] price_types catalog load failed for compact', { error: (err as Error).message });
      }
      const compactAllowedPriceTypes = channelCatalog
        ? resolveAllowedPriceTypeKeys({
            catalog: channelCatalog,
            productAllowed: schema.constraints.allowed_price_types,
            channel: compactChannel,
          })
        : schema.constraints.allowed_price_types;
      const filteredCompactSimplified = channelCatalog
        ? filterSimplifiedPriceTypesForChannel(
            compactSimplified,
            schema.constraints.allowed_price_types,
            channelCatalog,
            { channel: compactChannel }
          )
        : compactSimplified;
      const priceTypeKeyList = collectPriceTypeKeysFromSimplified(
        filteredCompactSimplified,
        compactAllowedPriceTypes
      );
      let priceTypeInfo: Record<string, { name: string; description?: string; slaLabel?: string; isUrgent?: boolean }> = {};
      if (priceTypeKeyList.length > 0) {
        try {
          const fromDb = await PriceTypeRepository.mapByKeys(priceTypeKeyList);
          for (const k of Object.keys(fromDb)) {
            const v = fromDb[k];
            if (!v) continue;
            priceTypeInfo[k] = {
              name: v.name,
              ...(v.description ? { description: v.description } : {}),
              ...(v.slaLabelWebsite ? { slaLabel: v.slaLabelWebsite } : {}),
              ...(v.isUrgent ? { isUrgent: true } : {}),
            };
          }
        } catch (err) {
          logger.warn('[schema] price_types for compact', { error: (err as Error).message });
        }
      }
      // Для simplified продуктов в compact — только allowed_price_types (остальное не используется)
      const hasSimplified = !!(schema.template.simplified?.sizes?.length || schema.template.simplified?.typeConfigs);
      const compactConstraints = hasSimplified
        ? { allowed_price_types: compactAllowedPriceTypes }
        : { ...schema.constraints, allowed_price_types: compactAllowedPriceTypes };
      const compactSchema = {
        id: schema.id, key: schema.key, name: schema.name, type: schema.type, description: schema.description,
        template: {
          trim_size: schema.template.trim_size,
          print_sheet: schema.template.print_sheet,
          print_run: schema.template.print_run,
          simplified: filteredCompactSimplified,
        },
        constraints: compactConstraints,
        operations: productOperations || [],
        ...(compactMaterials.length > 0 ? { materials: compactMaterials } : {}),
        ...(Object.keys(serviceVariants).length > 0 ? { service_variants: serviceVariants } : {}),
        ...(tierBoundaries.length > 0 ? { tier_boundaries: tierBoundaries } : {}),
        ...(Object.keys(priceTypeInfo).length > 0 ? { price_type_info: priceTypeInfo } : {}),
      };
      return { data: compactSchema, meta: { compact: true } };
    }

    return { data: schema };
      },
      45_000,
    );

    res.json(responseBody);
  } catch (error) {
    if (error === PRODUCT_SCHEMA_NOT_FOUND) {
      return res.status(404).json({ error: 'Product not found' });
    }
    logger.error('Error fetching product schema', error);
    res.status(500).json({ error: 'Failed to fetch product schema' });
  }
});

export default router;
