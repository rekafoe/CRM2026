import { normalizeWebsiteItems } from '../modules/orders/utils/websiteOrderNormalize'

describe('websiteOrderNormalize', () => {
  it('preserves editorDraftToken for editor checkout', () => {
    const [item] = normalizeWebsiteItems([
      {
        type: 'Визитки',
        price: 0.44,
        quantity: 24,
        params: {
          description: 'Визитки',
          productId: 22,
          editorDraftToken: 'GmbuHT3odWXg51xILm9Ic2lo',
          designTemplateId: 9,
          designEditorMode: 'single',
          layoutHumanLabel: 'Макет подготовлен в онлайн-редакторе',
          _crmCalculationSnapshot: { finalPrice: 10.47 },
        },
      },
    ])

    expect(item.params.editorDraftToken).toBe('GmbuHT3odWXg51xILm9Ic2lo')
    expect(item.params.designTemplateId).toBe(9)
    expect(item.params._crmCalculationSnapshot).toBeUndefined()
    expect(item.params.layoutHumanLabel).toBeUndefined()
    expect(item.params.designEditorMode).toBeUndefined()
  })

  it('strips client reservationId from params.components', () => {
    const [item] = normalizeWebsiteItems([
      {
        type: 'Визитки',
        price: 10,
        quantity: 1,
        params: {
          description: 'Визитки',
          components: [{ materialId: 7, qtyPerItem: 2, reservationId: 999 }],
        },
      },
    ])

    expect(item.params.components).toEqual([{ materialId: 7, qtyPerItem: 2 }])
  })

  it('merges safe pricing fields from crmCalculateConfiguration into specifications before stripping it', () => {
    const [item] = normalizeWebsiteItems([
      {
        type: 'Карты игральные с фото',
        price: 1.62,
        quantity: 36,
        totalCost: 58.25,
        params: {
          description: 'Карты игральные с фото',
          productId: 141,
          specifications: {
            size_id: '89x64',
            material_id: 42,
            print_color_mode: 'color',
            sides: 1,
            paperType: 'Полуматовая, 350 г/м²',
            selectedOperations: [
              { operationId: 10, quantity: 2 },
              { operationId: 11, variantId: 22, quantity: 3 },
            ],
          },
          crmCalculateConfiguration: {
            size_id: '89x64',
            material_id: 42,
            paperType: '42',
            print_technology: 'laser_prof',
            print_color_mode: 'color',
            print_sides_mode: 'single',
            finishing: [
              { service_id: 10 },
              { service_id: 11, variant_id: 22 },
            ],
            print_without_material: true,
          },
        },
      },
    ])

    expect(item.params.crmCalculateConfiguration).toBeUndefined()
    const specs = item.params.specifications as Record<string, unknown>
    expect(specs.print_technology).toBe('laser_prof')
    expect(specs.print_sides_mode).toBe('single')
    expect(specs.finishing).toEqual([
      { service_id: 10 },
      { service_id: 11, variant_id: 22 },
    ])
    expect(specs.paperType).toBe('Полуматовая, 350 г/м²')
    expect(specs.print_without_material).toBeUndefined()
  })

  it('strips untrusted price lock, total override, royalty and pricingMeta fields', () => {
    const [item] = normalizeWebsiteItems([
      {
        type: 'Открытка',
        price: 0.01,
        quantity: 100,
        params: {
          description: 'Открытка',
          productId: 12,
          priceLockedByCalculator: true,
          storedTotalCost: 1,
          designUsageFee: 999,
          usage_fee: 888,
          pricingMeta: { groupKey: 'fake' },
        },
      },
    ])

    expect(item.params.priceLockedByCalculator).toBeUndefined()
    expect(item.params.storedTotalCost).toBeUndefined()
    expect(item.params.designUsageFee).toBeUndefined()
    expect(item.params.usage_fee).toBeUndefined()
    expect(item.params.pricingMeta).toBeUndefined()
  })
})
