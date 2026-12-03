const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);

export function isHeicMime(mime: string): boolean {
  const normalized = mime.split(';')[0]?.trim().toLowerCase() || '';
  return (
    normalized === 'image/heic' ||
    normalized === 'image/heif' ||
    normalized === 'image/heic-sequence' ||
    normalized === 'image/heif-sequence'
  );
}

export function isHeicFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.heic') || lower.endsWith('.heif');
}

export function normalizeRasterMime(bytes: Uint8Array, mime: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  return mime;
}

export function isHeicLikeRaster(bytes: Uint8Array, mime: string): boolean {
  const normalizedMime = normalizeRasterMime(bytes, mime);
  if (normalizedMime === 'image/jpeg' || normalizedMime === 'image/png') return false;
  if (isHeicMime(normalizedMime)) return true;

  if (bytes.length < 12) return false;
  const boxType = String.fromCharCode(...bytes.slice(4, 8));
  if (boxType !== 'ftyp') return false;

  const brands: string[] = [];
  for (let offset = 8; offset + 4 <= Math.min(bytes.length, 64); offset += 4) {
    brands.push(String.fromCharCode(...bytes.slice(offset, offset + 4)).toLowerCase());
  }
  return brands.some((brand) => HEIC_BRANDS.has(brand));
}
