import sharp from 'sharp';
import { rasterKind } from './image.js';

export const AI_IMAGE_MASK_MAX_BASE64 = Math.ceil(4_000_000 / 3) * 4;

const MASK_MAX_BYTES = 4_000_000;
const MAX_PIXELS = 8_388_608;
const SOURCE_MAX_BYTES = 15 * 1024 * 1024;
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const CANONICAL_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const FORMAT_BY_MIME: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

function decodeMaskBase64(value: string): Buffer | null {
  if (!value || value.length > AI_IMAGE_MASK_MAX_BASE64 || value.length % 4 !== 0) return null;
  if (!CANONICAL_BASE64.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.length >= MASK_MAX_BYTES) return null;
  return bytes.toString('base64') === value ? bytes : null;
}

function getSize(metadata: { width: number; height: number }): { width: number; height: number } | null {
  const { width, height } = metadata;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return width * height <= MAX_PIXELS ? { width, height } : null;
}

function openRaster(bytes: Buffer) {
  return sharp(bytes, { limitInputPixels: MAX_PIXELS, animated: false } as const);
}

export async function prepareAiEditMask(
  source: { base64: string; mimeType: string } | { url: string },
  maskBase64: string,
): Promise<{ source: { base64: string; mimeType: string }; maskUrl: string } | null> {
  try {
    if (!source || 'url' in source) return null;
    if (typeof source.base64 !== 'string' || typeof source.mimeType !== 'string') return null;

    const mask = decodeMaskBase64(maskBase64);
    if (!mask || mask.length < PNG_MAGIC.length || !mask.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return null;

    const maskMetadata = await openRaster(mask).metadata();
    const maskSize = getSize(maskMetadata);
    if (!maskSize || maskMetadata.format !== 'png' || maskMetadata.hasAlpha !== true || (maskMetadata.pages ?? 1) !== 1) {
      return null;
    }

    const { data, info } = await openRaster(mask)
      .ensureAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.width !== maskSize.width || info.height !== maskSize.height || info.channels !== 4) return null;

    let hasClear = false;
    let hasOpaque = false;
    for (let i = 3; i < data.length; i += 4) {
      const alpha = data[i];
      if (alpha === 0) hasClear = true;
      else if (alpha !== undefined && alpha > 0) hasOpaque = true;
      if (hasClear && hasOpaque) break;
    }
    if (!hasClear || !hasOpaque) return null;

    const mimeType = source.mimeType.toLowerCase();
    const sourceFormat = FORMAT_BY_MIME[mimeType];
    if (!sourceFormat) return null;

    const sourceBytes = Buffer.from(source.base64, 'base64');
    if (sourceBytes.length === 0 || sourceBytes.length > SOURCE_MAX_BYTES) return null;
    if (rasterKind(sourceBytes)?.mimeType !== mimeType) return null;

    const sourceMetadata = await openRaster(sourceBytes).metadata();
    if (!getSize(sourceMetadata) || sourceMetadata.format !== sourceFormat || (sourceMetadata.pages ?? 1) !== 1) {
      return null;
    }

    const { data: png, info: pngInfo } = await openRaster(sourceBytes)
      .autoOrient()
      .png()
      .toBuffer({ resolveWithObject: true });
    if (pngInfo.format !== 'png' || pngInfo.width !== maskSize.width || pngInfo.height !== maskSize.height) return null;
    if (png.length > SOURCE_MAX_BYTES) return null;

    return {
      source: { base64: png.toString('base64'), mimeType: 'image/png' },
      maskUrl: `data:image/png;base64,${maskBase64}`,
    };
  } catch {
    return null;
  }
}
