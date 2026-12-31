import { Request, Response } from 'express'
import { OrderService } from '../services/orderService'
import { asyncHandler } from '../../../middleware'
import { logger } from '../../../utils/logger'
import { getDb, getReadDb } from '../../../config/database'
import { saveBufferToOrderFiles } from '../../../config/upload'
import { setLastWebsiteOrderAt } from '../../../utils/poolSync'
import { getCachedData, peekCachedData, setCachedData } from '../../../utils/dataCache'
import { normalizeWebsiteItems } from '../utils/websiteOrderNormalize'
import {
  attachEditorDraftsToOrderItems,
  prepareWebsiteItemsWithEditorDrafts,
} from '../../../services/editorDraftWebsitePrepare'
import { completeEditorOrderIntake } from '../../../services/editorOrderIntakeService'
import {
  ensureWebsiteCustomer,
  ensureWebsiteLegalCustomer,
} from '../../../services/editorDraftOwnerService'
import {
  WEBSITE_ORDER_STATUS_CACHE_PREFIX,
  invalidateWebsiteOrderStatusCache,
  mapCrmStatusToWebsiteStatus,
} from '../../../services/websiteOrderStatusSyncService'
import { resolveOrderReadyAtMs } from '../../../utils/orderReadySla'
import { parseWebsiteOrderDelivery } from '../../../types/websiteOrderDelivery'
import { hasColumn } from '../../../utils/tableSchemaCache'
import {
  TaxpayerRegistryError,
  taxpayerRegistryService,
} from '../../../services/taxpayerRegistryService'
import {
  WebsiteCorporateCheckoutError,
  validateWebsiteCorporateCheckout,
} from '../../../services/websiteCorporateCheckoutService'
import {
  CustomerBonusError,
  CustomerBonusService,
} from '../../customers/services/customerBonusService'

const WEBSITE_ACTIVE_STATUS_TTL_MS = 30_000
const WEBSITE_TERMINAL_STATUS_TTL_MS = 5 * 60_000
const WEBSITE_STATUS_BATCH_MAX_IDS = 200

type WebsiteOrderStatusRow = {
  id: number
  number?: string | null
  source?: string | null
  status?: number | null
  statusName?: string | null
  createdAt?: string | null
}

type WebsiteOrderStatusPayload = {
  id: number
  number?: string | null
  crmStatusId: number
  crmStatusName: string | null
  websiteStatus: ReturnType<typeof mapCrmStatusToWebsiteStatus>
  readyAt: string | null
}

type WebsiteOrderSlaExtractedRow = {
  orderId: number
  type?: string | null
  readyDate?: unknown
  priceType?: unknown
  price_type?: unknown
  pricingType?: unknown
  urgency?: unknown
  productId?: unknown
  productType?: unknown
  photoType?: unknown
  productName?: unknown
  description?: unknown
  spec_printType?: unknown
  spec_productId?: unknown
  spec_productType?: unknown
  spec_photoType?: unknown
  spec_paperType?: unknown
  spec_withWhiteBorders?: unknown
  has_spec_with_white_borders?: number | null
  spec_priceType?: unknown
  spec_price_type?: unknown
  spec_pricingType?: unknown
  spec_urgency?: unknown
  cfg_priceType?: unknown
  cfg_price_type?: unknown
  cfg_pricingType?: unknown
  cfg_urgency?: unknown
}

function isTerminalWebsiteOrderStatus(status: string): boolean {
  return status === 'issued' || status === 'cancelled'
}

function websiteOrderStatusTtlMs(status: string): number {
  return isTerminalWebsiteOrderStatus(status)
    ? WEBSITE_TERMINAL_STATUS_TTL_MS
    : WEBSITE_ACTIVE_STATUS_TTL_MS
}

function buildCompactSlaParamsFromRow(row: WebsiteOrderSlaExtractedRow): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  const topKeys: Array<keyof WebsiteOrderSlaExtractedRow> = [
    'readyDate',
    'priceType',
    'price_type',
    'pricingType',
    'urgency',
    'productId',
    'productType',
    'photoType',
    'productName',
    'description',
  ]
  for (const key of topKeys) {
    if (row[key] != null) {
      params[key] = row[key]
    }
  }

  const specs: Record<string, unknown> = {}
  if (row.spec_printType != null) specs.printType = row.spec_printType
  if (row.spec_productId != null) specs.productId = row.spec_productId
  if (row.spec_productType != null) specs.productType = row.spec_productType
  if (row.spec_photoType != null) specs.photoType = row.spec_photoType
  if (row.spec_paperType != null) specs.paperType = row.spec_paperType
  if (Number(row.has_spec_with_white_borders) === 1) {
    specs.withWhiteBorders = row.spec_withWhiteBorders ?? null
  }
  if (row.spec_priceType != null) specs.priceType = row.spec_priceType
  if (row.spec_price_type != null) specs.price_type = row.spec_price_type
  if (row.spec_pricingType != null) specs.pricingType = row.spec_pricingType
  if (row.spec_urgency != null) specs.urgency = row.spec_urgency
  if (Object.keys(specs).length > 0) {
    params.specifications = specs
  }

  const config: Record<string, unknown> = {}
  if (row.cfg_priceType != null) config.priceType = row.cfg_priceType
  if (row.cfg_price_type != null) config.price_type = row.cfg_price_type
  if (row.cfg_pricingType != null) config.pricingType = row.cfg_pricingType
  if (row.cfg_urgency != null) config.urgency = row.cfg_urgency
  if (Object.keys(config).length > 0) {
    params.configuration = config
  }

  return params
}

async function loadWebsiteOrderSlaItems(
  db: Awaited<ReturnType<typeof getDb>>,
  orderIds: number[],
): Promise<Map<number, Array<{ type?: string | null; params?: unknown }>>> {
  const byOrder = new Map<number, Array<{ type?: string | null; params?: unknown }>>()
  if (orderIds.length === 0) return byOrder

  const placeholders = orderIds.map(() => '?').join(',')
  try {
    const rows = (await db.all<WebsiteOrderSlaExtractedRow[]>(
      `SELECT
         orderId,
         type,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.readyDate') ELSE NULL END AS readyDate,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.priceType') ELSE NULL END AS priceType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.price_type') ELSE NULL END AS price_type,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.pricingType') ELSE NULL END AS pricingType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.urgency') ELSE NULL END AS urgency,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.productId') ELSE NULL END AS productId,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.productType') ELSE NULL END AS productType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.photoType') ELSE NULL END AS photoType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.productName') ELSE NULL END AS productName,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.description') ELSE NULL END AS description,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.printType') ELSE NULL END AS spec_printType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.productId') ELSE NULL END AS spec_productId,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.productType') ELSE NULL END AS spec_productType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.photoType') ELSE NULL END AS spec_photoType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.paperType') ELSE NULL END AS spec_paperType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.withWhiteBorders') ELSE NULL END AS spec_withWhiteBorders,
         CASE WHEN params IS NOT NULL AND json_valid(params) AND json_type(params, '$.specifications.withWhiteBorders') IS NOT NULL THEN 1 ELSE 0 END AS has_spec_with_white_borders,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.priceType') ELSE NULL END AS spec_priceType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.price_type') ELSE NULL END AS spec_price_type,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.pricingType') ELSE NULL END AS spec_pricingType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.specifications.urgency') ELSE NULL END AS spec_urgency,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.configuration.priceType') ELSE NULL END AS cfg_priceType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.configuration.price_type') ELSE NULL END AS cfg_price_type,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.configuration.pricingType') ELSE NULL END AS cfg_pricingType,
         CASE WHEN params IS NOT NULL AND json_valid(params) THEN json_extract(params, '$.configuration.urgency') ELSE NULL END AS cfg_urgency
       FROM items
       WHERE orderId IN (${placeholders})
       ORDER BY id ASC`,
      orderIds,
    )) as WebsiteOrderSlaExtractedRow[]

    for (const row of Array.isArray(rows) ? rows : []) {
      const list = byOrder.get(row.orderId) ?? []
      list.push({ type: row.type, params: buildCompactSlaParamsFromRow(row) })
      byOrder.set(row.orderId, list)
    }
    return byOrder
  } catch {
    const fallbackRows = (await db.all<Array<{ orderId: number; type?: string | null; params?: unknown }>>(
      `SELECT orderId, type, params FROM items WHERE orderId IN (${placeholders}) ORDER BY id ASC`,
      orderIds,
    )) as Array<{ orderId: number; type?: string | null; params?: unknown }>

    for (const row of Array.isArray(fallbackRows) ? fallbackRows : []) {
      const list = byOrder.get(row.orderId) ?? []
      list.push({ type: row.type, params: row.params })
      byOrder.set(row.orderId, list)
    }
    return byOrder
  }
}

function buildWebsiteOrderStatusPayload(
  row: WebsiteOrderStatusRow,
  items: Array<{ type?: string | null; params?: unknown }>,
): WebsiteOrderStatusPayload {
  const crmStatusId = Number(row.status ?? 0)
  const readyMs = resolveOrderReadyAtMs({
    createdAt: row.createdAt,
    source: row.source,
    items,
  })
  return {
    id: row.id,
    number: row.number,
    crmStatusId,
    crmStatusName: row.statusName ?? null,
    websiteStatus: mapCrmStatusToWebsiteStatus(crmStatusId, row.statusName),
    readyAt: readyMs != null ? new Date(readyMs).toISOString() : null,
  }
}

function readWebsiteDeliveryFromBody(body: Record<string, unknown>) {
  if (!Object.prototype.hasOwnProperty.call(body, 'delivery')) {
    return { delivery: null as null, error: null as string | null }
  }
  if (body.delivery == null) {
    return { delivery: null, error: null }
  }
  const delivery = parseWebsiteOrderDelivery(body.delivery)
  if (!delivery) {
    return {
      delivery: null,
      error: 'Поле delivery: обязательны kind, providerId и label',
    }
  }
  return { delivery, error: null }
}

function getSafeServerErrorMessage(fallback: string, error: any): string {
  return process.env.NODE_ENV === 'production'
    ? fallback
    : (error?.message ?? fallback)
}

function isEditorDraftOrderError(error: any): boolean {
  const message = String(error?.message ?? '')
  return message.includes('Editor draft') || message.includes('Draft ')
}

const latestSearchSeqByUser = new Map<number, number>()

export class OrderController {
  static async getAllOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) {
        res.status(401).json({ message: 'Unauthorized' })
        return
      }
      const issuedOn = (req as any).query?.issued_on as string | undefined
      const dateFilter = (req as any).query?.date as string | undefined
      const all = (req as any).query?.all === '1' || (req as any).query?.all === true
      const poolActiveOnly = (req as any).query?.poolActiveOnly === '1' || (req as any).query?.poolActiveOnly === true
      const light = (req as any).query?.light === '1' || (req as any).query?.light === true
      const limitRaw = (req as any).query?.limit
      const limitParsed = limitRaw != null && limitRaw !== '' ? parseInt(String(limitRaw), 10) : undefined
      const departmentIdRaw = (req as any).query?.department_id
      const departmentId =
        departmentIdRaw != null && departmentIdRaw !== ''
          ? parseInt(String(departmentIdRaw), 10)
          : undefined
      const scopedDepartmentId = Number.isFinite(departmentId) ? departmentId : undefined
      if (issuedOn && /^\d{4}-\d{2}-\d{2}$/.test(issuedOn.slice(0, 10))) {
        const orders = all
          ? await OrderService.getOrdersIssuedOnAll(issuedOn)
          : await OrderService.getOrdersIssuedOn(authUser.id, issuedOn)
        res.json(orders)
        return
      }
      const day =
        dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(String(dateFilter).slice(0, 10))
          ? String(dateFilter).slice(0, 10)
          : undefined
      // all=1: страница Order Pool — все пользователи (не только админ) видят заказы всех
      const orders = all
        ? await OrderService.getAllOrdersForPool({
            activeOnly: poolActiveOnly,
            departmentId: scopedDepartmentId,
            limit: Number.isFinite(limitParsed) ? limitParsed : 150,
            light: Boolean(light),
          })
        : await OrderService.getAllOrders(authUser.id, day)
      res.json(orders)
    } catch (error: any) {
      const msg = error?.message ?? String(error)
      logger.error('Error in /api/orders', { error: msg, stack: error?.stack })
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to load orders', error),
      })
    }
  }

  static async reassignOrder(req: Request, res: Response) {
    try {
      const { number } = req.params as { number: string }
      const { userId } = req.body as { userId: number }
      if (!number || !userId) {
        res.status(400).json({ error: 'number and userId are required' })
        return
      }
      const result = await OrderService.reassignOrderByNumber(number, userId)
      res.json(result)
    } catch (error: any) {
      const status = error?.message === 'Заказ не найден' ? 404 : 400
      res.status(status).json({ error: error?.message ?? 'Error' })
    }
  }

  static async cancelOnline(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id: number } | undefined
      const cancelReason = String((req.body as any)?.cancel_reason || '').trim()
      if (!cancelReason) {
        res.status(400).json({ error: 'Необходимо указать причину отмены' })
        return
      }
      const result = await OrderService.softCancelOrder(id, authUser?.id, cancelReason)
      res.json({ id, ...result })
    } catch (error: any) {
      res.status(400).json({ error: error.message })
    }
  }

  static async createOrder(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number } | undefined
      const { customerName, customerPhone, customerEmail, prepaymentAmount, date, customer_id, payment_channel, fulfillment_department_id } = req.body || {}
      
      const order = await OrderService.createOrder(
        customerName,
        customerPhone,
        customerEmail,
        prepaymentAmount,
        authUser?.id,
        date,
        undefined,
        customer_id,
        payment_channel
      )
      if (fulfillment_department_id != null && Number.isFinite(Number(fulfillment_department_id))) {
        await OrderService.setFulfillmentDepartmentId(order.id, Number(fulfillment_department_id))
        ;(order as any).fulfillment_department_id = Number(fulfillment_department_id)
      }
      
      res.status(201).json(order)
    } catch (error: any) {
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка создания заказа', error) })
    }
  }

  /**
   * Публичный эндпоинт для создания заказа с сайта (без авторизации CRM).
   * Требует заголовок X-API-Key или Authorization: Bearer <WEBSITE_ORDER_API_KEY>.
   * Заказ создаётся с source='website', userId=null и попадает в пул заказов.
   */
  static async createOrderFromWebsite(req: Request, res: Response) {
    try {
      const body = req.body || {}
      const { customerName, customerPhone, customerEmail, prepaymentAmount, items, customer_id } = body
      const paymentMethodRaw = body.paymentMethod ?? body.payment_method
      const isCorporate = paymentMethodRaw === 'corporate'
      let resolvedCustomerName = customerName
      let resolvedCustomerPhone = customerPhone
      let resolvedCustomerEmail = customerEmail
      let resolvedPrepaymentAmount = prepaymentAmount
      let resolvedCustomerId =
        customer_id != null && Number.isFinite(Number(customer_id)) ? Number(customer_id) : null
      let paymentChannel: 'invoice' | undefined

      if (isCorporate) {
        const { legalCustomer } = await validateWebsiteCorporateCheckout(body.legalCustomer)
        const ensured = await ensureWebsiteLegalCustomer(legalCustomer)
        resolvedCustomerName = legalCustomer.company_name
        resolvedCustomerPhone = legalCustomer.phone
        resolvedCustomerEmail = legalCustomer.email
        resolvedPrepaymentAmount = 0
        resolvedCustomerId = ensured.id
        paymentChannel = 'invoice'
      }
      // online → BePaid pending; cash-on-delivery/offline → явно не online (иначе DEFAULT 'online' в SQLite)
      const paymentMethodHint =
        paymentMethodRaw === 'online'
          ? ('online' as const)
          : paymentMethodRaw === 'cash-on-delivery' ||
              paymentMethodRaw === 'offline' ||
              paymentMethodRaw === 'corporate'
            ? ('offline' as const)
            : null
      const { delivery, error: deliveryError } = readWebsiteDeliveryFromBody(body)
      if (deliveryError) {
        res.status(400).json({ error: deliveryError, message: deliveryError })
        return
      }

      // Логируем входящие данные с сайта для отладки (без больших полей)
      logger.info('createOrderFromWebsite: входящий запрос', {
        bodyKeys: Object.keys(body),
        deliveryKind: delivery?.kind ?? null,
        deliveryProviderId: delivery?.providerId ?? null,
        paymentMethod: paymentMethodHint,
        itemsCount: Array.isArray(items) ? items.length : 0,
        items: Array.isArray(items)
          ? items.map((it: any, i: number) => ({
              index: i,
              type: it?.type ?? null,
              paramsKeys: it?.params && typeof it.params === 'object' ? Object.keys(it.params) : (typeof it?.params === 'string' ? ['string'] : []),
              price: it?.price ?? null,
              quantity: it?.quantity ?? null,
              priceType: it?.priceType ?? it?.price_type ?? (it?.params && typeof it.params === 'object' ? (it.params.priceType ?? it.params.price_type) : null),
            }))
          : null,
      })

      if (!resolvedCustomerName && !resolvedCustomerPhone) {
        res.status(400).json({
          error: 'Необходимо указать имя или телефон клиента',
          message: 'customerName or customerPhone is required'
        })
        return
      }

      if (!isCorporate && !resolvedCustomerId && (resolvedCustomerPhone || resolvedCustomerEmail)) {
        try {
          const ensured = await ensureWebsiteCustomer({
            phone: resolvedCustomerPhone,
            email: resolvedCustomerEmail,
            name: resolvedCustomerName,
          })
          resolvedCustomerId = ensured.id
        } catch (err: unknown) {
          logger.warn('createOrderFromWebsite: не удалось ensure customer', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      const rawWebsiteBonus = body.bonusSpent ?? body.bonus_spent
      const requestedWebsiteBonus = Number(String(rawWebsiteBonus ?? '').replace(',', '.'))
      const hasWebsiteBonusSpent =
        !isCorporate && Number.isFinite(requestedWebsiteBonus) && requestedWebsiteBonus > 0

      if (items != null && Array.isArray(items) && items.length > 0) {
        const normalizedItems = normalizeWebsiteItems(items)
        const editorDraftPrepared = await prepareWebsiteItemsWithEditorDrafts(normalizedItems)
        const result = await OrderService.createOrderWithAutoDeduction({
          customerName: resolvedCustomerName || undefined,
          customerPhone: resolvedCustomerPhone || undefined,
          customerEmail: resolvedCustomerEmail || undefined,
          prepaymentAmount: resolvedPrepaymentAmount,
          userId: undefined,
          customer_id: resolvedCustomerId ?? undefined,
          source: 'website',
          delivery,
          paymentMethod: paymentMethodHint,
          paymentChannel,
          hasBonusSpent: hasWebsiteBonusSpent,
          items: editorDraftPrepared.items
        })
        await attachEditorDraftsToOrderItems(result.order.id, result.itemIds ?? [], editorDraftPrepared.editorDraftItems)
        await completeEditorOrderIntake({
          orderId: result.order.id,
          customerId: resolvedCustomerId,
          itemIds: result.itemIds ?? [],
          editorDraftItems: editorDraftPrepared.editorDraftItems,
        })
        if (hasWebsiteBonusSpent) {
          try {
            const bonusRes = await CustomerBonusService.spendForOrder(
              result.order.id,
              requestedWebsiteBonus,
              undefined,
              { fromWebsite: true },
            )
            if (bonusRes.bonusSpent > 0) {
              ;(result.order as any).bonus_spent = bonusRes.bonusSpent
              ;(result.order as any).bonusSpent = bonusRes.bonusSpent
            }
          } catch (err: unknown) {
            logger.warn('createOrderFromWebsite: не удалось учесть bonusSpent', {
              orderId: result.order.id,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
        setLastWebsiteOrderAt(Date.now())
        res.status(201).json({
          order: result.order,
          deductionResult: result.deductionResult,
          itemIds: result.itemIds ?? [],
          message: 'Заказ с сайта создан'
        })
        return
      }

      const order = await OrderService.createOrder(
        resolvedCustomerName || undefined,
        resolvedCustomerPhone || undefined,
        resolvedCustomerEmail || undefined,
        resolvedPrepaymentAmount,
        undefined,
        undefined,
        'website',
        resolvedCustomerId ?? undefined,
        paymentChannel,
        paymentMethodHint,
        { hasBonusSpent: hasWebsiteBonusSpent },
      )
      if (delivery) {
        await OrderService.persistOrderDelivery(order.id, delivery)
      }
      const db = await getDb()
      const rawOrder = await db.get('SELECT * FROM orders WHERE id = ?', order.id)
      setLastWebsiteOrderAt(Date.now())
      res.status(201).json({
        order: OrderService.toApiOrder({ ...(rawOrder as Record<string, unknown>), items: [] }),
        message: 'Заказ с сайта создан',
      })
    } catch (error: any) {
      logger.error('createOrderFromWebsite error', { error: error?.message, stack: error?.stack })
      if (error instanceof WebsiteCorporateCheckoutError) {
        res.status(error.status).json({ error: error.message, message: 'Invalid legalCustomer' })
        return
      }
      if (isEditorDraftOrderError(error)) {
        res.status(400).json({
          error: getSafeServerErrorMessage('Ошибка editor draft', error),
          message: 'Invalid editor draft'
        })
        return
      }
      res.status(500).json({
        error: getSafeServerErrorMessage('Ошибка создания заказа', error),
        message: 'Internal server error'
      })
    }
  }

  /** GET /api/orders/from-website/taxpayers/:unp — lookup официального ГРП МНС. */
  static async lookupWebsiteTaxpayer(req: Request, res: Response) {
    try {
      const taxpayer = await taxpayerRegistryService.lookup(req.params.unp)
      res.json(taxpayer)
    } catch (error) {
      if (error instanceof TaxpayerRegistryError) {
        res.status(error.status).json({ error: error.message, code: error.code })
        return
      }
      res.status(502).json({ error: 'Сервис ГРП МНС временно недоступен' })
    }
  }

  /** GET /api/orders/from-website/:orderId/status — статус для личного кабинета сайта. */
  static async getWebsiteOrderStatus(req: Request, res: Response) {
    const orderId = Number(req.params.orderId)
    if (!Number.isFinite(orderId) || orderId <= 0) {
      res.status(400).json({ error: 'Некорректный ID заказа' })
      return
    }

    const cacheKey = `${WEBSITE_ORDER_STATUS_CACHE_PREFIX}${orderId}`
    try {
      const payload = await getCachedData<WebsiteOrderStatusPayload>(
        cacheKey,
        async () => {
          const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()
          const row = await db.get<WebsiteOrderStatusRow>(
            `SELECT o.id, o.number, o.source, o.status, os.name as statusName,
                    COALESCE(o.createdAt, o.created_at) as createdAt
             FROM orders o
             LEFT JOIN order_statuses os ON os.id = o.status
             WHERE o.id = ?`,
            [orderId]
          )

          if (!row) {
            throw { statusCode: 404, error: 'Заказ не найден' }
          }
          if (row.source !== 'website') {
            throw { statusCode: 403, error: 'Статус доступен только для заказов с сайта' }
          }

          const itemsByOrder = await loadWebsiteOrderSlaItems(db, [orderId])
          return buildWebsiteOrderStatusPayload(row, itemsByOrder.get(orderId) ?? [])
        },
        WEBSITE_ACTIVE_STATUS_TTL_MS,
      )

      if (isTerminalWebsiteOrderStatus(payload.websiteStatus)) {
        setCachedData(cacheKey, payload, WEBSITE_TERMINAL_STATUS_TTL_MS)
      }

      res.json(payload)
    } catch (err: any) {
      if (err && (err.statusCode === 404 || err.statusCode === 403) && typeof err.error === 'string') {
        res.status(err.statusCode).json({ error: err.error })
        return
      }
      throw err
    }
  }

  /**
   * GET /api/orders/from-website/statuses?ids=1,2,3
   * POST /api/orders/from-website/statuses { orderIds: number[] }
   * Пакетное получение статусов заказов с сайта (до 200 ID за один запрос).
   */
  static async getWebsiteOrderStatusesBatch(req: Request, res: Response) {
    const rawIds: unknown[] = []
    if (req.method === 'GET') {
      const q = req.query.ids ?? req.query.orderIds
      const parts = Array.isArray(q) ? q : q != null ? [q] : []
      for (const part of parts) {
        for (const token of String(part).split(',')) {
          rawIds.push(token.trim())
        }
      }
    } else {
      const body = (req.body ?? {}) as { orderIds?: unknown; ids?: unknown }
      const list = Array.isArray(body.orderIds)
        ? body.orderIds
        : Array.isArray(body.ids)
          ? body.ids
          : []
      rawIds.push(...list)
    }

    const orderIds = Array.from(
      new Set(
        rawIds
          .map((value) => Number(value))
          .filter((id) => Number.isFinite(id) && id > 0)
          .map((id) => Math.trunc(id)),
      ),
    ).slice(0, WEBSITE_STATUS_BATCH_MAX_IDS)

    if (orderIds.length === 0) {
      res.status(400).json({ error: 'Передайте список ID заказов (orderIds или ids)' })
      return
    }

    const statuses: Record<string, WebsiteOrderStatusPayload> = {}
    const items: WebsiteOrderStatusPayload[] = []
    const missingIds: number[] = []

    for (const id of orderIds) {
      const cached = peekCachedData<WebsiteOrderStatusPayload>(`${WEBSITE_ORDER_STATUS_CACHE_PREFIX}${id}`)
      if (cached) {
        statuses[String(id)] = cached
        items.push(cached)
      } else {
        missingIds.push(id)
      }
    }

    if (missingIds.length > 0) {
      const db = typeof getReadDb === 'function' ? await getReadDb() : await getDb()
      const placeholders = missingIds.map(() => '?').join(',')
      const rows = (await db.all<WebsiteOrderStatusRow[]>(
        `SELECT o.id, o.number, o.source, o.status, os.name as statusName,
                COALESCE(o.createdAt, o.created_at) as createdAt
         FROM orders o
         LEFT JOIN order_statuses os ON os.id = o.status
         WHERE o.id IN (${placeholders}) AND o.source = 'website'`,
        missingIds,
      )) as WebsiteOrderStatusRow[]

      const foundRows = Array.isArray(rows) ? rows : []
      const foundIds = foundRows.map((row) => row.id)
      const itemsByOrder = await loadWebsiteOrderSlaItems(db, foundIds)

      for (const row of foundRows) {
        const payload = buildWebsiteOrderStatusPayload(row, itemsByOrder.get(row.id) ?? [])
        setCachedData(
          `${WEBSITE_ORDER_STATUS_CACHE_PREFIX}${row.id}`,
          payload,
          websiteOrderStatusTtlMs(payload.websiteStatus),
        )
        statuses[String(row.id)] = payload
        items.push(payload)
      }
    }

    res.json({ statuses, items })
  }

  /**
   * POST /api/orders/from-website/confirm-prepayment
   * POST /api/orders/from-website/:orderId/confirm-prepayment
   * Webhook BePaid на сайте: зафиксировать оплату только после successful.
   */
  static async confirmWebsiteOrderPrepayment(req: Request, res: Response) {
    const body = (req.body ?? {}) as {
      amount?: unknown
      paymentStatus?: unknown
      paymentId?: unknown
      orderNumber?: unknown
    }

    const rawAmount = Number(body.amount ?? 0)
    const paymentStatus = String(body.paymentStatus ?? '').trim().toLowerCase()
    const paymentId =
      typeof body.paymentId === 'string' ? String(body.paymentId).trim() : null
    const orderNumber =
      typeof body.orderNumber === 'string' ? String(body.orderNumber).trim() : ''

    const orderIdParam = Number(req.params.orderId)
    const orderIdFromPath =
      Number.isFinite(orderIdParam) && orderIdParam > 0 ? Math.trunc(orderIdParam) : null

    const db = await getDb()
    let row = orderIdFromPath
      ? await db.get<{ id: number; source?: string | null; number?: string | null }>(
          'SELECT id, source, number FROM orders WHERE id = ?',
          orderIdFromPath
        )
      : undefined

    if (!row && orderNumber) {
      row = await db.get<{ id: number; source?: string | null; number?: string | null }>(
        'SELECT id, source, number FROM orders WHERE number = ?',
        orderNumber
      )
    }

    if (!row) {
      res.status(404).json({ error: 'Заказ не найден' })
      return
    }

    const orderId = row.id

    let hasPrepaymentUpdatedAt = false
    try {
      hasPrepaymentUpdatedAt = await hasColumn('orders', 'prepaymentUpdatedAt')
    } catch {
      hasPrepaymentUpdatedAt = false
    }

    const isSuccessful = paymentStatus === 'successful' || paymentStatus === 'paid'

    if (isSuccessful) {
      const amount = rawAmount > 0 ? rawAmount : 0
      if (amount <= 0) {
        res.status(400).json({ error: 'amount обязателен при successful' })
        return
      }
      const updateSql = hasPrepaymentUpdatedAt
        ? `UPDATE orders SET prepaymentAmount = ?, prepaymentStatus = 'paid', paymentMethod = 'online',
           paymentUrl = NULL, paymentId = ?, prepaymentUpdatedAt = datetime('now','localtime'), updated_at = datetime('now','localtime')
           WHERE id = ?`
        : `UPDATE orders SET prepaymentAmount = ?, prepaymentStatus = 'paid', paymentMethod = 'online',
           paymentUrl = NULL, paymentId = ?, updated_at = datetime('now','localtime') WHERE id = ?`
      await db.run(updateSql, amount, paymentId, orderId)
      invalidateWebsiteOrderStatusCache(orderId)
      const updated = await db.get('SELECT * FROM orders WHERE id = ?', orderId)
      res.json({ ok: true, order: OrderService.toApiOrder({ ...(updated as Record<string, unknown>), items: [] }) })
      return
    }

    if (paymentStatus === 'failed') {
      const updateSql = hasPrepaymentUpdatedAt
        ? `UPDATE orders SET prepaymentAmount = 0, prepaymentStatus = 'failed', paymentMethod = 'online',
           paymentId = ?, updated_at = datetime('now','localtime') WHERE id = ?`
        : `UPDATE orders SET prepaymentAmount = 0, prepaymentStatus = 'failed', paymentMethod = 'online',
           paymentId = ?, updated_at = datetime('now','localtime') WHERE id = ?`
      await db.run(updateSql, paymentId, orderId)
      invalidateWebsiteOrderStatusCache(orderId)
      res.json({ ok: true, skipped: false, paymentStatus: 'failed' })
      return
    }

    res.json({ ok: true, skipped: true, paymentStatus })
  }

  /**
   * Создание заказа с сайта в одном запросе с файлами (multipart/form-data).
   * Поля: customerName, customerPhone, customerEmail, prepaymentAmount, customer_id, items (JSON-строка).
   * Файлы: поле "file" (можно несколько — file[] или несколько полей file).
   */
  static async createOrderFromWebsiteWithFiles(req: Request, res: Response) {
    try {
      const body = req.body || {}
      let items = body.items

      // Логируем входящие данные с сайта для отладки (без файлов)
      logger.info('createOrderFromWebsiteWithFiles: входящий запрос', {
        bodyKeys: Object.keys(body),
        itemsRawType: typeof items,
        itemsCount: Array.isArray(items) ? items.length : (typeof items === 'string' ? '(JSON string)' : 0),
        items: Array.isArray(items)
          ? items.map((it: any, i: number) => ({
              index: i,
              type: it?.type ?? null,
              paramsKeys: it?.params && typeof it.params === 'object' ? Object.keys(it.params) : [],
              price: it?.price ?? null,
              quantity: it?.quantity ?? null,
              priceType: it?.priceType ?? it?.price_type ?? null,
            }))
          : null,
      })
      if (typeof items === 'string') {
        try {
          items = JSON.parse(items)
        } catch {
          items = undefined
        }
      }
      if (Array.isArray(items) && items.length > 0) {
        logger.info('createOrderFromWebsiteWithFiles: разобранные items', {
          items: items.map((it: any, i: number) => ({
            index: i,
            type: it?.type ?? null,
            paramsKeys: it?.params && typeof it.params === 'object' ? Object.keys(it.params) : [],
            priceType: it?.priceType ?? it?.price_type ?? (it?.params && typeof it.params === 'object' ? (it.params.priceType ?? it.params.price_type) : null),
          })),
        })
      }
      const customerName = body.customerName != null ? String(body.customerName) : undefined
      const customerPhone = body.customerPhone != null ? String(body.customerPhone) : undefined
      const customerEmail = body.customerEmail != null ? String(body.customerEmail) : undefined
      const prepaymentAmount = body.prepaymentAmount != null ? Number(body.prepaymentAmount) : undefined
      const rawCustomerId = body.customer_id != null ? Number(body.customer_id) : NaN
      let resolvedCustomerId: number | null = Number.isFinite(rawCustomerId) && rawCustomerId > 0 ? rawCustomerId : null
      const paymentMethodRaw = body.paymentMethod ?? body.payment_method
      const paymentMethodHint =
        paymentMethodRaw === 'online'
          ? ('online' as const)
          : paymentMethodRaw === 'cash-on-delivery' ||
              paymentMethodRaw === 'offline' ||
              paymentMethodRaw === 'corporate'
            ? ('offline' as const)
            : null
      const { delivery, error: deliveryError } = readWebsiteDeliveryFromBody(body)
      if (deliveryError) {
        res.status(400).json({ error: deliveryError, message: deliveryError })
        return
      }

      if (!customerName && !customerPhone) {
        res.status(400).json({
          error: 'Необходимо указать имя или телефон клиента',
          message: 'customerName or customerPhone is required'
        })
        return
      }

      if (!resolvedCustomerId && (customerPhone || customerEmail)) {
        try {
          const ensured = await ensureWebsiteCustomer({
            phone: customerPhone,
            email: customerEmail,
            name: customerName,
          })
          resolvedCustomerId = ensured.id
        } catch (err: unknown) {
          logger.warn('createOrderFromWebsiteWithFiles: не удалось ensure customer', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      const rawWebsiteBonus = body.bonusSpent ?? body.bonus_spent
      const requestedWebsiteBonus = Number(String(rawWebsiteBonus ?? '').replace(',', '.'))
      const hasWebsiteBonusSpent = Number.isFinite(requestedWebsiteBonus) && requestedWebsiteBonus > 0

      let order: { id: number; [key: string]: any }
      let deductionResult: any

      if (items != null && Array.isArray(items) && items.length > 0) {
        const normalizedItems = normalizeWebsiteItems(items)
        const editorDraftPrepared = await prepareWebsiteItemsWithEditorDrafts(normalizedItems)
        const result = await OrderService.createOrderWithAutoDeduction({
          customerName,
          customerPhone,
          customerEmail,
          prepaymentAmount,
          userId: undefined,
          customer_id: resolvedCustomerId ?? undefined,
          source: 'website',
          delivery,
          paymentMethod: paymentMethodHint,
          hasBonusSpent: hasWebsiteBonusSpent,
          items: editorDraftPrepared.items
        })
        order = result.order as any
        deductionResult = result.deductionResult
        await attachEditorDraftsToOrderItems(result.order.id, result.itemIds ?? [], editorDraftPrepared.editorDraftItems)
        await completeEditorOrderIntake({
          orderId: result.order.id,
          customerId: resolvedCustomerId,
          itemIds: result.itemIds ?? [],
          editorDraftItems: editorDraftPrepared.editorDraftItems,
        })
        if (hasWebsiteBonusSpent) {
          try {
            const bonusRes = await CustomerBonusService.spendForOrder(
              result.order.id,
              requestedWebsiteBonus,
              undefined,
              { fromWebsite: true },
            )
            if (bonusRes.bonusSpent > 0) {
              order.bonus_spent = bonusRes.bonusSpent
              order.bonusSpent = bonusRes.bonusSpent
            }
          } catch (err: unknown) {
            logger.warn('createOrderFromWebsiteWithFiles: не удалось учесть bonusSpent', {
              orderId: result.order.id,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
      } else {
        order = await OrderService.createOrder(
          customerName,
          customerPhone,
          customerEmail,
          prepaymentAmount,
          undefined,
          undefined,
          'website',
          resolvedCustomerId ?? undefined,
          undefined,
          paymentMethodHint,
          { hasBonusSpent: hasWebsiteBonusSpent },
        ) as any
        if (delivery) {
          await OrderService.persistOrderDelivery(order.id, delivery)
          order = OrderService.toApiOrder({ ...(order as Record<string, unknown>), delivery, items: [] })
        }
      }
      setLastWebsiteOrderAt(Date.now())

      const files = (req as any).files as Array<{ buffer?: Buffer; originalname?: string; originalName?: string; mimetype?: string }> | undefined
      let insertedFiles: any[] = []
      if (files && files.length > 0) {
        const db = await getDb()
        for (const f of files) {
          const nameFromClient = f.originalname ?? (f as any).originalName
          const saved = saveBufferToOrderFiles(f.buffer, nameFromClient)
          if (!saved) {
            logger.warn('createOrderFromWebsiteWithFiles: пропущен пустой файл', { originalname: nameFromClient })
            continue
          }
          await db.run(
            'INSERT INTO order_files (orderId, filename, originalName, mime, size) VALUES (?, ?, ?, ?, ?)',
            order.id,
            saved.filename,
            saved.originalName,
            f.mimetype || null,
            saved.size
          )
        }
        const rows = await db.all<any>(
          'SELECT id, orderId, filename, originalName, mime, size, uploadedAt, approved, approvedAt, approvedBy FROM order_files WHERE orderId = ? ORDER BY id ASC',
          order.id
        )
        insertedFiles = rows || []
      }

      const payload: any = { order, files: insertedFiles, message: 'Заказ с сайта создан' }
      if (deductionResult !== undefined) payload.deductionResult = deductionResult
      res.status(201).json(payload)
    } catch (error: any) {
      logger.error('createOrderFromWebsiteWithFiles error', { error: error?.message, stack: error?.stack })
      if (isEditorDraftOrderError(error)) {
        res.status(400).json({
          error: getSafeServerErrorMessage('Ошибка editor draft', error),
          message: 'Invalid editor draft'
        })
        return
      }
      res.status(500).json({
        error: getSafeServerErrorMessage('Ошибка создания заказа', error),
        message: 'Internal server error'
      })
    }
  }

  static async createOrderWithAutoDeduction(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number } | undefined
      const { customerName, customerPhone, customerEmail, prepaymentAmount, items, customer_id } = req.body || {}
      
      if (!items || !Array.isArray(items)) {
        res.status(400).json({ 
          error: 'Необходимо указать массив товаров (items)' 
        })
        return
      }
      
      const result = await OrderService.createOrderWithAutoDeduction({
        customerName,
        customerPhone,
        customerEmail,
        prepaymentAmount,
        userId: authUser?.id,
        customer_id,
        items
      })
      
      res.status(201).json({
        order: result.order,
        deductionResult: result.deductionResult,
        itemIds: result.itemIds ?? [],
        message: 'Заказ создан с автоматическим списанием материалов'
      })
    } catch (error: any) {
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Ошибка создания заказа с автоматическим списанием', error),
      })
    }
  }

  static async spendOrderBonuses(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Некорректный ID заказа' })
        return
      }
      const authUser = (req as any).user as { id: number } | undefined
      const rawAmount = (req.body as { amount?: unknown })?.amount
      const amount = Number(String(rawAmount ?? '').replace(',', '.'))
      const result = await CustomerBonusService.spendForOrder(id, amount, authUser?.id)
      res.json(result)
    } catch (error: unknown) {
      if (error instanceof CustomerBonusError) {
        res.status(error.status).json({ error: error.message })
        return
      }
      logger.error(`Error spending bonuses for order ${req.params.id}`, error)
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка списания бонусов', error) })
    }
  }

  static async refundOrderBonuses(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Некорректный ID заказа' })
        return
      }
      const authUser = (req as any).user as { id: number } | undefined
      const note =
        typeof (req.body as { note?: unknown })?.note === 'string' &&
        (req.body as { note: string }).note.trim()
          ? (req.body as { note: string }).note.trim()
          : 'Возврат бонусов по заказу'
      const result = await CustomerBonusService.refundForOrder(id, note, authUser?.id)
      res.json(result)
    } catch (error: unknown) {
      if (error instanceof CustomerBonusError) {
        res.status(error.status).json({ error: error.message })
        return
      }
      logger.error(`Error refunding bonuses for order ${req.params.id}`, error)
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка возврата бонусов', error) })
    }
  }

  static async updateOrderStatus(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { status, cancel_reason } = req.body as { status: number; cancel_reason?: string }
      const authUser = (req as any).user as { id: number } | undefined
      
      logger.info(`Updating order ${id} status to ${status}`)
      const updated = await OrderService.updateOrderStatus(id, status, authUser?.id, cancel_reason)
      logger.info(`Order ${id} status updated successfully`)
      res.json(updated)
    } catch (error: any) {
      logger.error(`Error updating order ${req.params.id} status`, error)
      const message = error?.message ?? 'Ошибка обновления статуса заказа'
      const statusCode = message === 'Некорректный статус заказа' || message === 'Статус отмены назначается только через отмену заказа'
        ? 400
        : 500
      res.status(statusCode).json({ error: statusCode === 400 ? message : getSafeServerErrorMessage('Ошибка обновления статуса заказа', error) })
    }
  }

  static async updateOrderCustomer(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { customer_id } = req.body
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const customerId = customer_id === null || customer_id === undefined ? null : Number(customer_id)
      if (customerId !== null && isNaN(customerId)) {
        res.status(400).json({ error: 'Неверный ID клиента' })
        return
      }
      const updated = await OrderService.updateOrderCustomer(id, customerId)
      res.json(updated)
    } catch (error: any) {
      res.status(500).json({ error: getSafeServerErrorMessage('Ошибка обновления клиента заказа', error) })
    }
  }

  static async updateOrderDiscount(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { discount_percent } = req.body as { discount_percent: number }
      const authUser = (req as any).user as { id?: number; role?: string } | undefined
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderDiscount(id, discount_percent, authUser)
      res.json(updated)
    } catch (error: any) {
      const msg = error?.message ?? ''
      if (error?.code === 'DISCOUNT_LIMIT_EXCEEDED') {
        res.status(403).json({
          error: msg,
          code: 'DISCOUNT_LIMIT_EXCEEDED',
          limitPercent: error.limitPercent,
        })
        return
      }
      const status = msg.includes('не найден')
        ? 404
        : msg.includes('зафиксирована')
          ? 409
          : msg.includes('бонус') || msg.includes('Скидка:')
            ? 400
            : 500
      res.status(status).json({ error: status === 500 ? getSafeServerErrorMessage('Ошибка обновления скидки заказа', error) : msg })
    }
  }

  static async applyOrderPromoCode(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { code } = req.body as { code?: string }
      const authUser = (req as any).user as { id?: number; role?: string } | undefined
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      if (typeof code !== 'string' || !code.trim()) {
        res.status(400).json({ error: 'Введите промокод' })
        return
      }
      const result = await OrderService.applyOrderPromoCode(id, code, authUser)
      res.json(result)
    } catch (error: any) {
      const msg = error?.message ?? ''
      const status =
        error?.status === 409
          ? 409
          : error?.status === 400
            ? 400
            : msg.includes('не найден') && !msg.includes('Промокод')
              ? 404
              : msg.includes('зафиксирована')
                ? 409
                : msg.includes('бонус') || msg.includes('Промокод')
                  ? 400
                  : 500
      res.status(status).json({
        error: status === 500 ? getSafeServerErrorMessage('Ошибка применения промокода', error) : msg,
      })
    }
  }

  static async updateOrderPaymentChannel(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const { payment_channel } = req.body as { payment_channel: string }
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderPaymentChannel(id, payment_channel)
      res.json(updated)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async updateOrderNotes(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id?: number } | undefined
      const { notes } = req.body as { notes?: string | null }
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderNotes(id, notes ?? null, authUser?.id)
      res.json(updated)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async updateOrderAssignees(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id?: number } | undefined
      const { contact_user_id, responsible_user_id } = req.body as { contact_user_id?: number | null; responsible_user_id?: number | null }
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const updated = await OrderService.updateOrderAssignees(id, contact_user_id, responsible_user_id, authUser?.id)
      res.json(updated)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async transferOrder(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      const authUser = (req as any).user as { id?: number } | undefined
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const body = req.body as {
        mode?: 'colleague' | 'pavilion'
        userId?: number
        transferContact?: boolean
        department_id?: number
        contact_user_id?: number | null
        responsible_user_id?: number | null
        executor_user_id?: number | null
      }
      if (body.mode !== 'colleague' && body.mode !== 'pavilion') {
        res.status(400).json({ error: 'mode должен быть colleague или pavilion' })
        return
      }
      const updated = await OrderService.transferOrder(id, { ...body, mode: body.mode }, authUser?.id)
      res.json(updated)
    } catch (error: any) {
      const msg = String(error?.message || '')
      const status = msg.includes('не найден') || msg.includes('не найдена') ? 404 : 400
      res.status(status).json({ error: msg || 'Ошибка передачи' })
    }
  }

  static async getOrderActivity(req: Request, res: Response) {
    try {
      const id = Number(req.params.id)
      if (isNaN(id)) {
        res.status(400).json({ error: 'Неверный ID заказа' })
        return
      }
      const data = await OrderService.getOrderActivity(id)
      res.json(data)
    } catch (error: any) {
      const status = error.message?.includes('не найден') ? 404 : 400
      res.status(status).json({ error: error.message })
    }
  }

  static async deleteOrder(req: Request, res: Response) {
    const id = Number(req.params.id)
    try {
      const authUser = (req as any).user as { id: number; role?: string } | undefined
      if (!authUser?.id || authUser.role !== 'admin') {
        res.status(403).json({ error: 'Удаление заказа из базы доступно только администратору' })
        return
      }
      const deleteReason = String((req.body as any)?.delete_reason || (req.query as any)?.delete_reason || '').trim()
      if (!deleteReason) {
        res.status(400).json({ error: 'Необходимо указать причину удаления заказа из базы' })
        return
      }

      await OrderService.permanentDeleteOrder(id, authUser.id, deleteReason)
      res.status(204).end()
    } catch (error: any) {
      logger.error('deleteOrder failed', { orderId: id, error: error?.message, stack: error?.stack })
      const status = error.message === 'Заказ не найден' ? 404 : 500
      res.status(status).json({ error: error.message })
    }
  }

  static async duplicateOrder(req: Request, res: Response) {
    try {
      const originalOrderId = Number(req.params.id)
      const newOrder = await OrderService.duplicateOrder(originalOrderId)
      res.status(201).json(newOrder)
    } catch (error: any) {
      const status = error.message === 'Заказ не найден' ? 404 : 500
      res.status(status).json({ message: error.message })
    }
  }

  static async addOrderItem(req: Request, res: Response) {
    try {
      const orderId = Number(req.params.id)
      const itemData = req.body
      
      const item = await OrderService.addOrderItem(orderId, itemData)
      res.status(201).json(item)
    } catch (error: any) {
      logger.error('Error adding order item', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to add item to order', error),
      })
    }
  }

  // Новые методы для расширенного управления заказами

  static async searchOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }

      let aborted = false
      res.on('close', () => {
        if (!res.writableEnded) aborted = true
      })

      if (latestSearchSeqByUser.size > 1000) {
        latestSearchSeqByUser.clear()
      }
      const seq = (latestSearchSeqByUser.get(authUser.id) || 0) + 1
      latestSearchSeqByUser.set(authUser.id, seq)
      const startedAt = Date.now()
      
      const q = req.query as Record<string, string | undefined>
      const departmentId = q.department_id != null ? parseInt(q.department_id, 10) : undefined
      const limit = q.limit != null ? parseInt(q.limit, 10) : undefined
      const offset = q.offset != null ? parseInt(q.offset, 10) : undefined
      const searchParams = {
        ...q,
        all: q.all === '1' || q.all === 'true',
        light: q.light === '1' || q.light === 'true',
        department_id: Number.isFinite(departmentId) ? departmentId : undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined,
      }
      const orders = await OrderService.searchOrders(authUser.id, searchParams, {
        shouldCancel: () =>
          aborted || res.writableEnded || latestSearchSeqByUser.get(authUser.id) !== seq,
      })
      if (aborted || res.writableEnded) return
      const durationMs = Date.now() - startedAt
      if (durationMs > 1000) {
        logger.warn('Slow order search', {
          durationMs,
          queryLength: (q.query || '').trim().length,
          all: searchParams.all,
          limit: searchParams.limit,
          count: orders.length,
        })
      }
      res.json(orders)
    } catch (error: any) {
      logger.error('Error searching orders', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to search orders', error),
      })
    }
  }

  static async getOrderById(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) {
        res.status(401).json({ message: 'Unauthorized' })
        return
      }
      const orderId = Number(req.params.id)
      if (!Number.isInteger(orderId) || orderId <= 0) {
        res.status(400).json({ error: 'Invalid order id' })
        return
      }
      const order = await OrderService.getOrderById(orderId)
      if (!order) {
        res.status(404).json({ error: 'Заказ не найден' })
        return
      }
      res.json(order)
    } catch (error: any) {
      logger.error('Error loading order by id', { id: req.params.id, error: error?.message || error })
      res.status(500).json({
        error: getSafeServerErrorMessage('Failed to load order', error),
      })
    }
  }

  static async getOrdersStats(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { dateFrom, dateTo } = req.query
      const stats = await OrderService.getOrdersStats(authUser.id, dateFrom as string, dateTo as string)
      res.json(stats)
    } catch (error: any) {
      logger.error('Error getting orders stats', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to get orders stats', error),
      })
    }
  }

  static async bulkUpdateStatus(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { orderIds, newStatus } = req.body
      
      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.status(400).json({ error: 'orderIds must be a non-empty array' })
        return
      }
      
      const result = await OrderService.bulkUpdateOrderStatus(orderIds, newStatus, authUser.id)
      res.json(result)
    } catch (error: any) {
      logger.error('Error bulk updating order status', error)
      const message = error?.message ?? 'Failed to bulk update order status'
      const statusCode = message === 'Некорректный статус заказа' || message === 'Статус отмены назначается только через отмену заказа'
        ? 400
        : 500
      res.status(statusCode).json({
        error: statusCode === 400 ? message : getSafeServerErrorMessage('Failed to bulk update order status', error),
      })
    }
  }

  static async bulkDeleteOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { orderIds, delete_reason } = req.body
      
      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.status(400).json({ error: 'orderIds must be a non-empty array' })
        return
      }
      if (authUser.role !== 'admin') {
        res.status(403).json({ error: 'Массовое удаление заказов доступно только администратору' })
        return
      }

      const reasonText = String(delete_reason || '').trim()
      if (!reasonText) {
        res.status(400).json({ error: 'Необходимо указать причину удаления заказов из базы' })
        return
      }

      const result = await OrderService.bulkDeleteOrders(orderIds, authUser.id, reasonText)
      res.json(result)
    } catch (error: any) {
      logger.error('Error bulk deleting orders', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to bulk delete orders', error),
      })
    }
  }

  static async exportOrders(req: Request, res: Response) {
    try {
      const authUser = (req as any).user as { id: number; role: string } | undefined
      if (!authUser?.id) { 
        res.status(401).json({ message: 'Unauthorized' })
        return 
      }
      
      const { format = 'csv', ...searchParams } = req.query
      const data = await OrderService.exportOrders(authUser.id, format as 'csv' | 'json', searchParams)
      
      const filename = `orders_export_${new Date().toISOString().split('T')[0]}.${format}`
      const mimeType = format === 'csv' ? 'text/csv' : 'application/json'
      
      res.setHeader('Content-Type', mimeType)
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.send(data)
    } catch (error: any) {
      logger.error('Error exporting orders', error)
      res.status(500).json({ 
        error: getSafeServerErrorMessage('Failed to export orders', error),
      })
    }
  }
}
