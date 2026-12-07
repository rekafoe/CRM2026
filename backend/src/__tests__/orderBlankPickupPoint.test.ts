import { PDFReportService } from '../services/pdfReportService'

describe('order blank pickup point', () => {
  it('prints the pickup point on the main blank and tear-off coupon', () => {
    const html = (PDFReportService as any).generateOrderBlankHTML({
      orderNumber: '15855',
      createdDate: '07.12.2026',
      readyDate: '08.12.2026',
      customerName: '',
      customerPhone: '',
      pickupPoint: 'Самовывоз · ТРЦ «Титан»',
      cost: 10,
      prepaymentAmount: 0,
      debt: 10,
      items: [],
      totalAmount: 10,
      companyPhone: '+375 33 336 56 78',
    })

    expect(html.match(/Точка выдачи:/g)).toHaveLength(2)
    expect(html.match(/Самовывоз · ТРЦ «Титан»/g)).toHaveLength(2)
  })
})
