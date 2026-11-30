import { Router } from 'express';
import { asyncHandler } from '../middleware';
import { authRateLimit } from '../middleware/rateLimiter';
import { uploadEditorDraftFileMemory, uploadOrderFilesMemory } from '../config/upload';
import { MiniappAuthController } from '../controllers/miniappAuthController';
import { MiniappCheckoutController } from '../controllers/miniappCheckoutController';
import { MiniappOrderController } from '../controllers/miniappOrderController';
import { MiniappEditorController } from '../controllers/miniappEditorController';

const router = Router();

router.post('/auth', authRateLimit, asyncHandler(MiniappAuthController.auth));
router.get('/me', asyncHandler(MiniappAuthController.me));
router.post('/editor/drafts', asyncHandler(MiniappEditorController.create));
router.get('/editor/drafts/:token', asyncHandler(MiniappEditorController.getOne));
router.patch('/editor/drafts/:token', asyncHandler(MiniappEditorController.update));
router.get('/editor/drafts/:token/files', asyncHandler(MiniappEditorController.listFiles));
router.post(
  '/editor/drafts/:token/files',
  uploadEditorDraftFileMemory.single('file'),
  asyncHandler(MiniappEditorController.uploadFile)
);
router.post('/orders/draft', asyncHandler(MiniappCheckoutController.createDraft));
router.get('/orders', asyncHandler(MiniappOrderController.list));
router.post('/orders/:orderId/finalize', asyncHandler(MiniappCheckoutController.finalize));
router.post('/orders/:orderId/payment-link', asyncHandler(MiniappOrderController.paymentLink));
router.get(
  '/orders/:orderId/files/:fileId',
  asyncHandler(MiniappOrderController.downloadFile)
);
router.get('/orders/:orderId', asyncHandler(MiniappOrderController.getOne));
router.post(
  '/orders/:orderId/files',
  uploadOrderFilesMemory.single('file'),
  asyncHandler(MiniappOrderController.uploadFile)
);

export default router;
