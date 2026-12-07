import {
  formatOrderPickupPoint,
  formatWebsiteDeliverySummary,
  parseWebsiteOrderDelivery,
  parseWebsiteOrderDeliveryJson,
  shortPickupPointName,
} from '../types/websiteOrderDelivery'

describe('websiteOrderDelivery', () => {
  it('parses valid delivery', () => {
    const d = parseWebsiteOrderDelivery({
      kind: 'pickup',
      providerId: 'pickup-dzerzhinskogo-3b',
      label: 'Проспект Дзержинского 3Б',
      address: 'г. Минск, пр. Дзержинского 3Б',
      cost: 0,
    })
    expect(d?.providerId).toBe('pickup-dzerzhinskogo-3b')
    expect(formatWebsiteDeliverySummary(d!)).toBe('Самовывоз · Океан')
  })

  it('includes courier destination in summary', () => {
    const d = parseWebsiteOrderDelivery({
      kind: 'courier_minsk',
      providerId: 'courier-minsk',
      label: 'Доставка в пределах Минска',
      address: 'ул. Независимости 10',
      costLabel: 'от 10р',
    })
    const summary = formatWebsiteDeliverySummary(d!)
    expect(summary).toContain('Курьер по Минску')
    expect(summary).toContain('ул. Независимости 10')
  })

  it('rejects incomplete delivery', () => {
    expect(parseWebsiteOrderDelivery({ kind: 'pickup' })).toBeNull()
  })

  it('round-trips JSON', () => {
    const raw = {
      kind: 'pickup_point',
      providerId: 'evropochta',
      label: 'Европочта',
      costLabel: 'от 6р',
    }
    const parsed = parseWebsiteOrderDeliveryJson(JSON.stringify(raw))
    expect(parsed?.kind).toBe('pickup_point')
  })

  it('maps both pickup addresses to short pavilion names', () => {
    expect(shortPickupPointName('г. Минск, пр. Дзержинского 104')).toBe('Титан')
    expect(shortPickupPointName('Проспект Дзержинского 3б')).toBe('Океан')
    expect(shortPickupPointName('ул. Независимости 10')).toBeNull()
  })

  it('uses the fulfillment department as pickup point when delivery is absent', () => {
    expect(formatOrderPickupPoint({
      fulfillment_department_name: 'ТРЦ «Титан»',
      fulfillment_department_code: 'titan',
    })).toBe('Самовывоз · Титан')
    expect(formatOrderPickupPoint({
      fulfillment_department_name: 'Проспект Дзержинского 3Б',
    })).toBe('Самовывоз · Океан')
    expect(formatOrderPickupPoint({})).toBe('')
  })
})
