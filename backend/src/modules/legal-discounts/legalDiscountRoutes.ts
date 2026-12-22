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

router.get('/orders/:orderId/preview', asyncHandler(LegalDiscountController.previewOrderDiscount));

export default router;
