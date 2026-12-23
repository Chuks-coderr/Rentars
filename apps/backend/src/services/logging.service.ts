import { AsyncLocalStorage } from 'node:async_hooks';
import { supabase } from '@/config/supabase.js';
import { redactLogFields } from '@/utils/redact.js';

// ─── Request correlation context ──────────────────────────────────────────────

/**
 * Per-request context propagated via AsyncLocalStorage so that any log call
 * made during a request's async call chain (controllers, services, blockchain
 * calls, Supabase queries) can be tagged with the same correlation id without
 * threading `req` through every function signature.
 */
export interface RequestLogContext {
  requestId: string;
  method?: string;
  path?: string;
  userId?: string;
  /** Business identifiers carried through the request for support correlation. */
  bookingId?: string;
  operationId?: string;
  /** Correlation id that survives retries/restarts (defaults to requestId). */
  correlationId?: string;
}

const requestContextStorage = new AsyncLocalStorage<RequestLogContext>();

/**
 * Run `callback` with `context` bound to the current async execution chain.
 * Called once per request by `requestIdMiddleware`.
 */
export function runWithRequestContext<T>(
  context: RequestLogContext,
  callback: () => T,
): T {
  return requestContextStorage.run(context, callback);
}

/** Returns the correlation context for the in-flight request, if any. */
export function getRequestContext(): RequestLogContext | undefined {
  return requestContextStorage.getStore();
}

/**
 * Attach the authenticated user id to the current request context once auth
 * middleware resolves it, so subsequent log calls in the same request include it.
 */
export function setRequestContextUserId(userId: string): void {
  const store = requestContextStorage.getStore();
  if (store) store.userId = userId;
}

/**
 * Attach business identifiers (booking/operation/correlation) to the current
 * request context so downstream logs and deferred work can be correlated.
 */
export function setRequestContextIdentifiers(ids: {
  bookingId?: string;
  operationId?: string;
  correlationId?: string;
}): void {
  const store = requestContextStorage.getStore();
  if (!store) return;
  if (ids.bookingId) store.bookingId = ids.bookingId;
  if (ids.operationId) store.operationId = ids.operationId;
  if (ids.correlationId) store.correlationId = ids.correlationId;
}

/**
 * Serializable correlation identifiers persisted alongside deferred work
 * (queue records, retry rows, sync jobs) so a worker can restore context
 * after a retry or a process restart.
 */
export interface PersistedCorrelationContext {
  requestId?: string;
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
  userId?: string;
  method?: string;
  path?: string;
}

/**
 * Snapshot the current correlation context into a plain, JSON-safe object
 * suitable for persistence on a queue record or retry entry.
 */
export function serializeRequestContext(
  overrides?: Partial<PersistedCorrelationContext>,
): PersistedCorrelationContext {
  const store = getRequestContext();
  const merged: PersistedCorrelationContext = {
    requestId: overrides?.requestId ?? store?.requestId,
    correlationId:
      overrides?.correlationId ?? store?.correlationId ?? store?.requestId,
    bookingId: overrides?.bookingId ?? store?.bookingId,
    operationId: overrides?.operationId ?? store?.operationId,
    userId: overrides?.userId ?? store?.userId,
    method: overrides?.method ?? store?.method,
    path: overrides?.path ?? store?.path,
  };
  // Drop undefined keys so persisted records stay compact and deterministic.
  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== undefined),
  ) as PersistedCorrelationContext;
}

/**
 * Build a RequestLogContext from a persisted correlation record. Falls back to
 * a generated correlation id when the record predates correlation support so
 * worker logs are always correlatable.
 */
export function restoreRequestContext(
  persisted: PersistedCorrelationContext | null | undefined,
  fallback?: { requestId?: string; correlationId?: string },
): RequestLogContext {
  const requestId =
    persisted?.requestId ?? fallback?.requestId ?? persisted?.correlationId ?? fallback?.correlationId ?? 'unknown';
  const correlationId =
    persisted?.correlationId ?? fallback?.correlationId ?? requestId;
  return {
    requestId,
    correlationId,
    bookingId: persisted?.bookingId,
    operationId: persisted?.operationId,
    userId: persisted?.userId,
    method: persisted?.method,
    path: persisted?.path,
  };
}

/**
 * Run a deferred/worker callback inside a correlation context restored from a
 * persisted record. Use this in queue consumers, retry handlers, and sync jobs
 * so every log line emitted by the callback carries the originating
 * request/booking/operation identifiers.
 */
export function runWithRestoredContext<T>(
  persisted: PersistedCorrelationContext | null | undefined,
  callback: () => T,
  fallback?: { requestId?: string; correlationId?: string },
): T {
  return runWithRequestContext(
    restoreRequestContext(persisted, fallback),
    callback,
  );
}

/**
 * Merge correlation identifiers into an outgoing record (queue payload, retry
 * row, provider request metadata) without clobbering values already present.
 */
export function withCorrelationIds<T extends Record<string, unknown>>(
  record: T,
  overrides?: Partial<PersistedCorrelationContext>,
): T & PersistedCorrelationContext {
  const snapshot = serializeRequestContext(overrides);
  const out: Record<string, unknown> = { ...record };
  for (const [key, value] of Object.entries(snapshot)) {
    if (out[key] === undefined || out[key] === null) {
      out[key] = value;
    }
  }
  return out as T & PersistedCorrelationContext;
}

/**
 * Extract correlation identifiers from an arbitrary record (e.g. a queue
 * message or provider response) for restoring context in a worker.
 */
export function extractCorrelationIds(
  record: Record<string, unknown> | null | undefined,
): PersistedCorrelationContext {
  if (!record) return {};
  const pick = (key: string): string | undefined => {
    const value = record[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const out: PersistedCorrelationContext = {
    requestId: pick('requestId') ?? pick('request_id'),
    correlationId: pick('correlationId') ?? pick('correlation_id'),
    bookingId: pick('bookingId') ?? pick('booking_id'),
    operationId: pick('operationId') ?? pick('operation_id'),
    userId: pick('userId') ?? pick('user_id'),
    method: pick('method'),
    path: pick('path'),
  };
  return Object.fromEntries(
    Object.entries(out).filter(([, value]) => value !== undefined),
  ) as PersistedCorrelationContext;
}

// ─── Redaction ────────────────────────────────────────────────────────────────

const REDACTED = '[REDACTED]';

/** Keys whose values must never be logged (auth headers, wallet/payment secrets). */
const SENSITIVE_KEY_PATTERN =
  /(authorization|auth|token|jwt|bearer|secret|private[_-]?key|mnemonic|seed|password|passwd|signature|api[_-]?key|card[_-]?number|cvv|cvc|pan|wallet[_-]?secret)/i;

/** Keys that indicate a full payment payload which should be summarised, not logged. */
const PAYMENT_PAYLOAD_KEY_PATTERN = /(payment|payload|raw[_-]?body|card|billing)/i;

const MAX_DEPTH = 6;

/** Header names that must never be logged regardless of nesting. */
const SENSITIVE_HEADER_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-wallet-secret)$/i;

/** String values that look like bearer tokens or JWTs, even under a benign key. */
const SENSITIVE_VALUE_PATTERN =
  /^(bearer\s+\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > MAX_DEPTH) return '[TRUNCATED]';

  if (typeof value === 'string') {
    return SENSITIVE_VALUE_PATTERN.test(value.trim()) ? REDACTED : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_HEADER_PATTERN.test(key)) {
        out[key] = REDACTED;
      } else if (PAYMENT_PAYLOAD_KEY_PATTERN.test(key) && val && typeof val === 'object') {
        // Never log full payment payloads — record only that one was present.
        out[key] = '[PAYMENT_PAYLOAD_REDACTED]';
      } else {
        out[key] = redactValue(val, depth + 1);
      }
    }
    return out;
  }

  return value;
}

/**
 * Strip auth headers, wallet secrets, and full payment payloads from an object
 * before it is written to logs or persisted. Returns a shallow-safe copy.
 */
export function redactForLogging<T extends Record<string, unknown>>(input: T): Record<string, unknown> {
  return redactValue(input) as Record<string, unknown>;
}

/**
 * Correlation fields attached to every structured log line. Values are
 * non-secret identifiers only; user-supplied strings are redacted first.
 */
export function getCorrelationFields(
  context: RequestLogContext | undefined = getRequestContext(),
): {
  requestId?: string;
  correlationId?: string;
  bookingId?: string;
  operationId?: string;
} {
  if (!context) return {};
  const safe = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const redacted = redactValue(value);
    return typeof redacted === 'string' ? redacted : undefined;
  };
  return {
    requestId: safe(context.requestId),
    correlationId: safe(context.correlationId ?? context.requestId),
    bookingId: safe(context.bookingId),
    operationId: safe(context.operationId),
  };
}

/**
 * Emit a structured log line with correlation fields and redaction applied.
 * All sinks (console, DB) receive only redacted data.
 */
export function emitStructuredLog(
  level: 'info' | 'warn' | 'error',
  scope: string,
  message: string,
  fields?: Record<string, unknown>,
): void {
  const context = getRequestContext();
  const safeFields = fields ? redactForLogging(fields) : {};
  const entry = {
    ...safeFields,
    ...getCorrelationFields(context),
    method: context?.method,
    path: context?.path,
    userId: context?.userId,
    timestamp: new Date().toISOString(),
  };
  const line = `[${scope}] ${message}`;
  const payload = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line, payload);
  } else if (level === 'warn') {
    console.warn(line, payload);
  } else {
    console.log(line, payload);
  }
}

export interface BlockchainOperationLog {
  operation: string;
  userId?: string;
  bookingId?: string;
  propertyId?: string;
  txHash?: string;
  escrowId?: string;
  error?: string;
  [key: string]: unknown;
}

class LoggingService {
  async logBlockchainOperation(
    operation: string,
    input: Record<string, unknown>,
    result?: Record<string, unknown>,
    error?: string,
  ): Promise<void> {
    const context = getRequestContext();

    const bookingId =
      (input.bookingId as string | undefined) ?? context?.bookingId;
    const operationId =
      (input.operationId as string | undefined) ?? context?.operationId;
    const correlationId = context?.correlationId ?? context?.requestId;

    const safeInput = redactForLogging(input);
    const safeResult = result ? redactForLogging(result) : undefined;

    try {
      const { error: dbError } = await supabase
        .from('blockchain_logs')
        .insert({
          operation,
          input_json: safeInput,
          result_json: safeResult || null,
          error_message: error || null,
          request_id: context?.requestId ?? null,
          correlation_id: correlationId ?? null,
          booking_id: bookingId ?? null,
          operation_id: operationId ?? null,
        });

      if (dbError) {
        console.error(`Failed to log blockchain operation ${operation}:`, dbError);
      }
    } catch (err) {
      console.error(`Error logging blockchain operation ${operation}:`, err);
    }

    const { error: errorMsg, ...rest } = { error, ...safeInput };
    const entry = {
      ...rest,
      ...getCorrelationFields(context),
      requestId: context?.requestId,
      correlationId,
      bookingId,
      operationId,
      method: context?.method,
      path: context?.path,
      userId: context?.userId,
    };
    if (error) {
      console.error(`[Blockchain:${operation}] ERROR:`, errorMsg, JSON.stringify(entry));
    } else {
      console.log(`[Blockchain:${operation}]`, JSON.stringify(entry));
    }
  }
}

export const loggingService = new LoggingService();

// ─── Security event logger ────────────────────────────────────────────────────

type SecurityEvent =
  | 'login_success'
  | 'login_failure'
  | 'logout'
  | 'register_success'
  | 'token_revoked'
  | 'unauthorized_access'
  | 'rate_limit_exceeded';

class SecurityLogger {
  async logAuthEvent(
    event: SecurityEvent,
    userId?: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    const context = getRequestContext();

    // Redact meta before spreading so provider responses, request bodies, or
    // token values passed as debug metadata cannot reach the log sink.
    const safeMeta = meta
      ? (redactLogFields(meta) as Record<string, unknown>)
      : undefined;

    const entry = {
      event,
      userId: userId ?? context?.userId,
      ...getCorrelationFields(context),
      requestId: context?.requestId,
      method: context?.method,
      path: context?.path,
      timestamp: new Date().toISOString(),
      ...safeMeta,
    };

    // Console output always
    if (event === 'login_failure' || event === 'unauthorized_access') {
      console.warn(`[Security:${event}]`, JSON.stringify(entry));
    } else {
      console.log(`[Security:${event}]`, JSON.stringify(entry));
    }

    // Persist to Supabase (best-effort) — only redacted metadata is stored.
    try {
      await supabase.from('security_logs').insert({
        event,
        user_id: userId || null,
        meta_json: safeMeta || null,
        request_id: context?.requestId ?? null,
        correlation_id: context?.correlationId ?? context?.requestId ?? null,
      });
    } catch {
      // non-fatal — DB table may not exist yet
    }
  }
}

export const securityLogger = new SecurityLogger();
