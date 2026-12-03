import { isHeicLikeRaster, normalizeRasterMime } from '../photoPrint/heicDetect'

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const heic = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70,
  0x68, 0x65, 0x69, 0x63,
  0x00, 0x00, 0x00, 0x00,
])

describe('HEIC detection', () => {
  it('recognizes JPEG bytes mislabeled as HEIC', () => {
    expect(normalizeRasterMime(jpeg, 'image/heic')).toBe('image/jpeg')
    expect(isHeicLikeRaster(jpeg, 'image/heic')).toBe(false)
  })

  it('recognizes PNG bytes mislabeled as HEIC', () => {
    expect(normalizeRasterMime(png, 'image/heic')).toBe('image/png')
    expect(isHeicLikeRaster(png, 'image/heic')).toBe(false)
  })

  it('keeps real HEIC detection', () => {
    expect(normalizeRasterMime(heic, 'image/heic')).toBe('image/heic')
    expect(isHeicLikeRaster(heic, 'image/heic')).toBe(true)
  })
})
