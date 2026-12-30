import { Request, Response } from 'express'
import { CustomerService, normalizeCustomerDiscountPercent } from '../services/customerService'
import { CustomerBonusError, CustomerBonusService } from '../services/customerBonusService'
import { CustomerLegalDocumentService } from '../services/customerLegalDocumentService'
import { LegalDiscountOrderService } from '../../legal-discounts/legalDiscountOrderService'
import { readIssuedFileForCustomer } from '../../../services/issuedDocumentService'
import { issueCustomerReconciliation } from '../../../services/reconciliationActService'
import { listCustomerProjects } from '../../../services/customerProjectService'
import { getLegalLedger } from '../../../services/legalLedgerService'
import {
  createLegalPayment,
  deleteLegalPayment,
  readLegalPaymentFile,
} from '../../../services/customerLegalPaymentService'
import { OrderService } from '../../orders/services/orderService'
import { asyncHandler } from '../../../middleware'
import { AuthenticatedRequest } from '../../../middleware/auth'

function sendLegalLedgerError(res: Response, error: unknown): void {
  const message = error instanceof Error ? error.message : 'Ошибка'
  if (message === 'Клиент не найден' || message === 'Поступление не найдено' || message === 'Файл не найден') {
    res.status(404).json({ error: message })
    return
  }
  if (
    message.includes('юридическ') ||
    message.includes('Сумма') ||
    message.includes('сумму') ||
    message.includes('дат') ||
    message.includes('документ') ||
    message.includes('Баланс')
  ) {
    res.status(400).json({ error: message })
    return
  }
  res.status(500).json({ error: message })
}

function legalGroupIdFromBody(body: Record<string, unknown>): number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'legal_group_id')) return undefined
  const raw = body.legal_group_id
  if (raw == null || raw === '') return null
  if (typeof raw === 'boolean') throw new Error('Некорректная группа компаний')
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(value) || value <= 0) throw new Error('Некорректная группа компаний')
  return value
}

function managerUserIdFromBody(body: Record<string, unknown>): number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'manager_user_id')) return undefined
  const raw = body.manager_user_id
  if (raw == null || raw === '') return null
  if (typeof raw === 'boolean') throw new Error('Некорректный менеджер')
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(value) || value <= 0) throw new Error('Некорректный менеджер')
  return value
}

function discountPercentFromBody(body: Record<string, unknown>): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'discount_percent')) return undefined
  if (body.discount_percent === undefined) return undefined
  return normalizeCustomerDiscountPercent(body.discount_percent)
}

function signerFromBody(body: Record<string, unknown>) {
  const text = (key: string) =>
    Object.prototype.hasOwnProperty.call(body, key) && typeof body[key] === 'string'
      ? (body[key] as string)
      : undefined
  return {
    signer_position: text('signer_position'),
    signer_position_genitive: text('signer_position_genitive'),
    signer_name: text('signer_name'),
    signer_name_genitive: text('signer_name_genitive'),
    authority_basis: text('authority_basis'),
  }
}

export class CustomerController {
  /**
   * GET /api/customers/:customerId/legal-documents
   */
  static listLegalDocuments = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    if (isNaN(customerId)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    try {
      const list = await CustomerLegalDocumentService.listByCustomer(customerId)
      res.json(list)
    } catch (e: any) {
      const msg = e?.message || 'Ошибка'
      if (msg.includes('не найден')) {
        res.status(404).json({ error: msg })
        return
      }
      if (msg.includes('только для юридических')) {
        res.status(400).json({ error: msg })
        return
      }
      res.status(500).json({ error: msg })
    }
  })

  /**
   * GET /api/customers/:customerId/legal-documents/:documentId/file
   * Отдаёт сохранённый файл выданного документа, без повторной сборки.
   */
  static downloadLegalDocumentFile = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    const documentId = parseInt(req.params.documentId, 10)
    if (isNaN(customerId) || isNaN(documentId)) {
      res.status(400).json({ error: 'Неверный ID' })
      return
    }
    try {
      const file = await readIssuedFileForCustomer(customerId, documentId)
      res.setHeader('Content-Type', file.mimeType)
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
      res.send(file.buffer)
    } catch (e: any) {
      const msg = e?.message || 'Файл не найден'
      res.status(404).json({ error: msg })
    }
  })

  /**
   * POST /api/customers/:customerId/legal-documents
   */
  static createLegalDocument = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    if (isNaN(customerId)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const { title, document_kind, issued_at, returned_at, notes, order_id } = req.body || {}
    try {
      const row = await CustomerLegalDocumentService.create(customerId, {
        title,
        document_kind,
        issued_at,
        returned_at,
        notes,
        order_id: order_id != null && order_id !== '' ? Number(order_id) : null,
      })
      res.status(201).json(row)
    } catch (e: any) {
      const msg = e?.message || 'Ошибка'
      if (msg.includes('не найден')) {
        res.status(404).json({ error: msg })
        return
      }
      if (msg.includes('только для юридических') || msg.includes('Укажите')) {
        res.status(400).json({ error: msg })
        return
      }
      res.status(500).json({ error: msg })
    }
  })

  /**
   * PUT /api/customers/:customerId/legal-documents/:documentId
   */
  static updateLegalDocument = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    const documentId = parseInt(req.params.documentId, 10)
    if (isNaN(customerId) || isNaN(documentId)) {
      res.status(400).json({ error: 'Неверный ID' })
      return
    }
    const { title, document_kind, issued_at, returned_at, notes, order_id } = req.body || {}
    try {
      const row = await CustomerLegalDocumentService.update(customerId, documentId, {
        title,
        document_kind,
        issued_at,
        returned_at,
        notes,
        order_id:
          order_id === undefined
            ? undefined
            : order_id == null || order_id === ''
              ? null
              : Number(order_id),
      })
      res.json(row)
    } catch (e: any) {
      const msg = e?.message || 'Ошибка'
      if (msg.includes('не найдена') || msg.includes('не найден')) {
        res.status(404).json({ error: msg })
        return
      }
      if (msg.includes('только для юридических') || msg.includes('Укажите')) {
        res.status(400).json({ error: msg })
        return
      }
      res.status(500).json({ error: msg })
    }
  })

  /**
   * DELETE /api/customers/:customerId/legal-documents/:documentId
   */
  static deleteLegalDocument = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    const documentId = parseInt(req.params.documentId, 10)
    if (isNaN(customerId) || isNaN(documentId)) {
      res.status(400).json({ error: 'Неверный ID' })
      return
    }
    try {
      await CustomerLegalDocumentService.delete(customerId, documentId)
      res.status(204).send()
    } catch (e: any) {
      const msg = e?.message || 'Ошибка'
      if (msg.includes('не найдена') || msg.includes('не найден')) {
        res.status(404).json({ error: msg })
        return
      }
      if (msg.includes('только для юридических')) {
        res.status(400).json({ error: msg })
        return
      }
      res.status(500).json({ error: msg })
    }
  })

  /**
   * GET /api/customers - Получить всех клиентов
   */
  static getAll = asyncHandler(async (req: Request, res: Response) => {
    const typeQuery = req.query.type
    const type = typeQuery === 'individual' || typeQuery === 'legal' ? typeQuery : undefined
    const search = typeof req.query.search === 'string' ? req.query.search : undefined
    const statsOff = req.query.stats === '0' || req.query.stats === 'false'
    const paged = req.query.paged === '1' || req.query.paged === 'true'

    let limit: number | undefined
    if (req.query.limit != null && String(req.query.limit) !== '') {
      const parsed = parseInt(String(req.query.limit), 10)
      if (Number.isFinite(parsed) && parsed > 0) limit = Math.min(parsed, 500)
    }
    let offset = 0
    if (req.query.offset != null && String(req.query.offset) !== '') {
      const parsed = parseInt(String(req.query.offset), 10)
      if (Number.isFinite(parsed) && parsed > 0) offset = parsed
    }

    const result = await CustomerService.getAllCustomers({
      type,
      search,
      includeStats: !statsOff,
      limit,
      offset,
    })

    if (paged) {
      res.json(result)
      return
    }
    res.json(result.customers)
  })

  /**
   * GET /api/customers/:id - Получить клиента по ID
   */
  static getById = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }

    const customer = await CustomerService.getCustomerById(id)
    if (!customer) {
      res.status(404).json({ error: 'Клиент не найден' })
      return
    }

    res.json(customer)
  })

  /**
   * POST /api/customers - Создать нового клиента
   */
  static create = asyncHandler(async (req: Request, res: Response) => {
    const {
      type,
      first_name,
      last_name,
      middle_name,
      company_name,
      legal_name,
      tax_id,
      bank_details,
      authorized_person,
      phone,
      email,
      address,
      notes,
      source,
      marketing_opt_in
    } = req.body
    const signer = signerFromBody(req.body as Record<string, unknown>)

    if (!type || !['individual', 'legal'].includes(type)) {
      res.status(400).json({ error: 'Необходимо указать тип клиента (individual или legal)' })
      return
    }

    let discount_percent: number | undefined
    let manager_user_id: number | null | undefined
    let legal_group_id: number | null | undefined
    try {
      manager_user_id = managerUserIdFromBody(req.body as Record<string, unknown>)
      legal_group_id = legalGroupIdFromBody(req.body as Record<string, unknown>)
      discount_percent = discountPercentFromBody(req.body as Record<string, unknown>)
    } catch (error: any) {
      res.status(400).json({ error: error.message || 'Некорректные данные клиента' })
      return
    }

    const isAdmin = (req as AuthenticatedRequest).user?.role === 'admin'
    if (discount_percent !== undefined && discount_percent > 0 && !isAdmin) {
      res.status(403).json({ error: 'Устанавливать персональную скидку клиента может только администратор' })
      return
    }

    try {
      const customer = await CustomerService.createCustomer({
        type,
        first_name,
        last_name,
        middle_name,
        company_name,
        legal_name,
        tax_id,
        bank_details,
        authorized_person,
        ...signer,
        manager_user_id,
        legal_group_id,
        ...(discount_percent !== undefined ? { discount_percent } : {}),
        phone,
        email,
        address,
        notes,
        source: source != null && source !== '' ? String(source) : 'crm',
        ...(marketing_opt_in === 0 || marketing_opt_in === 1 ? { marketing_opt_in } : {}),
      })

      res.status(201).json(customer)
    } catch (error: any) {
      res.status(400).json({ error: error.message || 'Ошибка создания клиента' })
    }
  })

  /**
   * PUT /api/customers/:id - Обновить клиента
   */
  static update = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }

    const {
      type,
      first_name,
      last_name,
      middle_name,
      company_name,
      legal_name,
      tax_id,
      bank_details,
      authorized_person,
      phone,
      email,
      address,
      notes,
      marketing_opt_in
    } = req.body
    const signer = signerFromBody(req.body as Record<string, unknown>)
    let manager_user_id: number | null | undefined
    let legal_group_id: number | null | undefined
    let discount_percent: number | undefined
    try {
      manager_user_id = managerUserIdFromBody(req.body as Record<string, unknown>)
      legal_group_id = legalGroupIdFromBody(req.body as Record<string, unknown>)
      discount_percent = discountPercentFromBody(req.body as Record<string, unknown>)
    } catch (error: any) {
      res.status(400).json({ error: error.message || 'Некорректные данные клиента' })
      return
    }

    const payload: Parameters<typeof CustomerService.updateCustomer>[1] = {
        type,
        first_name,
        last_name,
        middle_name,
        company_name,
        legal_name,
        tax_id,
        bank_details,
        authorized_person,
        ...signer,
        manager_user_id,
        legal_group_id,
        phone,
        email,
        address,
        notes
    }
    if (marketing_opt_in === 0 || marketing_opt_in === 1) {
      payload.marketing_opt_in = marketing_opt_in
    }

    const isAdmin = (req as AuthenticatedRequest).user?.role === 'admin'
    if (discount_percent !== undefined) {
      if (!isAdmin) {
        const existing = await CustomerService.getCustomerById(id)
        if (!existing) {
          res.status(404).json({ error: 'Клиент не найден' })
          return
        }
        if (discount_percent !== (existing.discount_percent ?? 0)) {
          res.status(403).json({ error: 'Изменять персональную скидку клиента может только администратор' })
          return
        }
      } else {
        payload.discount_percent = discount_percent
      }
    }

    try {
      const customer = await CustomerService.updateCustomer(id, payload)

      res.json(customer)
    } catch (error: any) {
      if (error.message === 'Клиент не найден') {
        res.status(404).json({ error: error.message })
        return
      }
      res.status(400).json({ error: error.message || 'Ошибка обновления клиента' })
    }
  })

  /**
   * GET /api/customers/:id/legal-ledger?orderId=
   * Баланс юрлица: дебет оформленных заказов минус полученные деньги.
   */
  static legalLedger = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const rawOrder = req.query.orderId
    const orderId = rawOrder == null || String(rawOrder).trim() === ''
      ? null
      : parseInt(String(rawOrder), 10)
    if (orderId != null && (Number.isNaN(orderId) || orderId <= 0)) {
      res.status(400).json({ error: 'Неверный ID заказа' })
      return
    }
    try {
      res.json(await getLegalLedger(id, orderId))
    } catch (error) {
      sendLegalLedgerError(res, error)
    }
  })

  /**
   * POST /api/customers/:customerId/legal-payments
   * Кредит: сумма и подтверждающие файлы.
   */
  static createLegalPayment = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    if (isNaN(customerId)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const files = (Array.isArray(req.files) ? req.files : []) as Array<{
      buffer?: Buffer
      originalname?: string
      mimetype?: string
    }>
    try {
      await createLegalPayment({
        customerId,
        amount: req.body?.amount,
        paidAt: req.body?.paid_at,
        notes: req.body?.notes,
        createdBy: (req as AuthenticatedRequest).user?.id ?? null,
        files,
      })
      res.status(201).json(await getLegalLedger(customerId))
    } catch (error) {
      sendLegalLedgerError(res, error)
    }
  })

  static deleteLegalPayment = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    const paymentId = parseInt(req.params.paymentId, 10)
    if (isNaN(customerId) || isNaN(paymentId)) {
      res.status(400).json({ error: 'Неверный ID' })
      return
    }
    try {
      await deleteLegalPayment(customerId, paymentId)
      res.json(await getLegalLedger(customerId))
    } catch (error) {
      sendLegalLedgerError(res, error)
    }
  })

  static downloadLegalPaymentFile = asyncHandler(async (req: Request, res: Response) => {
    const customerId = parseInt(req.params.customerId, 10)
    const paymentId = parseInt(req.params.paymentId, 10)
    const fileId = parseInt(req.params.fileId, 10)
    if (isNaN(customerId) || isNaN(paymentId) || isNaN(fileId)) {
      res.status(400).json({ error: 'Неверный ID' })
      return
    }
    try {
      const file = await readLegalPaymentFile(customerId, paymentId, fileId)
      res.setHeader('Content-Type', file.mimeType)
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
      res.send(file.buffer)
    } catch (error) {
      sendLegalLedgerError(res, error)
    }
  })

  /**
   * GET /api/customers/:id/reconciliation?from=&to=
   * Акт сверки: заказы и уже полученные оплаты за период.
   */
  static reconciliation = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const day = (value: unknown): string | null => {
      if (value == null || String(value).trim() === '') return null
      const text = String(value).trim().slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        throw new Error('Дата периода в формате ГГГГ-ММ-ДД')
      }
      return text
    }
    try {
      const from = day(req.query.from)
      const to = day(req.query.to)
      if (from && to && from > to) {
        res.status(400).json({ error: 'Дата начала периода позже даты конца' })
        return
      }
      const issued = await issueCustomerReconciliation(id, { from, to })
      const buffer = issued.buffer
      const filename = issued.filename
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
      res.send(buffer)
    } catch (error: any) {
      const message = error?.message || 'Не удалось собрать акт сверки'
      if (message === 'Клиент не найден') {
        res.status(404).json({ error: message })
        return
      }
      if (message.includes('Дата периода') ) {
        res.status(400).json({ error: message })
        return
      }
      res.status(500).json({ error: message })
    }
  })

  /**
   * GET /api/customers/:id/projects — макеты клиента (архив ~1 год)
   */
  static listProjects = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const projects = await listCustomerProjects(id)
    res.json(projects)
  })

  /**
   * GET /api/customers/:id/orders — все заказы клиента без лимита пула
   */
  static listOrders = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const customer = await CustomerService.getCustomerById(id)
    if (!customer) {
      res.status(404).json({ error: 'Клиент не найден' })
      return
    }
    const orders = await OrderService.getOrdersByCustomerId(id)
    res.json(orders)
  })

  /**
   * GET /api/customers/:id/legal-discount-summary — сводка условий скидок и оборота юрлица
   */
  static getLegalDiscountSummary = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    try {
      const summary = await LegalDiscountOrderService.getCustomerLegalDiscountSummary(id)
      res.json(summary)
    } catch (error: any) {
      const status = Number(error?.status) || 500
      res.status(status).json({ error: error?.message || 'Ошибка загрузки сводки скидок юрлица' })
    }
  })

  /**
   * GET /api/customers/:id/bonuses — бонусный счёт клиента (физлицо)
   */
  static getBonuses = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    try {
      const account = await CustomerBonusService.getAccount(id)
      res.json(account)
    } catch (error: unknown) {
      if (error instanceof CustomerBonusError) {
        res.status(error.status).json({ error: error.message })
        return
      }
      res.status(500).json({ error: error instanceof Error ? error.message : 'Ошибка загрузки бонусов' })
    }
  })

  /**
   * POST /api/customers/:id/bonuses/adjust — ручная корректировка бонусов (только admin)
   */
  static adjustBonuses = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user || req.user.role !== 'admin') {
      res.status(403).json({ error: 'Корректировка бонусов доступна только администраторам' })
      return
    }
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }
    const body = (req.body || {}) as { amount?: unknown; note?: unknown }
    const amount = Number(String(body.amount ?? '').replace(',', '.'))
    const note = typeof body.note === 'string' ? body.note : ''
    try {
      const account = await CustomerBonusService.adjustBalance(id, amount, note, req.user.id)
      res.json(account)
    } catch (error: unknown) {
      if (error instanceof CustomerBonusError) {
        res.status(error.status).json({ error: error.message })
        return
      }
      res.status(500).json({ error: error instanceof Error ? error.message : 'Ошибка корректировки бонусов' })
    }
  })

  /**
   * DELETE /api/customers/:id - Удалить клиента
   */
  static delete = asyncHandler(async (req: Request, res: Response) => {
    const id = parseInt(req.params.id, 10)
    if (isNaN(id)) {
      res.status(400).json({ error: 'Неверный ID клиента' })
      return
    }

    try {
      await CustomerService.deleteCustomer(id)
      res.status(204).send()
    } catch (error: any) {
      if (error.message.includes('не найден')) {
        res.status(404).json({ error: error.message })
        return
      }
      res.status(400).json({ error: error.message || 'Ошибка удаления клиента' })
    }
  })
}
