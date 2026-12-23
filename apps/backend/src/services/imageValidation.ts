/**
 * Content-based image validation for uploads (#745).
 *
 * The client-supplied MIME type and file extension are untrusted. The format is
 * decided from the file's leading bytes (magic numbers) only. Anything that is not
 * a JPEG, PNG or WebP signature is rejected, including SVG (which can carry script),
 * GIF, and executables or archives renamed to look like images.
 */

import sharp from 'sharp';

export type DetectedImageFormat = 'jpeg' | 'png' | 'webp';

/** Raised for input the server must refuse. Maps to a 400 at the HTTP layer. */
export class ImageValidationError extends Error {
  readonly name = 'ImageValidationError';
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const IMAGE_LIMITS = {
  /** Smallest accepted edge. Prevents icons and placeholders being listed as photos. */
  minDimension: readPositiveIntEnv('IMAGE_MIN_DIMENSION', 200),
  /** Largest accepted edge on input. Derivatives are bounded separately. */
  maxDimension: readPositiveIntEnv('IMAGE_MAX_DIMENSION', 8192),
  /** Decoded pixel budget. Blocks decompression bombs before the pixels are allocated. */
  maxPixels: readPositiveIntEnv('IMAGE_MAX_PIXELS', 40_000_000),
  /** Hard byte cap for callers that bypass Multer (defence in depth). */
  maxBytes: readPositiveIntEnv('IMAGE_MAX_BYTES', 5_242_880),
  /** Maximum decoded-to-compressed size ratio (decompression bomb guard). */
  maxDecompressionRatio: readPositiveIntEnv('IMAGE_MAX_DECOMPRESSION_RATIO', 200),
  /** Maximum number of files accepted per upload request. */
  maxFiles: readPositiveIntEnv('IMAGE_MAX_FILES', 10),
  /** Longest edge of the normalized output. */
  outputMaxDimension: readPositiveIntEnv('IMAGE_OUTPUT_MAX_DIMENSION', 4096),
  /** JPEG/WebP quality used when re-encoding. */
  outputQuality: readPositiveIntEnv('IMAGE_OUTPUT_QUALITY', 85),
} as const;

/** Reject animated/multi-frame images before any pixels are processed. */
export function assertSingleFrame(pages: number | undefined): void {
  if (typeof pages === 'number' && pages > 1) {
    throw new ImageValidationError('Animated images are not allowed');
  }
}

/** Reject payloads that exceed the configured byte cap. */
export function assertByteLimit(size: number | undefined): void {
  if (typeof size === 'number' && size > IMAGE_LIMITS.maxBytes) {
    throw new ImageValidationError(
      `Image must be at most ${Math.floor(IMAGE_LIMITS.maxBytes / 1024)}KB`
    );
  }
}

/**
 * Guards against decompression bombs: a tiny compressed file that expands to a huge
 * pixel buffer. The ratio is decoded pixels (4 bytes per pixel) over compressed bytes.
 */
export function assertDecompressionRatio(
  width: number | undefined,
  height: number | undefined,
  compressedBytes: number
): void {
  if (!width || !height || compressedBytes <= 0) return;
  const decodedBytes = width * height * 4;
  if (decodedBytes / compressedBytes > IMAGE_LIMITS.maxDecompressionRatio) {
    throw new ImageValidationError('Image is too large to process');
  }
}

/**
 * Returns the real format of the image, or null when the bytes are not a supported signature.
 */
export function detectImageFormat(buffer: Buffer): DetectedImageFormat | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buffer.length >= 8 && pngSignature.every((byte, i) => buffer[i] === byte)) {
    return 'png';
  }

  // RIFF container with a WEBP form type: "RIFF" <size> "WEBP"
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }

  return null;
}

/** Checks decoded dimensions against IMAGE_LIMITS. Throws ImageValidationError on violation. */
export function assertDimensionsAllowed(
  width: number | undefined,
  height: number | undefined
): void {
  if (!width || !height) {
    throw new ImageValidationError('Image dimensions could not be determined');
  }
  if (width < IMAGE_LIMITS.minDimension || height < IMAGE_LIMITS.minDimension) {
    throw new ImageValidationError(
      `Image must be at least ${IMAGE_LIMITS.minDimension}x${IMAGE_LIMITS.minDimension} pixels`
    );
  }
  if (width > IMAGE_LIMITS.maxDimension || height > IMAGE_LIMITS.maxDimension) {
    throw new ImageValidationError(
      `Image must be at most ${IMAGE_LIMITS.maxDimension}x${IMAGE_LIMITS.maxDimension} pixels`
    );
  }
  if (width * height > IMAGE_LIMITS.maxPixels) {
    throw new ImageValidationError('Image is too large to process');
  }
}

export interface NormalizedImage {
  buffer: Buffer;
  format: DetectedImageFormat;
  width: number;
  height: number;
  size: number;
}

/**
 * Re-encodes an image through sharp, stripping all metadata (EXIF, XMP, IPTC, ICC)
 * and bounding the output dimensions. The output format mirrors the detected input.
 */
export async function normalizeImage(
  buffer: Buffer,
  format: DetectedImageFormat
): Promise<NormalizedImage> {
  const pipeline = sharp(buffer, { failOn: 'error', limitInputPixels: IMAGE_LIMITS.maxPixels })
    .rotate()
    .resize({
      width: IMAGE_LIMITS.outputMaxDimension,
      height: IMAGE_LIMITS.outputMaxDimension,
      fit: 'inside',
      withoutEnlargement: true,
    });

  let output: Buffer;
  switch (format) {
    case 'jpeg':
      output = await pipeline.jpeg({ quality: IMAGE_LIMITS.outputQuality }).toBuffer();
      break;
    case 'png':
      output = await pipeline.png({ compressionLevel: 9 }).toBuffer();
      break;
    case 'webp':
      output = await pipeline.webp({ quality: IMAGE_LIMITS.outputQuality }).toBuffer();
      break;
    default:
      throw new ImageValidationError('Unsupported image format');
  }

  const meta = await sharp(output).metadata();
  if (!meta.width || !meta.height) {
    throw new ImageValidationError('Image dimensions could not be determined');
  }

  return {
    buffer: output,
    format,
    width: meta.width,
    height: meta.height,
    size: output.length,
  };
}

/**
 * Single entry point for every upload path: enforces byte, magic-byte, dimension,
 * decompression, and animation limits, then returns a metadata-stripped normalized image.
 */
export async function validateAndNormalizeImage(buffer: Buffer): Promise<NormalizedImage> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ImageValidationError('No image data provided');
  }
  assertByteLimit(buffer.length);

  const format = detectImageFormat(buffer);
  if (!format) {
    throw new ImageValidationError('Unsupported image format');
  }

  let meta: sharp.Metadata;
  try {
    meta = await sharp(buffer, { failOn: 'error', limitInputPixels: IMAGE_LIMITS.maxPixels }).metadata();
  } catch {
    throw new ImageValidationError('Image could not be decoded');
  }

  assertSingleFrame(meta.pages);
  assertDimensionsAllowed(meta.width, meta.height);
  assertDecompressionRatio(meta.width, meta.height, buffer.length);

  return normalizeImage(buffer, format);
}
