import vm from 'node:vm'
import { MINIAPP_CLIENT_PART_CALC } from '../utils/miniapp/miniappClientScriptPartCalc'
import { renderMiniappIndexHtml } from '../utils/miniappIndexHtml'

function calculatorContext(calculate: (priceType: string) => unknown) {
  const requests: string[] = []
  const context = vm.createContext({
    console,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Date,
    JSON,
    Math,
    isFinite,
    isNaN,
    parseInt,
    setTimeout,
    clearTimeout,
    out: {
      calcPid: 63,
      calcName: 'Футболки, майки',
      cart: [],
      calcForm: {
        typeId: 1,
        sizeId: 11,
        matId: 19,
        matPaperKey: null,
        qty: 1,
        printKey: 'laser_prof||color||single',
        priceType: 'online',
        cutting: false,
      },
      calcSchema: {
        data: {
          price_type_info: {
            standard: { name: 'Стандартная' },
            online: { name: 'Онлайн' },
          },
          constraints: { allowed_price_types: ['standard', 'online'] },
          template: {
            simplified: {
              types: [{ id: 1, name: 'Основной' }],
              sizes: [{
                id: 11,
                label: 'A4',
                min_qty: 1,
                allowed_material_ids: [19],
                print_prices: [{ technology_code: 'laser_prof', color_mode: 'color', sides_mode: 'single' }],
              }],
              materials: [],
            },
          },
        },
      },
    },
    render: jest.fn(),
    miniappNavigate: jest.fn(),
    miniappDesignCode: jest.fn(() => '000030'),
    clearDraftCheckoutState: jest.fn(),
    miniappRequestJson: jest.fn(async (_path: string, options: { body: string }) => {
      const body = JSON.parse(options.body)
      requests.push(body.priceType)
      const data = calculate(body.priceType)
      return { ok: true, status: 200, j: data }
    }),
  })
  vm.runInContext(MINIAPP_CLIENT_PART_CALC, context)
  return { context, requests }
}

describe('Mini App calculator price types', () => {
  it('uses website labels and totals from finalPrice in the real API envelope', async () => {
    const { context, requests } = calculatorContext((priceType) => ({
      success: true,
      data: {
        finalPrice: priceType === 'online' ? 47.31 : 57,
        totalCost: 999,
        pricePerUnit: priceType === 'online' ? 47.31 : 57,
      },
    }))

    await context.runCalc()

    expect(requests.sort()).toEqual(['online', 'standard'])
    expect(context.out.calcQuotesByType.online.finalPrice).toBe(47.31)
    expect(context.out.calcResult.finalPrice).toBe(47.31)
    expect(context.calcPriceTypeQuoteTotal({ finalPrice: 47.31, totalCost: 999 })).toBe(47.31)
    expect(context.out.calcErr).toBeNull()
    expect(Array.from(context.calcAllowedPriceTypes(), (item: any) => item.label)).toEqual(['Срочно', 'Промо'])
    expect(context.calcDefaultPriceType(context.calcAllowedPriceTypes())).toBe('online')
  })

  it('keeps the selected price type API error visible', async () => {
    const { context } = calculatorContext((priceType) => priceType === 'online'
      ? { success: false, message: 'Для этих параметров тариф недоступен' }
      : { success: true, data: { finalPrice: 57, pricePerUnit: 57 } })

    await context.runCalc()

    expect(context.out.calcResult).toBeNull()
    expect(context.out.calcQuotesByType.online).toBeNull()
    expect(context.out.calcQuotesByType.standard.finalPrice).toBe(57)
    expect(context.out.calcErr).toBe('Для этих параметров тариф недоступен')
  })

  it('adds the freshly calculated line to the cart using finalPrice', async () => {
    const { context } = calculatorContext((priceType) => ({
      success: true,
      data: {
        finalPrice: priceType === 'online' ? 47.31 : 57,
        totalCost: 999,
        pricePerUnit: priceType === 'online' ? 47.31 : 57,
      },
    }))
    await context.runCalc()

    context.calcAddToCart()

    expect(context.out.cart).toHaveLength(1)
    expect(context.out.cart[0].price).toBe(47.31)
    expect(context.out.cart[0].qty).toBe(1)
    expect(context.miniappNavigate).toHaveBeenCalledWith('cart')
  })

  it('adds the ready design usage fee once and preserves the editor token', async () => {
    const { context } = calculatorContext(() => ({
      success: true,
      data: { finalPrice: 47.31, pricePerUnit: 47.31 },
    }))
    await context.runCalc()
    context.out.calcOrderMode = 'pick_template'
    context.out.calcSelectedDesign = { id: 30, design_code: '000030', usage_fee: 4 }
    context.out.calcEditorDraftToken = 'owned-editor-draft'

    context.calcAddToCart()

    expect(context.out.cart[0].price).toBe(51.31)
    expect(context.out.cart[0].params.editorDraftToken).toBe('owned-editor-draft')
    expect(context.out.cart[0].params.designTemplateId).toBe(30)
    expect(context.out.cart[0].params.designUsageFee).toBe(4)
  })
})

describe('Mini App compact shell', () => {
  it('does not render the oversized marketing header', () => {
    const html = renderMiniappIndexHtml('https://crm.example')
    expect(html).not.toContain('Печать и дизайн — в несколько шагов')
    expect(html).not.toContain('ipc-pm-header')
    expect(html).toContain('miniapp-catalog-topbar')
  })
})
