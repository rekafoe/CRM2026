console.log('Loading routes...')

import { Router } from 'express'
import authRoutes from './auth'
import usersRoutes from './users'
import ordersRoutes from './orders'
import orderStatusesRoutes from './orderStatuses'
import materialsRoutes from './materials'
import pricingRoutes from './pricing'
import paperTypesRoutes from './paperTypes'
import printingTechnologiesRoutes from './printingTechnologies'
import productsRoutes from './products'
import operationsRoutes from './operations'
import printersRoutes from './printers'
import reportsRoutes from './reports'
import dailyReportsRoutes from './dailyReports'
import earningsRoutes from './earnings'
import shiftsRoutes from './shifts'
import materialCategoriesRoutes from './materialCategories'
import materialTypesRoutes from './materialTypes'
import suppliersRoutes from './suppliers'
import notificationsRoutes from './notifications'
import warehouseReportsRoutes from './warehouseReports'
import materialsAnalyticsRoutes from './materialsAnalytics'
import quickTemplatesRoutes from './quickTemplates'
import { customerRoutes } from '../modules/customers'
import orderManagementRoutes from './orderManagement'
import documentTemplatesRoutes from './documentTemplates'
import departmentsRoutes from './departments'
import organizationsRoutes from './organizations'
import designTemplatesRoutes from './designTemplates'
import designFontsRoutes from './designFonts'
import designAssetsRoutes from './designAssets'
import collageTemplatesRoutes from './collageTemplates'
import subtypeDesignsRoutes from './subtypeDesigns'
import imageUrlFetchRoutes from './imageUrlFetch'
import mailRoutes from './mail'
import smsRoutes from './sms'
import miniappRoutes from './miniapp'
import campaignsRoutes from './campaigns'
import expensesRoutes from './expenses'
import publicEditorRoutes from './publicEditor'
import webhooksRoutes from './webhooks'
import { knowledgeBaseRoutes } from '../modules/knowledge-base'
import postalCarriersRoutes from './postalCarriers'
import supportCustomerRoutes from './supportCustomer'
import supportChatsRoutes from './supportChats'
import { taskRoutes } from '../modules/tasks'
import { aiChatRoutes } from '../modules/ai-chat'
import { instagramRoutes } from '../modules/instagram'
import { legalDiscountRoutes } from '../modules/legal-discounts'

const router = Router()

// API routes
router.use('/webhooks', webhooksRoutes)
router.use('/auth', authRoutes)
router.use('/users', usersRoutes)
router.use('/orders', ordersRoutes)
router.use('/postal-carriers', postalCarriersRoutes)
router.use('/order-statuses', orderStatusesRoutes)
router.use('/materials', materialsRoutes)
router.use('/pricing', pricingRoutes)
router.use('/paper-types', paperTypesRoutes)
router.use('/printing-technologies', printingTechnologiesRoutes)
router.use('/products', productsRoutes)
router.use('/operations', operationsRoutes)
router.use('/printers', printersRoutes)
router.use('/reports', reportsRoutes)
router.use('/daily-reports', dailyReportsRoutes)
router.use('/earnings', earningsRoutes)
router.use('/shifts', shiftsRoutes)
router.use('/material-categories', materialCategoriesRoutes)
router.use('/material-types', materialTypesRoutes)
router.use('/suppliers', suppliersRoutes)
router.use('/notifications', notificationsRoutes)
router.use('/warehouse-reports', warehouseReportsRoutes)
router.use('/materials-analytics', materialsAnalyticsRoutes)
router.use('/quick-templates', quickTemplatesRoutes)
router.use('/customers', customerRoutes)
router.use('/order-management', orderManagementRoutes)
router.use('/document-templates', documentTemplatesRoutes)
router.use('/departments', departmentsRoutes)
router.use('/organizations', organizationsRoutes)
router.use('/design-templates', designTemplatesRoutes)
router.use('/design-fonts', designFontsRoutes)
router.use('/design-assets', designAssetsRoutes)
router.use('/collage-templates', collageTemplatesRoutes)
router.use('/images', imageUrlFetchRoutes)
router.use('/mail', mailRoutes)
router.use('/sms', smsRoutes)
router.use('/miniapp', miniappRoutes)
router.use('/campaigns', campaignsRoutes)
router.use('/expenses', expensesRoutes)
router.use('/public-editor', publicEditorRoutes)
router.use('/knowledge', knowledgeBaseRoutes)
router.use('/support', supportCustomerRoutes)
router.use('/chats', supportChatsRoutes)
router.use('/tasks', taskRoutes)
router.use('/ai-chat', aiChatRoutes)
router.use('/instagram', instagramRoutes)
router.use('/legal-discounts', legalDiscountRoutes)
router.use('/products/:productId/subtype-designs', subtypeDesignsRoutes)

console.log('Routes setup complete')

export default router