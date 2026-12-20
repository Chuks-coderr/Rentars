import { randomUUID } from 'node:crypto';
import { type Request, type Response, type NextFunction } from 'express';
import { env } from '../config/env.js';
import { getRequestContext, runWithRequestContext } from '../services/logging.service.js';
import { redactLogFields, redactRequestHeaders } from '../utils/redact.js';

// ── Correlation header names ──────────────────────────────────────────────────

export const CORRELATION_HEADERS = {
  requestId: 'x-request-id',
  correlationId: 'x-correlation-id',
  bookingId: 'x-booking-id',
  operationId: 'x-operation-id',
} as const;

/**
 * Allowed shape for caller-supplied correlation identifiers.
 * Only URL-safe identifier characters are accepted; anything else (control
 * characters, whitespace, quotes, newlines, etc.) is rejected so that a
 * user-supplied header cannot inject fake log fields or break log parsing.
 */
const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Read a single header value as a trimmed, length-bounded, validated string.
 * Returns undefined for missing, non-string, empty, or unsafe values.
 */
function readHeader(req: Request, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  // Reject values that are not plain identifiers (prevents log injection and
  // unbounded growth of log lines from user-supplied headers).
  if (!SAFE_ID_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

// ── Log levels ────────────────────────────────────────────────────────────────

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function getConfiguredLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL ?? 'info').toLowerCase();
  if (raw in LEVEL_PRIORITY) return raw as LogLevel;
  return 'info';
}

// ── Structured logger ─────────────────────────────────────────────────────────

export interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  service?: string;
  environment?: string;
  requestId?: string;
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
  userId?: string;
  traceId?: string;
  spanId?: string;
  [key: string]: unknown;
}

/**
 * Well-known top-level schema keys that are safe to include verbatim.
 * Every other key on a LogEntry is treated as an "extra" and passed through
 * redactLogFields before serialisation so that a caller who accidentally
 * includes a request body, provider response, or auth object cannot leak
 * credentials into the log-aggregation pipeline.
 */
const SAFE_SCHEMA_KEYS = new Set([
  'level', 'message', 'timestamp', 'requestId', 'correlationId',
  'bookingId', 'operationId', 'userId', 'traceId', 'spanId',
  'service', 'environment',
  'method', 'path', 'status', 'durationMs', 'ip',
  'userAgent', 'route',
]);

/**
 * Emit a structured JSON log line.
 *
 * In development the line is pretty-printed; in production it is a single-line
 * JSON object suitable for Loki / CloudWatch / any structured log pipeline.
 *
 * The log is suppressed when its level falls below the configured LOG_LEVEL.
 *
 * Before serialisation any field that is not in SAFE_SCHEMA_KEYS is passed
 * through redactLogFields, ensuring credentials and PII in arbitrary extra
 * fields are stripped before they reach the log sink.
 */
export function structuredLog(entry: LogEntry): void {
  const configuredLevel = getConfiguredLevel();
  if (LEVEL_PRIORITY[entry.level] < LEVEL_PRIORITY[configuredLevel]) return;

  // Fall back to the AsyncLocalStorage-backed request context for any field
  // the caller didn't set explicitly.
  const context = getRequestContext();

  // Separate safe schema keys from arbitrary extras.
  const safeFields: Record<string, unknown> = {};
  const extraFields: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(entry)) {
    if (SAFE_SCHEMA_KEYS.has(k)) {
      safeFields[k] = v;
    } else {
      extraFields[k] = v;
    }
  }

  // Redact extras in-place before merging into the final log line.
  const redactedExtras = redactLogFields(extraFields) as Record<string, unknown>;

  const merged: LogEntry = {
    service: 'rentars-api',
    environment: env.NODE_ENV,
    ...safeFields,
    ...redactedExtras,
    requestId: entry.requestId ?? context?.requestId,
    correlationId: entry.correlationId ?? context?.correlationId,
    bookingId: entry.bookingId ?? context?.bookingId,
    operationId: entry.operationId ?? context?.operationId,
    userId: entry.userId ?? context?.userId,
  };

  // Drop undefined fields so the JSON payload stays clean.
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key];
  }

  const line =
    env.NODE_ENV === 'development'
      ? JSON.stringify(merged, null, 2)
      : JSON.stringify(merged);

  if (merged.level === 'error') {
    console.error(line);
  } else if (merged.level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

// ── Request-ID injection ──────────────────────────────────────────────────────

/**
 * Attach correlation identifiers to every incoming request so that all log
 * entries emitted during that request can be correlated in a dashboard.
 *
 * - `X-Request-Id` identifies the individual HTTP request. It is read from
 *   the header if the upstream proxy already set one; otherwise a fresh
 *   UUID v4 is generated.
 * - `X-Correlation-Id` identifies the end-to-end user-visible operation and
 *   is preserved across retries and restarts. It defaults to the request id.
 * - `X-Booking-Id` / `X-Operation-Id` are optional identifiers supplied by
 *   the caller (or an upstream service) to tie the request to a booking and
 *   a deferred operation.
 *
 * The final request id and correlation id are echoed back to the caller.
 */
export function requestIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const requestId = readHeader(req, CORRELATION_HEADERS.requestId) ?? randomUUID();
  const correlationId =
    readHeader(req, CORRELATION_HEADERS.correlationId) ?? requestId;
  // Booking and operation ids are optional, but when absent we still mint a
  // stable operation id so deferred work (retries, queue jobs) can be traced
  // back to this request even if the caller did not supply one.
  const bookingId = readHeader(req, CORRELATION_HEADERS.bookingId);
  const operationId =
    readHeader(req, CORRELATION_HEADERS.operationId) ?? randomUUID();

  // Attach to the request object for downstream middleware and controllers
  const typedReq = req as RequestWithId;
  typedReq.requestId = requestId;
  typedReq.correlationId = correlationId;
  typedReq.bookingId = bookingId;
  typedReq.operationId = operationId;

  // Echo back so the client can correlate responses and reuse the ids when
  // retrying or polling deferred work.
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Correlation-Id', correlationId);
  res.setHeader('X-Operation-Id', operationId);
  if (bookingId) {
    res.setHeader('X-Booking-Id', bookingId);
  }

  // Bind the correlation ids (and method/path) to the async context for the
  // rest of the request lifecycle, so any log call made further down the
  // stack — controllers, services, blockchain/Supabase calls — can pick it
  // up via `getRequestContext()` without `req` being passed around.
  runWithRequestContext(
    {
      requestId,
      correlationId,
      bookingId,
      operationId,
      method: req.method,
      path: req.path,
    },
    next,
  );
}

// ── Typed request extension ───────────────────────────────────────────────────

export interface RequestWithId extends Request {
  requestId?: string;
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
  userId?: string;
}

// ── HTTP request logging middleware ──────────────────────────────────────────

/**
 * Structured HTTP request/response logger.
 *
 * Emits one structured log entry per request on response finish containing:
 *   - ISO timestamp
 *   - Request-ID, correlation-ID, booking-ID and operation-ID for correlation
 *   - HTTP method, normalised path, status code, duration
 *   - Authenticated user-ID (if present on req.userId)
 *   - outcome: 'success' | 'client_error' | 'server_error'
 *
 * Auth headers, cookies, request bodies and query strings are never logged so
 * that tokens, wallet secrets and payment payloads cannot leak into logs.
 *
 * Paths matching SKIP_PATHS are not logged (e.g. /health, /metrics).
 */
const SKIP_PATHS = new Set(['/health', '/metrics', '/favicon.ico']);

export function requestLoggingMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (SKIP_PATHS.has(req.path)) {
    next();
    return;
  }

  const startMs = Date.now();
  const typedReq = req as RequestWithId;

  res.on('finish', () => {
    const duration = Date.now() - startMs;
    const level: LogLevel =
      res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

    // Redact request headers so Authorization / Cookie can never appear in
    // the access log even if they were forwarded by a misconfigured proxy.
    const safeHeaders = redactRequestHeaders(
      req.headers as Record<string, string | string[] | undefined>,
    );

    structuredLog({
      level,
      message: `${req.method} ${req.path} ${res.statusCode}`,
      timestamp: new Date().toISOString(),
      requestId: typedReq.requestId,
      correlationId: typedReq.correlationId,
      bookingId: typedReq.bookingId,
      operationId: typedReq.operationId,
      userId: typedReq.userId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: duration,
      // userAgent sourced from the already-redacted header map (safe field)
      userAgent: safeHeaders['user-agent'] as string | undefined,
      ip: req.ip,
      // Redacted header map is attached as an extra so it passes through
      // redactLogFields; auth/cookie headers are already stripped above.
      headers: safeHeaders,
    });
  });

  next();
}
