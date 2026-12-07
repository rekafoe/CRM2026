import { collectServiceIdsFromSimplified, compactSimplifiedForSite } from '../modules/products/routes/helpers'

describe('compact material-driven schema', () => {
  it('keeps client print modes but hides technology codes and prices', () => {
    const compact = compactSimplifiedForSite({
      material_driven_printing: true,
      types: [{ id: 10, name: 'Прямоугольные' }],
      typeConfigs: {
        '10': {
          initial: {
            material_id: 10,
            print_technology: 'laser_sheet',
            color_mode: 'color',
          },
          sizes: [],
        },
      },
      sizes: [
        {
          id: 1,
          label: '20×30 мм',
          width_mm: 20,
          height_mm: 30,
          allowed_material_ids: [10, 11],
          print_prices: [
            {
              technology_code: 'laser_sheet',
              color_mode: 'color',
              sides_mode: 'single',
              tiers: [{ min_qty: 1, unit_price: 1 }],
            },
            {
              technology_code: 'inkjet_solvent',
              color_mode: 'color',
              sides_mode: 'single',
              tiers: [{ min_qty: 1, unit_price: 2 }],
            },
          ],
        },
      ],
    })

    expect(compact.material_driven_printing).toBe(true)
    expect(compact.sizes[0].allowed_material_ids).toEqual([10, 11])
    expect(compact.sizes[0].print_prices).toBeUndefined()
    expect(compact.sizes[0].print_options).toEqual({
      color_modes: ['color'],
      sides_modes: ['single'],
    })
    expect(JSON.stringify(compact)).not.toContain('laser_sheet')
    expect(JSON.stringify(compact)).not.toContain('inkjet_solvent')
    expect(compact.typeConfigs['10'].initial).toEqual({
      material_id: 10,
      color_mode: 'color',
    })
  })

  it('preserves legacy compact print prices when the flag is off', () => {
    const compact = compactSimplifiedForSite({
      sizes: [
        {
          id: 1,
          label: 'A4',
          width_mm: 210,
          height_mm: 297,
          print_prices: [
            {
              technology_code: 'laser_sheet',
              color_mode: 'color',
              sides_mode: 'single',
              tiers: [{ min_qty: 1, unit_price: 1 }],
            },
          ],
        },
      ],
    })

    expect(compact.material_driven_printing).toBe(false)
    expect(compact.sizes[0].print_prices).toEqual([
      {
        technology_code: 'laser_sheet',
        color_mode: 'color',
        sides_mode: 'single',
      },
    ])
  })

  it('отдаёт флаг своего обреза и режим рулона без ширины рулона', () => {
    const compact = compactSimplifiedForSite({
      allow_custom_trim: true,
      custom_trim_pricing_size_id: 'a4',
      roll_m2: { mode: 'roll_wide_m2', roll_width_mm: 1600 },
      sizes: [],
    })

    expect(compact.allow_custom_trim).toBe(true)
    expect(compact.custom_trim_pricing_size_id).toBe('a4')
    expect(compact.roll_m2).toEqual({ mode: 'roll_wide_m2' })
    expect(JSON.stringify(compact)).not.toContain('1600')
  })

  it('отдаёт запрет разворотов клиенту только когда он включён', () => {
    expect(compactSimplifiedForSite({
      design_editor_mode: 'multipage',
      lock_client_spreads: true,
      sizes: [],
    }).lock_client_spreads).toBe(true)
    expect(compactSimplifiedForSite({
      design_editor_mode: 'multipage',
      sizes: [],
    }).lock_client_spreads).toBeUndefined()
  })

  it('оставляет обязательность и количество услуги', () => {
    const compact = compactSimplifiedForSite({
      sizes: [
        {
          id: 1,
          label: 'A6',
          width_mm: 105,
          height_mm: 148,
          finishing: [
            { service_id: 12, price_unit: 'per_hour', units_per_item: 5 / 60, is_required: true, show_on_site: true, tiers: [{ min_qty: 1, unit_price: 9 }] },
            { service_id: 13, price_unit: 'per_item', units_per_item: 1, is_required: false },
            { service_id: 14, price_unit: 'per_item', units_per_item: 1, is_required: true },
          ],
        },
      ],
    })

    expect(compact.sizes[0].finishing).toEqual([
      { service_id: 12, price_unit: 'per_hour', units_per_item: 5 / 60, is_required: true, show_on_site: true },
      { service_id: 13, price_unit: 'per_item', units_per_item: 1 },
      { service_id: 14, price_unit: 'per_item', units_per_item: 1, is_required: true },
    ])
  })

  it('отдаёт охват нормы услуги, только если он задан', () => {
    const compact = compactSimplifiedForSite({
      sizes: [
        {
          id: 1,
          label: 'A6',
          width_mm: 105,
          height_mm: 148,
          finishing: [
            { service_id: 4, price_unit: 'per_cut', units_per_item: 2, quantity_scope: 'item' },
            { service_id: 5, price_unit: 'per_item', units_per_item: 1, quantity_scope: 'run' },
            { service_id: 6, price_unit: 'per_sheet', units_per_item: 1, quantity_scope: 'later' },
          ],
        },
      ],
    })

    expect(compact.sizes[0].finishing).toEqual([
      { service_id: 4, price_unit: 'per_cut', units_per_item: 2, quantity_scope: 'item' },
      { service_id: 5, price_unit: 'per_item', units_per_item: 1, quantity_scope: 'run' },
      { service_id: 6, price_unit: 'per_sheet', units_per_item: 1 },
    ])
  })

  it('собирает варианты не только услуг размеров, но и общих услуг подтипа', () => {
    expect(collectServiceIdsFromSimplified({
      typeConfigs: {
        '1': {
          common_finishing: [{ service_id: 50 }],
          sizes: [{ finishing: [{ service_id: 19 }] }],
        },
      },
      sizes: [{ finishing: [{ service_id: 8 }] }],
    })).toEqual([8, 19, 50]);
  });

  it('отдаёт общие услуги типа и флаг своих услуг размера', () => {
    const compact = compactSimplifiedForSite({
      types: [{ id: 1, name: 'Квадратные', default: true }],
      typeConfigs: {
        '1': {
          common_finishing: [
            { service_id: 9, price_unit: 'per_hour', units_per_item: 5 / 60, is_required: true, tiers: [{ min_qty: 1, unit_price: 1 }] },
          ],
          sizes: [
            {
              id: 'a',
              label: 'A6',
              width_mm: 105,
              height_mm: 148,
              use_own_finishing: false,
              finishing: [{ service_id: 1, price_unit: 'per_item', units_per_item: 1 }],
            },
            {
              id: 'b',
              label: 'A5',
              width_mm: 148,
              height_mm: 210,
              use_own_finishing: true,
              finishing: [{ service_id: 2, price_unit: 'fixed', units_per_item: 0 }],
            },
          ],
        },
      },
      sizes: [],
    })

    expect(compact.typeConfigs['1'].common_finishing).toEqual([
      { service_id: 9, price_unit: 'per_hour', units_per_item: 5 / 60, is_required: true },
    ])
    expect(compact.typeConfigs['1'].sizes[0].use_own_finishing).toBe(false)
    expect(compact.typeConfigs['1'].sizes[1].use_own_finishing).toBe(true)
    expect(JSON.stringify(compact.typeConfigs['1'].common_finishing)).not.toContain('technology')
  })
})
