/**
 * Distributed tracing HTTP middleware.
 *
 * Extracts W3C trace context from incoming requests, creates a server-span
 * for the full HTTP request lifecycle, and injects trace context into outgoing
 * response headers so downstream services can continue the same trace.
 *
 * The span is ended on `res.finish` with the final HTTP status code attached.
 * All child spans created during the request (DB calls, RPC calls, cache ops)
 * inherit the trace context via AsyncLocalStorage in src/config/tracing.ts.
 */

import { type Request, type Response, type NextFunction } from 'express';
import { extractTraceContext, injectTraceContext, runWithTraceContext, startSpan, endSpan, SpanKind } from '../config/tracing.js';
import { structuredLog } from './logging.middleware.js';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TracedRequest extends Request {
  traceContext?: ReturnType<typeof extractTraceContext>;
  traceSpan?: ReturnType<typeof startSpan>;
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
}

// ── Paths that don't need a trace span ───────────────────────────────────────

const SKIP_PATHS = new Set(['/health', '/metrics', '/favicon.ico', '/api/v1/client-errors']);

const CORRELATION_HEADER = 'x-correlation-id';
const BOOKING_HEADER = 'x-booking-id';
const OPERATION_HEADER = 'x-operation-id';

/**
 * Attribute keys that must never be attached to spans or logs. Auth headers,
 * wallet secrets and payment payloads are excluded by name so that even if a
 * caller passes a raw request/headers object into span attributes, nothing
 * sensitive is recorded.
 */
const REDACTED_ATTRIBUTE_PATTERN = /(authorization|cookie|set-cookie|api[-_]?key|secret|password|passwd|token|wallet|mnemonic|private[-_]?key|seed|signature|payment|card|cvv|iban|account[-_]?number|payload)/i;

/**
 * Strip any sensitive keys from a flat attribute bag before it is recorded on
 * a span or emitted to structured logs.
 */
export function redactTraceAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (REDACTED_ATTRIBUTE_PATTERN.test(key)) continue;
    if (value === undefined) continue;
    safe[key] = value;
  }
  return safe;
}

/**
 * Sanitize a user-supplied correlation value before it is logged or echoed.
 * Only short, opaque identifier characters are allowed; anything else is
 * dropped so secrets or free-form user input never reach logs.
 */
export function sanitizeCorrelationValue(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

function readHeader(req: Request, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return sanitizeCorrelationValue(value);
}

export function tracingMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (SKIP_PATHS.has(req.path)) {
    next();
    return;
  }

  // ── 1. Extract or create trace context ────────────────────────────────────

  const incomingHeaders: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    incomingHeaders[key] = value;
  }

  const parentContext = extractTraceContext(incomingHeaders);

  const context: TraceContext = parentContext ?? {
    traceId: crypto.randomUUID(),
    spanId: crypto.randomUUID(),
    sampled: Math.random() < 0.1,
  };

  // ── 2. Open a server span ─────────────────────────────────────────────────

  const correlationId = readHeader(req, CORRELATION_HEADER) ?? context.traceId;
  const bookingId = readHeader(req, BOOKING_HEADER);
  const operationId = readHeader(req, OPERATION_HEADER);

  const span = startSpan(`${req.method} ${req.path}`, SpanKind.SERVER, redactTraceAttributes({
    'http.method': req.method,
    'http.route': req.path,
    'http.target': req.url,
    'http.scheme': req.protocol,
    'http.host': req.get('host') ?? '',
    'http.user_agent': req.get('user-agent') ?? '',
    'net.host.port': req.socket.localPort ?? 0,
    'net.peer.ip': req.ip ?? '',
    'correlation.id': correlationId,
    ...(bookingId ? { 'booking.id': bookingId } : {}),
    ...(operationId ? { 'operation.id': operationId } : {}),
  }));

  const tracedReq = req as TracedRequest;
  tracedReq.traceContext = context;
  tracedReq.traceSpan = span;
  tracedReq.correlationId = correlationId;
  tracedReq.bookingId = bookingId;
  tracedReq.operationId = operationId;

  // Propagate correlation identifiers as trace baggage so downstream
  // spans, logs and deferred work share the same operation context.
  const baggage: Record<string, string> = { 'correlation.id': correlationId };
  if (bookingId) baggage['booking.id'] = bookingId;
  if (operationId) baggage['operation.id'] = operationId;
  (context as { baggage?: Record<string, string> }).baggage = {
    ...((context as { baggage?: Record<string, string> }).baggage ?? {}),
    ...baggage,
  };

  // ── 3. Propagate trace context into the response headers ──────────────────
  //
  // Cast through `unknown` because Express types res.getHeaders() as
  // Record<string, number | string | readonly string[]> which is wider than
  // what injectTraceContext accepts; the values we write are always strings.

  injectTraceContext(context, res.getHeaders() as Record<string, string>);
  res.setHeader(CORRELATION_HEADER, correlationId);
  if (bookingId) res.setHeader(BOOKING_HEADER, bookingId);
  if (operationId) res.setHeader(OPERATION_HEADER, operationId);

  // ── 4. Run the rest of the request inside the trace context ───────────────

  runWithTraceContext(context, () => {
    res.on('finish', () => {
      if (span) {
        span.attributes['http.status_code'] = res.statusCode;

        if (res.statusCode >= 500) {
          endSpan(span, { code: 'error', message: `HTTP ${res.statusCode}` });
        } else {
          endSpan(span);
        }
      }
    });

    next();
  });
}

// ── Request-scoped trace context accessors ────────────────────────────────────

/** Returns the trace context attached to this request, if any. */
export function getRequestTraceContext(req: Request): TraceContext | undefined {
  return (req as TracedRequest).traceContext;
}

/** Returns just the traceId for quick log correlation. */
export function getRequestTraceId(req: Request): string | undefined {
  return (req as TracedRequest).traceContext?.traceId;
}

export function getRequestCorrelationId(req: Request): string | undefined {
  const traced = req as TracedRequest;
  return traced.correlationId ?? traced.traceContext?.traceId;
}

export function getRequestBookingId(req: Request): string | undefined {
  return (req as TracedRequest).bookingId;
}

export function getRequestOperationId(req: Request): string | undefined {
  return (req as TracedRequest).operationId;
}

/**
 * Build the correlation context that should be persisted with deferred work
 * (queue records, idempotency records, retry jobs) so workers can restore it.
 */
export function getRequestCorrelationContext(req: Request): {
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
  traceId?: string;
  spanId?: string;
} {
  const traced = req as TracedRequest;
  return {
    correlationId: getRequestCorrelationId(req),
    bookingId: traced.bookingId,
    operationId: traced.operationId,
    traceId: traced.traceContext?.traceId,
    spanId: traced.traceContext?.spanId,
  };
}

export function createChildSpanFromRequest(req: Request, name: string, kind: SpanKind = 'internal', attributes?: Record<string, unknown>) {
  const traceContext = getRequestTraceContext(req);
  if (traceContext) {
    const traced = req as TracedRequest;
    const correlationAttributes: Record<string, unknown> = redactTraceAttributes({
      'span.name': name,
      'span.kind': kind,
      'correlation.id': getRequestCorrelationId(req),
      ...(traced.bookingId ? { 'booking.id': traced.bookingId } : {}),
      ...(traced.operationId ? { 'operation.id': traced.operationId } : {}),
      ...(attributes ?? {}),
    });
    structuredLog('debug', 'child span created', correlationAttributes);
    return {
      traceId: traceContext.traceId,
      spanId: crypto.randomUUID(),
      parentSpanId: traceContext.spanId,
      sampled: traceContext.sampled,
      attributes: correlationAttributes,
    };
  }
  return undefined;
}

// ── Deferred work / worker context restoration ────────────────────────────────

export interface PersistedCorrelationContext {
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
  traceId?: string;
  spanId?: string;
  sampled?: boolean;
}

/**
 * Normalize a persisted correlation context (e.g. read back from a queue or
 * idempotency record) so untrusted stored values are sanitized before use.
 */
export function normalizeCorrelationContext(input: Partial<PersistedCorrelationContext> | undefined | null): PersistedCorrelationContext {
  if (!input) return {};
  return {
    correlationId: sanitizeCorrelationValue(input.correlationId),
    bookingId: sanitizeCorrelationValue(input.bookingId),
    operationId: sanitizeCorrelationValue(input.operationId),
    traceId: sanitizeCorrelationValue(input.traceId),
    spanId: sanitizeCorrelationValue(input.spanId),
    sampled: typeof input.sampled === 'boolean' ? input.sampled : undefined,
  };
}

const workerCorrelationStorage = new AsyncLocalStorage<PersistedCorrelationContext>();

/** Returns the correlation context active for the current worker execution. */
export function getWorkerCorrelationContext(): PersistedCorrelationContext | undefined {
  return workerCorrelationStorage.getStore();
}

/**
 * Restore trace and correlation context in a worker entry point (queue
 * consumer, retry job, scheduler) so logs and provider calls made during the
 * deferred work carry the originating operation identifiers.
 */
export function runWithCorrelationContext<T>(
  persisted: Partial<PersistedCorrelationContext> | undefined | null,
  fn: () => T,
): T {
  const normalized = normalizeCorrelationContext(persisted);
  const traceContext: TraceContext = {
    traceId: normalized.traceId ?? normalized.correlationId ?? crypto.randomUUID(),
    spanId: normalized.spanId ?? crypto.randomUUID(),
    sampled: normalized.sampled ?? false,
  };
  const baggage: Record<string, string> = {};
  if (normalized.correlationId) baggage['correlation.id'] = normalized.correlationId;
  if (normalized.bookingId) baggage['booking.id'] = normalized.bookingId;
  if (normalized.operationId) baggage['operation.id'] = normalized.operationId;
  (traceContext as { baggage?: Record<string, string> }).baggage = baggage;

  return workerCorrelationStorage.run(normalized, () =>
    runWithTraceContext(traceContext, fn),
  );
}

/**
 * Build a correlation context from the currently active request or worker
 * context. Useful when a worker enqueues follow-up work and must carry the
 * same identifiers forward.
 */
export function getActiveCorrelationContext(): PersistedCorrelationContext {
  const worker = workerCorrelationStorage.getStore();
  if (worker) return { ...worker };
  return {};
}
