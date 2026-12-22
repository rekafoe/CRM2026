import { Router } from 'express';
import { asyncHandler, authenticate } from '../../middleware';
import { LegalDiscountController } from './legalDiscountController';

const router = Router();
router.use(authenticate);

router.get('/settings', asyncHandler(LegalDiscountController.getSettings));
router.put('/settings', asyncHandler(LegalDiscountController.updateSettings));

router.get('/groups', asyncHandler(LegalDiscountController.listGroups));
router.post('/groups', asyncHandler(LegalDiscountController.createGroup));
router.put('/groups/:id', asyncHandler(LegalDiscountController.updateGroup));
router.delete('/groups/:id', asyncHandler(LegalDiscountController.deleteGroup));

router.get('/scales', asyncHandler(LegalDiscountController.listScales));
router.post('/scales', asyncHandler(LegalDiscountController.createScale));
router.put('/scales/:id', asyncHandler(LegalDiscountController.updateScale));
router.delete('/scales/:id', asyncHandler(LegalDiscountController.deleteScale));

router.get('/profiles', asyncHandler(LegalDiscountController.listProfiles));
router.post('/profiles', asyncHandler(LegalDiscountController.createProfile));
router.put('/profiles/:id', asyncHandler(LegalDiscountController.updateProfile));
router.delete('/profiles/:id', asyncHandler(LegalDiscountController.deleteProfile));

router.get('/profiles/:profileId/rules', asyncHandler(LegalDiscountController.listContractRules));
router.post('/profiles/:profileId/rules', asyncHandler(LegalDiscountController.createContractRule));
router.put('/rules/:id', asyncHandler(LegalDiscountController.updateContractRule));
router.delete('/rules/:id', asyncHandler(LegalDiscountController.deleteContractRule));

router.get('/promo-rules', asyncHandler(LegalDiscountController.listPromoRules));
router.post('/promo-rules', asyncHandler(LegalDiscountController.createPromoRule));
router.put('/promo-rules/:id', asyncHandler(LegalDiscountController.updatePromoRule));
router.delete('/promo-rules/:id', asyncHandler(LegalDiscountController.deletePromoRule));

router.get('/audit', asyncHandler(LegalDiscountController.listAuditLog));

router.get('/role-limits', asyncHandler(LegalDiscountController.listRoleLimits));
router.get('/role-limits/me', asyncHandler(LegalDiscountController.getMyRoleLimit));
router.put('/role-limits', asyncHandler(LegalDiscountController.upsertRoleLimit));
router.delete('/role-limits/:id', asyncHandler(LegalDiscountController.deleteRoleLimit));

router.get('/approvals', asyncHandler(LegalDiscountController.listApprovals));
router.post('/orders/:orderId/approval-requests', asyncHandler(LegalDiscountController.createApprovalRequest));
router.post('/approvals/:id/decide', asyncHandler(LegalDiscountController.decideApproval));
router.post('/approvals/:id/cancel', asyncHandler(LegalDiscountController.cancelApproval));

router.get('/orders/:orderId/preview', asyncHandler(LegalDiscountController.previewOrderDiscount));

export default router;
