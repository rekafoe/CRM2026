import { Router } from 'express'
import { uploadLegalPaymentFiles } from '../../../config/upload'
import { CustomerController } from '../controllers/customerController'

const router = Router()

/**
 * @route   GET /api/customers
 * @desc    Получить всех клиентов
 * @query   type - фильтр по типу (individual/legal)
 * @query   search - поиск по имени, компании, телефону, email
 * @access  Private
 */
router.get('/', CustomerController.getAll)

/**
 * Документы юридического лица (даты выдачи / возврата) — до /:id, иначе сегмент перехватится как id
 */
router.get('/:id/projects', CustomerController.listProjects)
router.get('/:id/orders', CustomerController.listOrders)
router.get('/:id/bonuses', CustomerController.getBonuses)
router.post('/:id/bonuses/adjust', CustomerController.adjustBonuses)
router.get('/:id/legal-discount-summary', CustomerController.getLegalDiscountSummary)
router.get('/:id/legal-ledger', CustomerController.legalLedger)
router.post('/:customerId/legal-payments', uploadLegalPaymentFiles.array('files', 8), CustomerController.createLegalPayment)
router.get('/:customerId/legal-payments/:paymentId/files/:fileId', CustomerController.downloadLegalPaymentFile)
router.delete('/:customerId/legal-payments/:paymentId', CustomerController.deleteLegalPayment)
router.get('/:id/reconciliation', CustomerController.reconciliation)

router.get('/:customerId/legal-documents', CustomerController.listLegalDocuments)
router.get('/:customerId/legal-documents/:documentId/file', CustomerController.downloadLegalDocumentFile)
router.post('/:customerId/legal-documents', CustomerController.createLegalDocument)
router.put('/:customerId/legal-documents/:documentId', CustomerController.updateLegalDocument)
router.delete('/:customerId/legal-documents/:documentId', CustomerController.deleteLegalDocument)

/**
 * @route   GET /api/customers/:id
 * @desc    Получить клиента по ID
 * @access  Private
 */
router.get('/:id', CustomerController.getById)

/**
 * @route   POST /api/customers
 * @desc    Создать нового клиента
 * @body    { type, first_name?, last_name?, company_name?, phone?, email?, ... }
 * @access  Private
 */
router.post('/', CustomerController.create)

/**
 * @route   PUT /api/customers/:id
 * @desc    Обновить клиента
 * @access  Private
 */
router.put('/:id', CustomerController.update)

/**
 * @route   DELETE /api/customers/:id
 * @desc    Удалить клиента
 * @access  Private
 */
router.delete('/:id', CustomerController.delete)

export default router
