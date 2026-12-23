import multer from 'multer';
import { env } from '@/config/env.js';

const ALLOWED_MIMES = ['image/jpeg', 'image/png', 'image/webp'];

const storage = multer.memoryStorage();

/**
 * Advisory pre-check only. The client-supplied MIME type is untrusted, and the
 * real format is decided from the bytes in imageValidation.ts.
 */
const fileFilter = (_req: any, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  if (ALLOWED_MIMES.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Only JPEG, PNG, and WebP images are allowed'));
  }
};

const maxFiles = env.MAX_IMAGE_FILES ?? 1;
const maxFileSize = env.MAX_IMAGE_SIZE_BYTES;

// Allow a small amount of multipart framing overhead on top of the file limit
// so a request that is exactly at the file-size limit is not rejected early.
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/**
 * Reject requests whose declared Content-Length already exceeds the configured
 * upload budget before any bytes are buffered into memory. Chunked requests
 * (no Content-Length) still fall through to Multer's own limits.
 */
export const enforceUploadContentLength = (
  req: any,
  res: any,
  next: (err?: any) => void,
) => {
  const header = req.headers?.['content-length'];
  if (header !== undefined) {
    const declared = Number(Array.isArray(header) ? header[0] : header);
    if (Number.isFinite(declared) && declared > 0) {
      const budget = maxFileSize * maxFiles + MULTIPART_OVERHEAD_BYTES;
      if (declared > budget) {
        const err: any = new Error('Uploaded file is too large');
        err.code = 'LIMIT_FILE_SIZE';
        err.status = 400;
        return next(err);
      }
    }
  }
  return next();
};

export const upload = multer({
  storage,
  fileFilter,
  // Bound the whole multipart request, not just the file: a client can
  // otherwise stream huge field values or thousands of parts into memory.
  limits: {
    fileSize: maxFileSize,
    files: maxFiles,
    fields: 10,
    parts: 12 + maxFiles,
    fieldSize: 16 * 1024,
    fieldNameSize: 128,
  },
});

const MULTER_ERROR_MESSAGES: Record<string, string> = {
  LIMIT_FILE_SIZE: 'Uploaded file is too large',
  LIMIT_FILE_COUNT: 'Too many files uploaded',
  LIMIT_FIELD_COUNT: 'Too many form fields',
  LIMIT_FIELD_KEY: 'Form field name is too long',
  LIMIT_FIELD_VALUE: 'Form field value is too large',
  LIMIT_PART_COUNT: 'Too many parts in upload',
  LIMIT_UNEXPECTED_FILE: 'Unexpected file field',
};

/**
 * Normalize Multer (and advisory fileFilter) errors into a safe 400 validation
 * error so malformed or oversized uploads never surface as a 500.
 */
export const handleUploadError = (
  err: any,
  _req: any,
  res: any,
  next: (err?: any) => void,
) => {
  if (!err) return next();

  const code = typeof err.code === 'string' ? err.code : undefined;
  if (code && MULTER_ERROR_MESSAGES[code]) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: MULTER_ERROR_MESSAGES[code],
    });
  }

  if (err instanceof multer.MulterError) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Invalid upload request',
    });
  }

  // Advisory MIME filter rejection (plain Error from fileFilter).
  if (err instanceof Error && /only jpeg, png, and webp/i.test(err.message)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Only JPEG, PNG, and WebP images are allowed',
    });
  }

  return next(err);
};