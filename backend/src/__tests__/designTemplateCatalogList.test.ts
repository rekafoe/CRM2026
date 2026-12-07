import { toCatalogListSpec } from '../services/designTemplateService'

describe('design template catalog list spec', () => {
  it('keeps catalog metadata but removes heavy canvas objects', () => {
    const spec = JSON.stringify({
      productId: 22,
      typeId: 3,
      sizeId: 'size-1',
      requiredFonts: [{ family: 'Inter', source: 'library' }],
      designState: {
        pageWidth: 90,
        pageHeight: 50,
        pageCount: 2,
        pages: [
          { fabricJSON: '{"objects":[{"type":"textbox"}]}' },
          { fabricJSON: '{"objects":[{"type":"image"}]}' },
        ],
      },
    })

    const result = JSON.parse(toCatalogListSpec(spec)!)
    expect(result.productId).toBe(22)
    expect(result.typeId).toBe(3)
    expect(result.sizeId).toBe('size-1')
    expect(result.requiredFonts).toEqual([{ family: 'Inter', source: 'library' }])
    expect(result.designState).toEqual({
      pageWidth: 90,
      pageHeight: 50,
      pageCount: 2,
      pages: [{}, {}],
    })
    expect(JSON.stringify(result)).not.toContain('fabricJSON')
    expect(JSON.stringify(result)).not.toContain('textbox')
  })

  it('leaves specs without design state unchanged', () => {
    expect(toCatalogListSpec('{"width_mm":90}')).toBe('{"width_mm":90}')
    expect(toCatalogListSpec(null)).toBeNull()
  })
})
