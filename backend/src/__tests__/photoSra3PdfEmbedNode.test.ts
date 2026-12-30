import { PDFDocument } from 'pdf-lib'
import sharp from 'sharp'
import { embedRasterInPdfNode } from '../photoPrint/photoSra3PdfEmbedNode'
import { convertHeicToJpegBytes, convertHeicToPngBytes } from '../photoPrint/heicConvertServer'

jest.mock('../photoPrint/heicConvertServer', () => ({
  convertHeicToJpegBytes: jest.fn(),
  convertHeicToPngBytes: jest.fn(),
}))

describe('embedRasterInPdfNode', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rotates JPEG with EXIF Orientation=6 before embedding into PDF', async () => {
    const raw = await sharp({
      create: { width: 20, height: 10, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .jpeg({ quality: 95 })
      .withMetadata({ orientation: 6 })
      .toBuffer()

    const pdfDoc = await PDFDocument.create()
    const embedded = await embedRasterInPdfNode(pdfDoc, raw, 'image/jpeg')

    expect(embedded).not.toBeNull()
    expect(embedded?.width).toBe(10)
    expect(embedded?.height).toBe(20)
  })

  it('embeds JPEG with EXIF Orientation=1 keeping dimensions intact', async () => {
    const raw = await sharp({
      create: { width: 20, height: 10, channels: 3, background: { r: 0, g: 255, b: 0 } },
    })
      .jpeg({ quality: 95 })
      .withMetadata({ orientation: 1 })
      .toBuffer()

    const pdfDoc = await PDFDocument.create()
    const embedded = await embedRasterInPdfNode(pdfDoc, raw, 'image/jpeg')

    expect(embedded).not.toBeNull()
    expect(embedded?.width).toBe(20)
    expect(embedded?.height).toBe(10)
  })

  it('converts HEIC to JPEG instead of PNG and embeds it', async () => {
    const jpegFixture = await sharp({
      create: { width: 12, height: 16, channels: 3, background: { r: 0, g: 0, b: 255 } },
    })
      .jpeg({ quality: 95 })
      .toBuffer()

    ;(convertHeicToJpegBytes as jest.Mock).mockResolvedValue(new Uint8Array(jpegFixture))

    const pdfDoc = await PDFDocument.create()
    const embedded = await embedRasterInPdfNode(pdfDoc, new Uint8Array([1, 2, 3, 4]), 'image/heic')

    expect(convertHeicToJpegBytes).toHaveBeenCalledTimes(1)
    expect(convertHeicToJpegBytes).toHaveBeenCalledWith(expect.any(Uint8Array), 0.95)
    expect(convertHeicToPngBytes).not.toHaveBeenCalled()
    expect(embedded).not.toBeNull()
    expect(embedded?.width).toBe(12)
    expect(embedded?.height).toBe(16)
  })
})
