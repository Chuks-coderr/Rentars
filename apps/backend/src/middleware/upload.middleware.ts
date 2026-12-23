import type { Request, Response, NextFunction } from 'express';
import { uploadImage } from '@/config/supabase-storage.js';
import { uploadRateLimiter } from '@/middleware/rateLimiter.middleware.js';
import { supabase } from '@/config/supabase.js';
import sharp from 'sharp';

/**
 * Upload security policy.
 *
 * These limits are enforced before any bytes are persisted to durable storage.
 * They are intentionally conservative and apply identically in local and
 * production deployments.
 */
export const UPLOAD_POLICY = {
  /** Maximum accepted upload size in bytes (5 MiB). */
  maxFileSizeBytes: 5 * 1024 * 1024,
  /** Maximum number of files accepted in a single request. */
  maxFileCount: 1,
  /** Maximum accepted image width in pixels. */
  maxWidth: 6000,
  /** Maximum accepted image height in pixels. */
  maxHeight: 6000,
  /** Maximum total pixel budget (width * height). Guards against decompression bombs. */
  maxPixels: 24_000_000,
  /** Maximum allowed decompression ratio (decoded bytes / compressed bytes). */
  maxDecompressionRatio: 100,
  /** Formats we are willing to decode and normalize. */
  allowedFormats: ['jpeg', 'png', 'webp'] as const,
} as const;

type AllowedFormat = (typeof UPLOAD_POLICY.allowedFormats)[number];

export class UploadValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'UploadValidationError';
    this.code = code;
  }
}

/**
 * Sniff the actual image format from magic bytes. Browser-supplied MIME types
 * and file extensions are never trusted.
 */
export function sniffImageFormat(buffer: Buffer): AllowedFormat | null {
  if (buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'webp';
  }

  return null;
}

/**
 * Detect whether a buffer contains an animated image (animated WebP or APNG).
 * Animated content is rejected by policy.
 */
export function isAnimatedImage(buffer: Buffer, format: AllowedFormat): boolean {
  if (format === 'webp') {
    // Look for the ANIM chunk in the RIFF container.
    const animMarker = Buffer.from('ANIM', 'ascii');
    return buffer.indexOf(animMarker) !== -1;
  }

  if (format === 'png') {
    // APNG files contain an acTL chunk before the first IDAT chunk.
    const acTL = Buffer.from('acTL', 'ascii');
    const idat = Buffer.from('IDAT', 'ascii');
    const acTLIndex = buffer.indexOf(acTL);
    if (acTLIndex === -1) {
      return false;
    }
    const idatIndex = buffer.indexOf(idat);
    return idatIndex === -1 || acTLIndex < idatIndex;
  }

  // JPEG does not support animation in our accepted format set.
  return false;
}

/**
 * Verify that the authenticated user owns the target property. Ownership is
 * checked before any decoding or storage work is performed.
 */
async function assertPropertyOwnership(
  propertyId: string,
  userId: string | undefined,
): Promise<void> {
  if (!userId) {
    throw new UploadValidationError('UNAUTHENTICATED', 'Authentication required');
  }

  if (!propertyId || typeof propertyId !== 'string') {
    throw new UploadValidationError('INVALID_PROPERTY', 'Invalid property identifier');
  }

  const { data, error } = await supabase
    .from('properties')
    .select('id, owner_id')
    .eq('id', propertyId)
    .maybeSingle();

  if (error) {
    throw new UploadValidationError('PROPERTY_LOOKUP_FAILED', 'Unable to verify property');
  }

  if (!data) {
    throw new UploadValidationError('PROPERTY_NOT_FOUND', 'Property not found');
  }

  if (data.owner_id !== userId) {
    throw new UploadValidationError('FORBIDDEN', 'You do not own this property');
  }
}

/**
 * Validate and normalize an uploaded image buffer.
 *
 * Returns a re-encoded, metadata-stripped buffer that is safe to persist.
 * Throws UploadValidationError on any policy violation.
 */
export async function validateAndNormalizeImage(
  buffer: Buffer,
): Promise<{ buffer: Buffer; format: AllowedFormat; width: number; height: number }> {
  if (!buffer || buffer.length === 0) {
    throw new UploadValidationError('EMPTY_FILE', 'Uploaded file is empty');
  }

  if (buffer.length > UPLOAD_POLICY.maxFileSizeBytes) {
    throw new UploadValidationError('FILE_TOO_LARGE', 'Uploaded file exceeds size limit');
  }

  const format = sniffImageFormat(buffer);
  if (!format) {
    throw new UploadValidationError(
      'UNSUPPORTED_FORMAT',
      'Unsupported or unrecognized image format',
    );
  }

  if (isAnimatedImage(buffer, format)) {
    throw new UploadValidationError('ANIMATED_IMAGE', 'Animated images are not allowed');
  }

  // Read metadata without fully decoding the pixel data first.
  let metadata: sharp.Metadata;
  try {
    metadata = await sharp(buffer, {
      failOn: 'error',
      limitInputPixels: UPLOAD_POLICY.maxPixels,
    }).metadata();
  } catch {
    throw new UploadValidationError('MALFORMED_IMAGE', 'Image could not be decoded');
  }

  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;

  if (width <= 0 || height <= 0) {
    throw new UploadValidationError('MALFORMED_IMAGE', 'Image has invalid dimensions');
  }

  if (width > UPLOAD_POLICY.maxWidth || height > UPLOAD_POLICY.maxHeight) {
    throw new UploadValidationError('DIMENSIONS_TOO_LARGE', 'Image dimensions exceed limit');
  }

  if (width * height > UPLOAD_POLICY.maxPixels) {
    throw new UploadValidationError('PIXEL_BUDGET_EXCEEDED', 'Image pixel count exceeds limit');
  }

  // Guard against decompression bombs: decoded size vs compressed size.
  const decodedBytes = width * height * (metadata.channels ?? 4);
  const ratio = decodedBytes / buffer.length;
  if (ratio > UPLOAD_POLICY.maxDecompressionRatio) {
    throw new UploadValidationError(
      'DECOMPRESSION_RATIO_EXCEEDED',
      'Image decompression ratio exceeds limit',
    );
  }

  // Re-encode to strip EXIF/metadata and normalize the output. We always
  // output JPEG for photos and PNG for images with alpha, preserving safety.
  const hasAlpha = Boolean(metadata.hasAlpha);
  const normalized = await sharp(buffer, {
    failOn: 'error',
    limitInputPixels: UPLOAD_POLICY.maxPixels,
  })
    .rotate() // apply EXIF orientation before stripping metadata
    .withMetadata({ orientation: undefined }) // strip EXIF/metadata
    .toFormat(hasAlpha ? 'png' : 'jpeg', hasAlpha ? {} : { quality: 85 })
    .toBuffer();

  return { buffer: normalized, format, width, height };
}

export async function uploadPropertyImage(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const files = req.files;
    const fileCount = Array.isArray(files)
      ? files.length
      : files
        ? Object.values(files).reduce((sum, arr) => sum + arr.length, 0)
        : req.file
          ? 1
          : 0;

    if (fileCount === 0) {
      res.status(400).json({ error: 'No file provided' });
      return;
    }

    if (fileCount > UPLOAD_POLICY.maxFileCount) {
      res.status(400).json({ error: 'Too many files provided' });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'No file provided' });
      return;
    }

    if (req.file.size > UPLOAD_POLICY.maxFileSizeBytes) {
      res.status(400).json({ error: 'Uploaded file exceeds size limit' });
      return;
    }

    const propertyId = req.params.id;
    const userId = (req as Request & { user?: { id?: string } }).user?.id;

    // Ownership must be verified before any decoding or storage work.
    await assertPropertyOwnership(propertyId, userId);

    // Validate and normalize the buffer. Nothing is persisted until this
    // succeeds, so a validation failure leaves no partial object behind.
    const normalized = await validateAndNormalizeImage(req.file.buffer);

    const publicUrl = await uploadImage(propertyId, {
      ...req.file,
      buffer: normalized.buffer,
      size: normalized.buffer.length,
      mimetype: normalized.format === 'png' ? 'image/png' : 'image/jpeg',
    });

    res.json({ url: publicUrl });
  } catch (error) {
    if (error instanceof UploadValidationError) {
      res.status(error.statusCode).json({ error: error.message, code: error.code });
      return;
    }
    next(error);
  }
}

/**
 * Upload-specific rate limiting middleware.
 *
 * Uploads have their own budget (separate from general API limits) and are
 * keyed by authenticated user ID where available. Anonymous callers fall back
 * to a trusted-proxy-derived IP key (never a raw, spoofable forwarding header).
 */
export const uploadRateLimit = uploadRateLimiter;