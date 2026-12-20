import sharp from 'sharp';
import { structuredLog } from '@/middleware/logging.middleware.js';
import {
  IMAGE_LIMITS,
  detectImageFormat,
  assertDimensionsAllowed,
  assertSingleFrame,
} from './imageValidation.js';

export interface FileValidationOptions {
  maxSizeBytes: number;
  maxWidth: number;
  maxHeight: number;
  minWidth: number;
  minHeight: number;
  allowedFormats: string[];
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const DEFAULT_IMAGE_OPTIONS: FileValidationOptions = {
  maxSizeBytes: parsePositiveInt(process.env.UPLOAD_MAX_FILE_SIZE_BYTES, IMAGE_LIMITS.maxFileSizeBytes),
  maxWidth: parsePositiveInt(process.env.UPLOAD_MAX_IMAGE_WIDTH, IMAGE_LIMITS.maxWidth),
  maxHeight: parsePositiveInt(process.env.UPLOAD_MAX_IMAGE_HEIGHT, IMAGE_LIMITS.maxHeight),
  minWidth: parsePositiveInt(process.env.UPLOAD_MIN_IMAGE_WIDTH, IMAGE_LIMITS.minWidth),
  minHeight: parsePositiveInt(process.env.UPLOAD_MIN_IMAGE_HEIGHT, IMAGE_LIMITS.minHeight),
  allowedFormats: ['jpeg', 'png', 'webp'],
};

export async function detectFileType(buffer: Buffer): Promise<string | null> {
  return detectImageFormat(buffer);
}

export async function validateImage(
  buffer: Buffer,
  options: Partial<FileValidationOptions> = {},
): Promise<{ valid: boolean; error?: string }> {
  const opts = { ...DEFAULT_IMAGE_OPTIONS, ...options };

  if (buffer.length > opts.maxSizeBytes) {
    return { valid: false, error: `File exceeds maximum size of ${opts.maxSizeBytes} bytes` };
  }

  const detectedType = await detectFileType(buffer);

  if (!detectedType) {
    return { valid: false, error: 'Could not detect file type — file may be corrupted' };
  }

  if (['exe', 'zip'].includes(detectedType)) {
    structuredLog({
      level: 'warn',
      message: 'Upload rejected: executable file detected',
      timestamp: new Date().toISOString(),
      detectedType,
      fileSize: buffer.length,
    });
    return { valid: false, error: 'Executable files are not allowed' };
  }

  if (detectedType === 'svg') {
    return validateSvg(buffer);
  }

  if (!opts.allowedFormats.includes(detectedType)) {
    return { valid: false, error: `File type '${detectedType}' is not allowed` };
  }

  try {
    const image = sharp(buffer, { limitInputPixels: IMAGE_LIMITS.maxPixels });
    const metadata = await image.metadata();

    if (!metadata.width || !metadata.height) {
      return { valid: false, error: 'Could not determine image dimensions' };
    }

    const dimensionError = assertDimensionsAllowed(metadata.width, metadata.height, {
      minWidth: opts.minWidth,
      minHeight: opts.minHeight,
      maxWidth: opts.maxWidth,
      maxHeight: opts.maxHeight,
    });
    if (dimensionError) {
      return { valid: false, error: dimensionError };
    }

    const frameError = assertSingleFrame(metadata);
    if (frameError) {
      structuredLog({
        level: 'warn',
        message: 'Upload rejected: animated or multi-frame image detected',
        timestamp: new Date().toISOString(),
        detectedType,
        fileSize: buffer.length,
      });
      return { valid: false, error: frameError };
    }

    return { valid: true };
  } catch (error) {
    structuredLog({
      level: 'warn',
      message: 'Upload rejected: image validation failed',
      timestamp: new Date().toISOString(),
      detectedType,
      fileSize: buffer.length,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return { valid: false, error: 'Image validation failed — file may be corrupted or malformed' };
  }
}

export async function normalizeImage(buffer: Buffer, format: 'jpeg' | 'png' | 'webp' = 'webp'): Promise<Buffer> {
  // Re-encode without withMetadata(): EXIF/GPS/XMP (and any injected payload)
  // must never survive normalisation. rotate() preserves visual orientation.
  return sharp(buffer, { limitInputPixels: IMAGE_LIMITS.maxPixels })
    .rotate()
    .toFormat(format, { quality: 85, progressive: true })
    .toBuffer();
}

export async function generateImageDerivatives(
  buffer: Buffer,
): Promise<{
  thumbnail: Buffer;
  small: Buffer;
  medium: Buffer;
}> {
  const base = sharp(buffer, { limitInputPixels: IMAGE_LIMITS.maxPixels }).rotate();

  const [thumbnail, small, medium] = await Promise.all([
    base
      .clone()
      .resize(200, 200, { fit: 'cover', position: 'center' })
      .toFormat('webp', { quality: 75 })
      .toBuffer(),
    base
      .clone()
      .resize(500, 500, { fit: 'cover', position: 'center' })
      .toFormat('webp', { quality: 80 })
      .toBuffer(),
    base
      .clone()
      .resize(1200, 1200, { fit: 'cover', position: 'center' })
      .toFormat('webp', { quality: 85 })
      .toBuffer(),
  ]);

  return { thumbnail, small, medium };
}

export function validateSvg(buffer: Buffer): { valid: boolean; error?: string } {
  try {
    const svg = buffer.toString('utf-8');

    const dangerousPatterns = [
      /<script/i,
      /javascript:/i,
      /on\w+\s*=/i,
      /<iframe/i,
      /<object/i,
      /<embed/i,
      /<link/i,
      /<style/i,
      /<meta/i,
      /<frame/i,
      /<xml/i,
      /<!--/,
      /<!ENTITY/i,
      /SYSTEM/i,
      /DOCTYPE/i,
    ];

    for (const pattern of dangerousPatterns) {
      if (pattern.test(svg)) {
        structuredLog({
          level: 'warn',
          message: 'Upload rejected: unsafe SVG content detected',
          timestamp: new Date().toISOString(),
          pattern: pattern.toString(),
        });
        return { valid: false, error: 'SVG contains unsafe or disallowed content' };
      }
    }

    if (!svg.includes('<svg')) {
      return { valid: false, error: 'File is not a valid SVG' };
    }

    return { valid: true };
  } catch (error) {
    return { valid: false, error: 'SVG validation failed' };
  }
}

export function generateStoragePath(userId: string, propertyId: string, fileName: string): string {
  const timestamp = Date.now();
  const sanitizedName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
  return `properties/${propertyId}/user-${userId}/${timestamp}-${sanitizedName}`;
}

export function generateSignedUrl(path: string, expiresInSeconds: number = 3600): string {
  return `${path}?expires=${Math.floor(Date.now() / 1000) + expiresInSeconds}`;
}

export async function uploadToStorage(
  bucket: any,
  path: string,
  buffer: Buffer,
  contentType: string,
): Promise<{ success: boolean; url?: string; error?: string }> {
  try {
    const { data, error } = await bucket.upload(path, buffer, {
      contentType,
      cacheControl: '3600',
    });

    if (error) {
      return { success: false, error: error.message };
    }

    return { success: true, url: data.path };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Upload failed',
    };
  }
}
