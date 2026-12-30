import type { PDFDocument, PDFImage } from 'pdf-lib';
import sharp from 'sharp';
import { isHeicLikeRaster } from './heicDetect';
import { convertHeicToJpegBytes } from './heicConvertServer';

/**
 * Проверяет EXIF orientation; возвращаем true, если картинку можно встроить сырой
 * (orientation отсутствует или равна 1), иначе нужно прогнать через sharp().rotate().
 */
async function hasNormalExifOrientation(bytes: Uint8Array): Promise<boolean> {
  try {
    const meta = await sharp(Buffer.from(bytes), { failOn: 'none' }).metadata();
    return !meta.orientation || meta.orientation === 1;
  } catch {
    return false;
  }
}

/**
 * Серверная встройка растра: для PNG и JPEG с нормальной EXIF-ориентацией (1)
 * пробуем встроить исходные байты без перекодирования.
 * JPEG с EXIF orientation > 1 нормализуем через sharp().rotate(), чтобы pdf-lib не печатал фото боком.
 * HEIC/HEIF декодируем в JPEG (quality 95), чтобы избежать огромных несжатых PNG в RAM.
 * Fallback через sharp нужен для неверного Content-Type, EXIF-normalize и остальных экзотических форматов.
 */
export async function embedRasterInPdfNode(
  pdfDoc: PDFDocument,
  bytes: Uint8Array,
  mimeHint: string
): Promise<PDFImage | null> {
  const mime = mimeHint.split(';')[0]?.trim().toLowerCase() || '';
  const isJpeg = mime === 'image/jpeg' || mime === 'image/jpg';
  const isPng = mime === 'image/png';

  if (isPng) {
    try {
      return await pdfDoc.embedPng(bytes);
    } catch {
      // Например, Content-Type говорит PNG, а на диске JPEG. Ниже нормализуем через sharp.
    }
  }

  if (isJpeg) {
    try {
      if (await hasNormalExifOrientation(bytes)) {
        return await pdfDoc.embedJpg(bytes);
      }
    } catch {
      // Ниже нормализуем через sharp.
    }
  }

  if (isHeicLikeRaster(bytes, mime)) {
    try {
      const jpeg = await convertHeicToJpegBytes(bytes, 0.95);
      if (await hasNormalExifOrientation(jpeg)) {
        return await pdfDoc.embedJpg(jpeg);
      }
      const rotated = await sharp(Buffer.from(jpeg), { failOn: 'none' })
        .rotate()
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: 95 })
        .toBuffer();
      return await pdfDoc.embedJpg(rotated);
    } catch {
      // Если HEIC уже поддержан системным libvips, пробуем общий sharp-fallback ниже.
    }
  }

  try {
    const jpeg = await sharp(Buffer.from(bytes), { failOn: 'none' })
      .rotate()
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 95 })
      .toBuffer();
    return await pdfDoc.embedJpg(jpeg);
  } catch (error) {
    console.warn('[photoSra3PdfEmbedNode] sharp fallback failed', {
      mime,
      size: bytes.byteLength,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
