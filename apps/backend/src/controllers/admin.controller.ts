import type { Request, Response } from 'express';
import { rateLimitStore } from '@/services/rateLimitStore.service.js';
import { setFeatured, clearFeatured, FEATURED_CAP } from '@/services/property.service.js';
import { getTopQueries, getZeroResultQueries, getDailySearchVolume } from '@/services/searchAnalytics.service.js';
import { auditLogger } from '@/services/auditLogger.service.js';
import { BookingService } from '@/services/booking.service.js';
import { supabase } from '@/config/supabase.js';
import type { AdminRequest } from '@/middleware/admin.middleware.js';
import { changeUserRole } from '@/services/roleAssignment.service.js';
import { ASSIGNABLE_ROLES } from '@/config/roleTransitions.js';
import type { RequestWithId } from '@/middleware/logging.middleware.js';
import {
  listModerationQueue as listModerationQueueService,
  bulkModerateProperties as bulkModeratePropertiesService,
  MODERATION_ACTIONS,
  MODERATION_STATES,
} from '@/services/propertyModeration.service.js';
import {
  assignDisputeReviewer,
  buildDisputeAdminListItem,
  DisputeDecisionError,
  getDisputeAdminTimeline,
  mapSettlementState,
  recordDisputeDecision,
  reopenDispute,
} from '@/services/disputeDecision.service.js';
import { z } from 'zod';
import {
  canPerform,
  type AdminOperation,
} from '@/config/adminPermissions.js';

function getRouteId(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value;
}

/**
 * Defense-in-depth permission gate applied inside controllers, after
 * authentication and before any sensitive data access or mutation.
 *
 * The route-level `requireScope`/admin middleware is the primary gate; this
 * re-check guarantees that even a misconfigured route cannot expose data or
 * mutate state for an actor whose role is not in the operation's policy.
 *
 * Returns `true` when the actor may proceed. When denied, a 403 response is
 * written and an audit entry is recorded with the request ID.
 */
async function enforceOperation(
  req: AdminRequest,
  res: Response,
  operation: AdminOperation,
): Promise<boolean> {
  const role = req.adminRole;
  if (canPerform(role, operation)) return true;

  const requestId = (req as RequestWithId).requestId;

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.permission_denied',
    resourceType: 'admin_operation',
    resourceId: operation,
    ip: req.ip,
    meta: { operation, role: role ?? null, request_id: requestId ?? null },
  });

  res.status(403).json({
    error: {
      code: 'FORBIDDEN',
      message: `Role '${role ?? 'unknown'}' is not permitted to perform '${operation}'.`,
      request_id: requestId ?? null,
    },
  });
  return false;
}

/** Server-side reason validation shared by user moderation actions. */
const moderationReasonSchema = z
  .string()
  .trim()
  .min(10, 'reason must be at least 10 characters')
  .max(2000, 'reason must be at most 2000 characters');

const userModerationBodySchema = z
  .object({
    reason: moderationReasonSchema,
    /** Operator confirmed the documented consequences in the UI. */
    confirmed: z.literal(true, {
      errorMap: () => ({ message: 'confirmed must be true to apply a moderation action' }),
    }),
  })
  .strict();

// ─── Featured listings ────────────────────────────────────────────────────────

/** Zod schema for the set-featured request body. */
const setFeaturedSchema = z.object({
  /**
   * ISO 8601 datetime until which the property is featured.
   * Must be a future timestamp.
   */
  featured_until: z
    .string()
    .datetime({ message: 'featured_until must be a valid ISO 8601 datetime string' }),

  /**
   * Optional ordering tiebreaker (higher = shown first among featured listings).
   * Defaults to 0.  Capped at 100 to keep the range sensible.
   */
  weight: z
    .number()
    .int()
    .min(0)
    .max(100)
    .default(0),
});

/**
 * PUT /api/v1/admin/properties/:id/featured
 *
 * Mark a property as featured for a given time window.
 *
 * Body:
 *   featured_until  — ISO 8601 datetime (required, must be future)
 *   weight          — integer 0–100, ordering tiebreaker (optional, default 0)
 *
 * Response: the updated property row.
 */
export async function setFeaturedHandler(req: Request, res: Response): Promise<void> {
  const propertyId = getRouteId(req.params.id);
  if (!propertyId) {
    res.status(400).json({ error: 'Property ID is required' });
    return;
  }

  const parsed = setFeaturedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid request body',
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const { featured_until, weight } = parsed.data;

  const result = await setFeatured(propertyId, featured_until, weight);
  if (!result.success) {
    // setFeatured returns a user-readable error for bad inputs (past date, not found)
    const status = result.error?.includes('required')
      ? 400
      : result.error?.includes('future')
        ? 422
        : 400;
    res.status(status).json({ error: result.error });
    return;
  }

  // Audit the promotion change so admin actions are traceable.
  const adminId = (req as AdminRequest).adminId;
  await auditLogger
    .log({
      actorId: adminId,
      action: 'admin.featured_set',
      resourceType: 'property',
      resourceId: propertyId,
      meta: {
        featured_until,
        weight,
        featured_cap: FEATURED_CAP,
      },
    })
    .catch((err) => console.error('[setFeaturedHandler] audit log failed:', err));

  res.json({
    data: result.data,
    meta: {
      featured_cap: FEATURED_CAP,
      message: `Property will be featured until ${featured_until}.`,
    },
  });
}

/**
 * DELETE /api/v1/admin/properties/:id/featured
 *
 * Remove the featured status from a property immediately.
 * Sets featured_until to NULL and featured_weight to 0.
 *
 * Response: the updated property row.
 */
export async function clearFeaturedHandler(req: Request, res: Response): Promise<void> {
  const propertyId = getRouteId(req.params.id);
  if (!propertyId) {
    res.status(400).json({ error: 'Property ID is required' });
    return;
  }

  const result = await clearFeatured(propertyId);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  // Audit the removal so admin actions are traceable.
  const adminId = (req as AdminRequest).adminId;
  await auditLogger
    .log({
      actorId: adminId,
      action: 'admin.featured_clear',
      resourceType: 'property',
      resourceId: propertyId,
      meta: { reason: 'admin_clear' },
    })
    .catch((err) => console.error('[clearFeaturedHandler] audit log failed:', err));

  res.json({
    data: result.data,
    meta: { message: 'Featured status removed.' },
  });
}

// ─── Search analytics dashboard (privacy-safe, aggregate-only) ────────────────
//
// Privacy constraints (Issue #983 / Issue 088):
//   * Only aggregate responses are returned; no per-user or per-event rows.
//   * Cohorts smaller than MIN_AGGREGATION_COHORT are suppressed.
//   * Time windows are bounded to MAX_ANALYTICS_WINDOW_DAYS.
//   * Query parameters are validated against an allowlist; arbitrary filters
//     (e.g. user_id, ip, coordinates, full query strings) are rejected.
//   * Every analytics read is audited.
//
// Raw event data is NOT exposed here. It is only available through a
// documented elevated process (see docs/admin-runbooks.md — "Analytics Raw
// Data Access"), which requires a separate scope and dual approval.

/** Minimum cohort size before an aggregate bucket is reported. */
export const MIN_AGGREGATION_COHORT = 10;

/** Maximum span of an analytics time window, in days. */
export const MAX_ANALYTICS_WINDOW_DAYS = 90;

/** Allowlisted query parameter keys for analytics endpoints. */
const ANALYTICS_ALLOWED_KEYS = new Set(['start_date', 'end_date', 'limit']);

/**
 * Reject any query parameter that is not on the analytics allowlist.
 * This prevents arbitrary filtering (e.g. by user, IP, or exact query string).
 */
function findDisallowedAnalyticsKeys(query: Request['query']): string[] {
  return Object.keys(query).filter((key) => !ANALYTICS_ALLOWED_KEYS.has(key));
}

/**
 * Validate that the requested window is within the approved bounds and that
 * end_date is strictly after start_date.
 * Returns an error message string, or null when the window is valid.
 */
function validateAnalyticsWindow(startDate: string, endDate: string): string | null {
  const start = new Date(startDate).getTime();
  const end = new Date(endDate).getTime();

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return 'start_date and end_date must be valid ISO 8601 datetimes';
  }
  if (end <= start) {
    return 'end_date must be after start_date';
  }

  const windowMs = end - start;
  const maxMs = MAX_ANALYTICS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  if (windowMs > maxMs) {
    return `Time window exceeds the maximum of ${MAX_ANALYTICS_WINDOW_DAYS} days`;
  }

  return null;
}

/**
 * Emit an audit log entry for an analytics read. Failures to write the audit
 * entry are logged but do not break the response (auditing is best-effort at
 * the handler layer; the audit service itself handles retries).
 */
async function auditAnalyticsRead(
  req: AdminRequest,
  view: string,
  meta: Record<string, unknown>,
): Promise<void> {
  try {
    await auditLogger.log({
      actorId: req.adminId,
      action: 'admin.analytics.read',
      resourceType: 'analytics',
      resourceId: view,
      ip: req.ip,
      meta: { view, ...meta },
    });
  } catch {
    // Swallow — analytics responses must not fail solely due to audit logging.
  }
}

const analyticsQuerySchema = z
  .object({
    start_date: z.string().datetime({ message: 'start_date must be a valid ISO 8601 datetime' }),
    end_date: z.string().datetime({ message: 'end_date must be a valid ISO 8601 datetime' }),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const analyticsVolumeQuerySchema = z
  .object({
    start_date: z.string().datetime({ message: 'start_date must be a valid ISO 8601 datetime' }),
    end_date: z.string().datetime({ message: 'end_date must be a valid ISO 8601 datetime' }),
  })
  .strict();

/**
 * GET /api/v1/admin/analytics/search/top-queries
 *
 * Returns the most frequently searched terms within a date range.
 * Aggregate-only; cohorts below MIN_AGGREGATION_COHORT are suppressed.
 *
 * Query params: start_date (ISO datetime), end_date (ISO datetime), limit (default 20, max 100)
 * Scope required: admin:analytics:read
 */
export async function getTopQueriesHandler(req: AdminRequest, res: Response): Promise<void> {
  const disallowed = findDisallowedAnalyticsKeys(req.query);
  if (disallowed.length > 0) {
    res.status(400).json({
      error: {
        code: 'DISALLOWED_FILTER',
        message: `Unsupported query parameters: ${disallowed.join(', ')}`,
      },
    });
    return;
  }

  const parsed = analyticsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsed.error.flatten().fieldErrors });
    return;
  }

  const { start_date, end_date, limit } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const result = await getTopQueries(start_date, end_date, limit);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  await auditAnalyticsRead(req, 'search.top_queries', { start_date, end_date, limit });

  res.json({
    data: result.data,
    meta: {
      start_date,
      end_date,
      limit,
      aggregation: {
        min_cohort: MIN_AGGREGATION_COHORT,
        suppressed_below_threshold: true,
      },
    },
  });
}

/**
 * GET /api/v1/admin/analytics/search/zero-results
 *
 * Returns the most frequently searched terms that yielded zero results.
 * Aggregate-only; cohorts below MIN_AGGREGATION_COHORT are suppressed.
 *
 * Query params: start_date (ISO datetime), end_date (ISO datetime), limit (default 20, max 100)
 * Scope required: admin:analytics:read
 */
export async function getZeroResultQueriesHandler(req: AdminRequest, res: Response): Promise<void> {
  const disallowed = findDisallowedAnalyticsKeys(req.query);
  if (disallowed.length > 0) {
    res.status(400).json({
      error: {
        code: 'DISALLOWED_FILTER',
        message: `Unsupported query parameters: ${disallowed.join(', ')}`,
      },
    });
    return;
  }

  const parsed = analyticsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsed.error.flatten().fieldErrors });
    return;
  }

  const { start_date, end_date, limit } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const result = await getZeroResultQueries(start_date, end_date, limit);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  await auditAnalyticsRead(req, 'search.zero_results', { start_date, end_date, limit });

  res.json({
    data: result.data,
    meta: {
      start_date,
      end_date,
      limit,
      aggregation: {
        min_cohort: MIN_AGGREGATION_COHORT,
        suppressed_below_threshold: true,
      },
    },
  });
}

/**
 * GET /api/v1/admin/analytics/search/volume
 *
 * Returns daily search volume within a date range.
 * Aggregate-only; days with volume below MIN_AGGREGATION_COHORT are suppressed.
 *
 * Query params: start_date (ISO datetime), end_date (ISO datetime)
 * Scope required: admin:analytics:read
 */
export async function getSearchVolumeHandler(req: AdminRequest, res: Response): Promise<void> {
  const disallowed = findDisallowedAnalyticsKeys(req.query);
  if (disallowed.length > 0) {
    res.status(400).json({
      error: {
        code: 'DISALLOWED_FILTER',
        message: `Unsupported query parameters: ${disallowed.join(', ')}`,
      },
    });
    return;
  }

  const parsed = analyticsVolumeQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid parameters', details: parsed.error.flatten().fieldErrors });
    return;
  }

  const { start_date, end_date } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const result = await getDailySearchVolume(start_date, end_date);
  if (!result.success) {
    res.status(500).json({ error: result.error });
    return;
  }

  await auditAnalyticsRead(req, 'search.volume', { start_date, end_date });

  res.json({
    data: result.data,
    meta: {
      start_date,
      end_date,
      aggregation: {
        min_cohort: MIN_AGGREGATION_COHORT,
        suppressed_below_threshold: true,
      },
    },
  });
}

// ─── Rate-limit summary ───────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/rate-limits
 *
 * Returns a summary of rate-limit rejections over a requested time window.
 * Requires admin authentication (handled by the route middleware).
 *
 * Query params:
 *   window  - time window in seconds (default 3600 = 1 hour; max 604800 = 7 days)
 *
 * Response shape:
 * {
 *   windowSeconds: number,
 *   since: ISO string,
 *   total: number,
 *   byRoute: [{ route, method, scope, count }]  // sorted by count desc
 * }
 */
export async function getRateLimitSummary(req: Request, res: Response): Promise<void> {
  const MAX_WINDOW = 60 * 60 * 24 * 7; // 7 days

  const rawWindow = req.query.window;
  let windowSeconds = 3600;

  if (rawWindow !== undefined) {
    const parsed = Number(rawWindow);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      res.status(400).json({ error: 'Query parameter "window" must be a positive integer (seconds).' });
      return;
    }
    windowSeconds = Math.min(parsed, MAX_WINDOW);
  }

  const summary = await rateLimitStore.getSummary(windowSeconds);

  res.json({
    ...summary,
    // Alerting hint: expose a threshold flag operators can wire to external alerting
    alert: summary.total > Number(process.env.RATE_LIMIT_ALERT_THRESHOLD || '100'),
  });
}

// ─── User management ──────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/users
 * List all users with role, status, join date. Supports pagination.
 */
export async function listUsers(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;

  const { data, error, count } = await supabase
    .from('users')
    .select('id, email, role, status, created_at, email_verified', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * GET /api/v1/admin/users/:id
 * User detail with booking history.
 */
export async function getUserDetail(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:read'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  const [userResult, bookingsResult] = await Promise.all([
    supabase
      .from('users')
      .select('id, email, role, status, created_at, email_verified')
      .eq('id', id)
      .single(),
    supabase
      .from('bookings')
      .select('id, property_id, status, check_in, check_out, total_price, created_at')
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .limit(20),
  ]);

  if (userResult.error || !userResult.data) {
    res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    return;
  }

  res.json({ data: { user: userResult.data, bookings: bookingsResult.data ?? [] } });
}

/**
 * POST /api/v1/admin/users/:id/suspend
 *
 * Suspends a user account. Effects (documented in docs/admin-runbooks.md):
 *   - login is blocked (status !== 'active')
 *   - new bookings and messages are rejected
 *   - existing bookings and payments are NOT cancelled or refunded
 *
 * Requires: users:suspend capability, a server-validated reason (>= 10 chars),
 * and explicit confirmation. Self-action is rejected.
 */
export async function suspendUser(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:suspend'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  if (req.adminId && req.adminId === id) {
    res.status(403).json({
      error: { code: 'SELF_ACTION_FORBIDDEN', message: 'Operators cannot suspend their own account.' },
    });
    return;
  }

  const parsed = userModerationBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  const { reason } = parsed.data;
  const requestId = (req as RequestWithId).requestId;

  const { data: target, error: fetchError } = await supabase
    .from('users')
    .select('id, role, status')
    .eq('id', id)
    .maybeSingle();

  if (fetchError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: fetchError.message } });
    return;
  }
  if (!target) {
    res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    return;
  }

  const targetRole = (target as { role: string }).role;
  if (targetRole === 'admin' && req.adminRole !== 'administrator') {
    res.status(403).json({
      error: { code: 'ROLE_FORBIDDEN', message: 'Only administrators may suspend admin accounts.' },
    });
    return;
  }

  const previousStatus = (target as { status: string }).status;
  if (previousStatus === 'suspended') {
    res.status(409).json({
      error: { code: 'ALREADY_SUSPENDED', message: 'User is already suspended.' },
    });
    return;
  }

  const { error } = await supabase
    .from('users')
    .update({ status: 'suspended' })
    .eq('id', id)
    .eq('status', previousStatus);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.user_suspend',
    resourceType: 'user',
    resourceId: id,
    ip: req.ip,
    meta: {
      reason,
      request_id: requestId ?? null,
      previous_status: previousStatus,
      new_status: 'suspended',
      reversible: true,
    },
  });

  res.json({
    message: 'User suspended.',
    previous_status: previousStatus,
    status: 'suspended',
    reversible: true,
  });
}

/**
 * POST /api/v1/admin/users/:id/activate
 *
 * Restores a suspended user to active status. Restoration follows policy:
 *   - only the account status is restored
 *   - bookings, messages, and payments are NOT retroactively changed
 *   - funds held in escrow are not released by this action
 *
 * Requires: users:restore capability, a server-validated reason, and
 * explicit confirmation. Self-action is rejected.
 */
export async function activateUser(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:restore'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  if (req.adminId && req.adminId === id) {
    res.status(403).json({
      error: { code: 'SELF_ACTION_FORBIDDEN', message: 'Operators cannot restore their own account.' },
    });
    return;
  }

  const parsed = userModerationBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors },
    });
    return;
  }

  const { reason } = parsed.data;
  const requestId = (req as RequestWithId).requestId;

  const { data: target, error: fetchError } = await supabase
    .from('users')
    .select('id, role, status')
    .eq('id', id)
    .maybeSingle();

  if (fetchError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: fetchError.message } });
    return;
  }
  if (!target) {
    res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    return;
  }

  const targetRole = (target as { role: string }).role;
  if (targetRole === 'admin' && req.adminRole !== 'administrator') {
    res.status(403).json({
      error: { code: 'ROLE_FORBIDDEN', message: 'Only administrators may restore admin accounts.' },
    });
    return;
  }

  const previousStatus = (target as { status: string }).status;
  if (previousStatus === 'active') {
    res.status(409).json({
      error: { code: 'ALREADY_ACTIVE', message: 'User is already active.' },
    });
    return;
  }

  const { error } = await supabase
    .from('users')
    .update({ status: 'active' })
    .eq('id', id)
    .eq('status', previousStatus);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.user_activate',
    resourceType: 'user',
    resourceId: id,
    ip: req.ip,
    meta: {
      reason,
      request_id: requestId ?? null,
      previous_status: previousStatus,
      new_status: 'active',
      funds_restored: false,
    },
  });

  res.json({
    message: 'User activated.',
    previous_status: previousStatus,
    status: 'active',
    funds_restored: false,
  });
}

// ─── Property management ──────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/properties
 * List all properties with status filter support.
 */
export async function listAdminProperties(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;
  const statusFilter = req.query.status as string | undefined;

  let query = supabase
    .from('properties')
    .select('id, title, status, owner_id, price_per_night, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (statusFilter) {
    query = query.eq('status', statusFilter);
  }

  const { data, error, count } = await query;

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * POST /api/v1/admin/properties/:id/suspend
 */
export async function suspendProperty(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:suspend'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Property ID is required' } });
    return;
  }

  const { error } = await supabase
    .from('properties')
    .update({ status: 'suspended' })
    .eq('id', id);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.property_suspend',
    resourceType: 'property',
    resourceId: id,
    ip: req.ip,
  });

  res.json({ message: 'Property suspended.' });
}

/**
 * POST /api/v1/admin/properties/:id/activate
 */
export async function activateProperty(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'properties:activate'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Property ID is required' } });
    return;
  }

  const { error } = await supabase
    .from('properties')
    .update({ status: 'active' })
    .eq('id', id);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.property_activate',
    resourceType: 'property',
    resourceId: id,
    ip: req.ip,
  });

  res.json({ message: 'Property activated.' });
}

// ─── Bookings (admin view) ────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/bookings
 * List all bookings with status filter support.
 */
export async function listAdminBookings(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'bookings:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;
  const statusFilter = req.query.status as string | undefined;

  let query = supabase
    .from('bookings')
    .select('id, property_id, user_id, status, check_in, check_out, total_price, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (statusFilter) {
    query = query.eq('status', statusFilter);
  }

  const { data, error, count } = await query;

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  res.json({ data, meta: { page, limit, total: count ?? 0 } });
}

/**
 * GET /api/v1/admin/bookings/:id/escrow-reconciliation
 *
 * Read-only reconciliation history for authorized operations staff.
 */
export async function getEscrowReconciliationHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'bookings:escrow_read'))) return;

  const parsedId = z.string().uuid().safeParse(req.params.id);
  if (!parsedId.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Booking ID must be a UUID' } });
    return;
  }

  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id, status, reconcile_attempts, last_reconcile_at, next_reconcile_at, last_reconcile_error')
    .eq('id', parsedId.data)
    .maybeSingle();
  if (bookingError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: bookingError.message } });
    return;
  }
  if (!booking) {
    res.status(404).json({ error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    return;
  }

  const { data: attempts, error: attemptsError } = await supabase
    .from('escrow_reconciliation_attempts')
    .select('id, attempt_number, provider_event_id, status, error_category, error_message, next_retry_at, created_at')
    .eq('booking_id', parsedId.data)
    .order('attempt_number', { ascending: false });
  if (attemptsError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: attemptsError.message } });
    return;
  }

  res.json({ booking, attempts: attempts ?? [] });
}

// ─── Dispute management (#1175) ──────────────────────────────────────────────
//
// Dispute administration is split into explicit, auditable steps:
//   assign reviewer → record decision (evidence + reasoning + payment
//   consequence) → settle (refund/release verified separately) → reopen on
//   failed settlement. A decision NEVER implies the money moved; the admin
//   list/timeline always shows decision and settlement state apart.

const assignDisputeReviewerSchema = z.object({
  reviewer_id: z.string().uuid('reviewer_id must be a valid UUID'),
});

const disputeDecisionSchema = z.object({
  outcome: z.enum(['refund_tenant', 'release_to_host', 'split']),
  resolution_note: z
    .string()
    .min(10, 'resolution_note must be at least 10 characters')
    .max(2000),
  payment_consequence: z.enum(['refund', 'release', 'split', 'none']).optional(),
  evidence_refs: z
    .array(z.string().uuid('evidence_refs entries must be UUIDs'))
    .max(50)
    .optional(),
});

const resolveDisputeAdminSchema = disputeDecisionSchema;

const reopenDisputeSchema = z.object({
  reason: z.string().min(10, 'reason must be at least 10 characters').max(2000),
});

/** Map DisputeDecisionError / service codes onto HTTP responses. */
function sendDisputeError(
  res: Response,
  failure: { error?: unknown; statusCode?: number; code?: string },
): void {
  const err = failure.error as DisputeDecisionError | string | undefined;
  const status =
    failure.statusCode
    ?? (err instanceof DisputeDecisionError ? err.statusCode : undefined)
    ?? 400;
  const code =
    failure.code
    ?? (err instanceof DisputeDecisionError ? err.code : undefined)
    ?? 'DISPUTE_ERROR';
  const message =
    err instanceof DisputeDecisionError || typeof err === 'string'
      ? String(err instanceof DisputeDecisionError ? err.message : err)
      : 'Dispute operation failed';

  res.status(status).json({ error: { code, message } });
}

/**
 * GET /api/v1/admin/disputes
 *
 * Lists disputes with their decision and settlement state reported separately,
 * so the console can always show "decision recorded" apart from "settlement
 * verified".
 */
export async function listDisputes(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:read'))) return;

  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const offset = (page - 1) * limit;

  // Open disputes = disputed bookings whose settlement has not been verified.
  const { data: bookings, error, count } = await supabase
    .from('bookings')
    .select(
      'id, property_id, user_id, status, dispute_status, check_in, check_out, total_price, created_at',
      { count: 'exact' },
    )
    .in('status', ['Disputed', 'Completed', 'Cancelled'])
    .in('dispute_status', ['raised', 'under_review', 'decision_recorded', 'settlement_failed'])
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  const rows = (bookings ?? []) as Array<{
    id: string;
    property_id: string | null;
    user_id: string | null;
    status: string | null;
    dispute_status: string | null;
    check_in: string | null;
    check_out: string | null;
    total_price: number | null;
    created_at: string | null;
  }>;

  const bookingIds = rows.map((row) => row.id);
  const [disputesResult, decisionsResult] = await Promise.all([
    bookingIds.length
      ? supabase
          .from('disputes')
          .select(
            'booking_id, status, assigned_reviewer_id, opened_at, under_review_at, decided_at, resolved_at',
          )
          .in('booking_id', bookingIds)
      : Promise.resolve({ data: [], error: null }),
    bookingIds.length
      ? supabase.from('dispute_decisions').select('*').in('booking_id', bookingIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (disputesResult.error || decisionsResult.error) {
    res.status(500).json({
      error: {
        code: 'DB_ERROR',
        message: disputesResult.error?.message ?? decisionsResult.error?.message ?? 'unknown',
      },
    });
    return;
  }

  const disputeByBooking = new Map(
    ((disputesResult.data ?? []) as Array<{
      booking_id: string;
      status: string | null;
      assigned_reviewer_id: string | null;
      opened_at: string | null;
      under_review_at: string | null;
      decided_at: string | null;
      resolved_at: string | null;
    }>).map((row) => [row.booking_id, row]),
  );
  const decisionByBooking = new Map(
    ((decisionsResult.data ?? []) as unknown as Array<{
      booking_id: string;
      reviewer_id: string;
      reviewer_role?: string | null;
      decision: string;
      reasoning?: string | null;
      evidence_refs?: string[] | null;
      payment_consequence?: string | null;
      settlement_status: string;
      settlement_reference?: string | null;
      settlement_error?: string | null;
      settled_at?: string | null;
      created_at: string;
    }>).map((row) => [row.booking_id, row]),
  );

  const data = rows.map((row) =>
    buildDisputeAdminListItem(
      row,
      (disputeByBooking.get(row.id) as Parameters<typeof buildDisputeAdminListItem>[1]) ?? null,
      (decisionByBooking.get(row.id) as Parameters<typeof buildDisputeAdminListItem>[2]) ?? null,
    ),
  );

  res.json({ data, meta: { page, limit, total: count ?? data.length } });
}

/**
 * GET /api/v1/admin/disputes/:id/timeline
 *
 * Full, auditable dispute dossier: assignment, decision (reviewer, reasoning,
 * evidence refs, payment consequence), append-only status timeline, and the
 * verified settlement state. Admin/moderator only.
 */
export async function getDisputeTimeline(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:read'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const result = await getDisputeAdminTimeline(id, { id: req.adminId, role: req.adminRole });
  if (!result.success) {
    sendDisputeError(res, result);
    return;
  }

  res.json({ data: result.data });
}

/**
 * GET /api/v1/admin/disputes/:id/evidence
 *
 * Evidence access is restricted to authorized administrators; every read is
 * audited by the service. Parties never receive raw evidence content.
 */
export async function getDisputeEvidence(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:evidence'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const result = await new BookingService().getDisputeEvidence(id, {
    id: req.adminId,
    role: req.adminRole,
  });
  if (!result.success) {
    res.status(result.statusCode ?? (result.error?.startsWith('Forbidden') ? 403 : 400)).json({
      error: { code: 'DISPUTE_EVIDENCE_FORBIDDEN', message: result.error },
    });
    return;
  }

  res.json({ data: result.data });
}

/**
 * POST /api/v1/admin/disputes/:id/assign
 *
 * Assigns the administrator responsible for investigating the dispute. Only
 * admins/moderators may assign, and only while no decision is recorded.
 */
export async function assignDisputeReviewerHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:assign'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const parsed = assignDisputeReviewerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const result = await assignDisputeReviewer(id, { id: req.adminId, role: req.adminRole }, parsed.data.reviewer_id);
  if (!result.success) {
    sendDisputeError(res, result);
    return;
  }

  res.json({ data: result.data });
}

/**
 * POST /api/v1/admin/disputes/:id/decision
 *
 * Records the dispute DECISION only: reviewer, outcome, reasoning, evidence
 * references and the intended payment consequence. No funds move here; the
 * settlement state stays pending until the refund/release path verifies it.
 */
export async function recordDisputeDecisionHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:resolve'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const parsed = disputeDecisionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const result = await recordDisputeDecision({
    bookingId: id,
    actor: { id: req.adminId, role: req.adminRole },
    outcome: parsed.data.outcome,
    reasoning: parsed.data.resolution_note,
    evidenceRefs: parsed.data.evidence_refs,
    paymentConsequence: parsed.data.payment_consequence,
  });
  if (!result.success) {
    sendDisputeError(res, result);
    return;
  }

  await auditLogger.log({
    actorId: req.adminId,
    action: 'dispute.decision_recorded',
    resourceType: 'dispute',
    resourceId: id,
    ip: req.ip,
    meta: {
      outcome: parsed.data.outcome,
      payment_consequence: parsed.data.payment_consequence ?? null,
      evidence_count: parsed.data.evidence_refs?.length ?? 0,
    },
  });

  res.json({
    data: result.data,
    meta: {
      settlement_state: mapSettlementState(
        (result.data as { settlement_status?: string } | null)?.settlement_status,
      ),
      message: 'Decision recorded. Financial settlement is tracked separately.',
    },
  });
}

/**
 * POST /api/v1/admin/disputes/:id/resolve
 *
 * Records the decision and then attempts settlement. The response reports the
 * decision and the settlement state separately: a `pending` or `failed`
 * settlement leaves the dispute open even though the decision stands.
 */
export async function resolveDispute(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:resolve'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const parsed = resolveDisputeAdminSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const result = await new BookingService().resolveDispute(
    id,
    { id: req.adminId, role: req.adminRole },
    {
      outcome: parsed.data.outcome,
      reasoning: parsed.data.resolution_note,
      evidenceRefs: parsed.data.evidence_refs,
      paymentConsequence: parsed.data.payment_consequence,
    },
  );
  if (!result.success) {
    res.status(result.statusCode ?? (result.error?.startsWith('Forbidden') ? 403 : 409)).json({
      error: { code: result.code ?? 'DISPUTE_RESOLUTION_FAILED', message: result.error },
    });
    return;
  }

  res.json({ data: result.data });
}

/**
 * POST /api/v1/admin/disputes/:id/reopen
 *
 * Reopens a dispute whose settlement was not verified (failed or still
 * pending). The recorded decision is preserved for audit; the dispute returns
 * to review so a corrected decision can follow once settlement is fixed.
 */
export async function reopenDisputeHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'disputes:reopen'))) return;

  const id = getRouteId(req.params.id);
  if (!id) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Dispute ID is required' } });
    return;
  }

  const parsed = reopenDisputeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const result = await reopenDispute(id, { id: req.adminId, role: req.adminRole }, parsed.data.reason);
  if (!result.success) {
    sendDisputeError(res, result);
    return;
  }

  res.json({ data: result.data });
}

// ─── Property moderation queue / bulk actions (#979) ─────────────────────────

/**
 * GET /api/v1/admin/properties/moderation-queue
 */
export async function listPropertyModerationQueue(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'moderation:queue_read'))) return;

  const result = await listModerationQueueService({
    page: Number(req.query.page ?? 1),
    limit: Number(req.query.limit ?? 20),
  });
  if (!result.success) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: result.error } });
    return;
  }

  res.json({ data: result.data.items, meta: result.data });
}

/**
 * POST /api/v1/admin/properties/bulk-moderate
 *
 * Version-guarded bulk moderation. Every item is explicit and carries the
 * version the operator reviewed; stale versions fail per item only.
 */
export async function bulkModerateProperties(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'moderation:bulk'))) return;

  const schema = z
    .object({
      action: z.enum(MODERATION_ACTIONS),
      property_ids: z.array(z.string().uuid()).min(1).max(200),
      reason: z.string().min(10).max(2000),
      expected_versions: z
        .array(z.object({ id: z.string().uuid(), version: z.number().int().nonnegative() }))
        .min(1)
        .max(200),
    })
    .strict();

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const result = await bulkModeratePropertiesService({
    action: parsed.data.action,
    propertyIds: parsed.data.property_ids,
    reason: parsed.data.reason,
    expectedVersions: parsed.data.expected_versions,
    actorId: req.adminId,
  });
  if (!result.success) {
    res.status(422).json({ error: { code: 'BULK_MODERATION_REJECTED', message: result.error } });
    return;
  }

  res.json({ data: result.data });
}

// ─── Raw analytics access (ELEVATED, documented process only) ─────────────────

const rawAnalyticsQuerySchema = z
  .object({
    start_date: z.string().datetime({ message: 'start_date must be a valid ISO 8601 datetime' }),
    end_date: z.string().datetime({ message: 'end_date must be a valid ISO 8601 datetime' }),
    limit: z.coerce.number().int().min(1).max(1000).default(100),
    purpose: z.string().min(10, 'purpose must document why raw access is needed').max(500),
  })
  .strict();

/**
 * GET /api/v1/admin/analytics/raw
 *
 * The only route that returns per-event analytics rows. Requires the elevated
 * raw scope (dual approval enforced by middleware), a documented purpose, and
 * a bounded time window. Every access is audited with its stated purpose.
 */
export async function getRawAnalyticsHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'analytics:raw'))) return;

  const parsed = rawAnalyticsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { start_date, end_date, limit, purpose } = parsed.data;

  const windowError = validateAnalyticsWindow(start_date, end_date);
  if (windowError) {
    res.status(400).json({ error: { code: 'INVALID_WINDOW', message: windowError } });
    return;
  }

  const { data, error, count } = await supabase
    .from('search_analytics')
    .select('id, query, results_count, created_at', { count: 'exact' })
    .gte('created_at', start_date)
    .lte('created_at', end_date)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: error.message } });
    return;
  }

  await auditAnalyticsRead(req, 'search.raw', {
    start_date,
    end_date,
    limit,
    purpose,
    rows: count ?? 0,
  });

  res.json({
    data,
    meta: {
      start_date,
      end_date,
      limit,
      purpose,
      notice: 'Raw event access is audited. Cohort suppression does not apply to this elevated view.',
    },
  });
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/dashboard
 * Aggregate stats + recent security events.
 */
export async function getDashboard(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'dashboard:read'))) return;

  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const [usersResult, propertiesResult, bookingsThisWeekResult, disputesResult, recentAuditResult] =
    await Promise.all([
      supabase.from('users').select('id', { count: 'exact', head: true }),
      supabase.from('properties').select('id', { count: 'exact', head: true }).eq('status', 'active'),
      supabase
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', weekAgo),
      supabase
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'disputed'),
      supabase
        .from('audit_logs')
        .select('id, timestamp, actor_id, action, resource_type, resource_id, ip')
        .order('timestamp', { ascending: false })
        .limit(10),
    ]);

  res.json({
    data: {
      totalUsers: usersResult.count ?? 0,
      activeListings: propertiesResult.count ?? 0,
      bookingsThisWeek: bookingsThisWeekResult.count ?? 0,
      openDisputes: disputesResult.count ?? 0,
      recentSecurityEvents: recentAuditResult.data ?? [],
    },
  });
}

// ─── Audit log handler ────────────────────────────────────────────────────────

import { listAuditLogs } from '@/services/auditLog.service.js';

/**
 * GET /api/v1/admin/audit-logs
 *
 * Returns paginated audit log entries. Supports optional filters:
 *   actorId, action, targetType, targetId, limit (default 50, max 200)
 *
 * Scope required: admin:audit:read
 */
export async function getAuditLogsHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'audit:read'))) return;

  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));

  const actorId = typeof req.query.actorId === 'string' ? req.query.actorId : undefined;
  if (actorId !== undefined && !z.string().uuid().safeParse(actorId).success) {
    res.status(400).json({
      error: { code: 'VALIDATION_ERROR', details: { actorId: ['actorId must be a valid UUID'] } },
    });
    return;
  }

  const filters = {
    actorId,
    action: typeof req.query.action === 'string' ? req.query.action : undefined,
    targetType: typeof req.query.targetType === 'string' ? req.query.targetType : undefined,
    targetId: typeof req.query.targetId === 'string' ? req.query.targetId : undefined,
    limit,
  };

  const result = await listAuditLogs(filters);
  if (!result.success) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: result.error } });
    return;
  }

  res.json({ data: result.data, meta: { limit } });
}

// ─── Refund approval ─────────────────────────────────────────────────────────

const approveRefundSchema = z.object({
  booking_id: z.string().uuid('booking_id must be a valid UUID'),
  refund_amount: z.number().positive('refund_amount must be positive'),
  reason: z.string().min(10, 'reason must be at least 10 characters').max(2000),
});

/**
 * POST /api/v1/admin/refunds/approve
 *
 * Approves a manual refund for a booking.  This is a HIGH-RISK financial
 * action: the X-Approval-Actor header (dual approval) is enforced by the
 * requireScope middleware before this handler is reached.
 *
 * Scope required: admin:refunds:approve (admin, finance)
 * Dual approval:  X-Approval-Actor header required
 *
 * See: docs/admin-runbooks.md — "Manual Refund Approval" runbook
 */
export async function approveRefundHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'refunds:approve'))) return;

  const parsed = approveRefundSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten().fieldErrors } });
    return;
  }

  const { booking_id, refund_amount, reason } = parsed.data;
  const approvalActorId = (req as AdminRequest & { approvalActorId?: string }).approvalActorId;

  // Verify booking exists and is in a refundable state
  const { data: booking, error: fetchError } = await supabase
    .from('bookings')
    .select('id, status, total_price, tenant_id, escrow_id')
    .eq('id', booking_id)
    .single();

  if (fetchError || !booking) {
    res.status(404).json({ error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found.' } });
    return;
  }

  const allowedStatuses = ['Confirmed', 'Completed', 'Disputed', 'dispute_resolved'];
  if (!allowedStatuses.includes((booking as { status: string }).status)) {
    res.status(422).json({
      error: {
        code: 'INVALID_STATUS',
        message: `Cannot approve refund for booking in '${(booking as { status: string }).status}' status.`,
      },
    });
    return;
  }

  const totalPrice = (booking as { total_price: number }).total_price;
  if (refund_amount > totalPrice) {
    res.status(422).json({
      error: {
        code: 'REFUND_EXCEEDS_TOTAL',
        message: `Refund amount (${refund_amount}) exceeds booking total (${totalPrice}).`,
      },
    });
    return;
  }

  // Record refund approval in audit log with both actors
  await auditLogger.log({
    actorId: req.adminId,
    action: 'admin.refund_approve',
    resourceType: 'payment',
    resourceId: booking_id,
    ip: req.ip,
    meta: {
      booking_id,
      refund_amount,
      reason,
      approval_actor: approvalActorId,
      dual_approval: true,
      action: 'manual_refund_approved',
    },
  });

  // Update the booking with refund metadata
  const { error: updateError } = await supabase
    .from('bookings')
    .update({
      refund_amount,
      refund_tier: 'admin_approved',
      refund_policy_pct: refund_amount / totalPrice,
    })
    .eq('id', booking_id);

  if (updateError) {
    res.status(500).json({ error: { code: 'DB_ERROR', message: updateError.message } });
    return;
  }

  res.json({
    message: 'Refund approved.',
    booking_id,
    refund_amount,
    approved_by: req.adminId,
    co_approved_by: approvalActorId,
  });
}

// ─── Role assignment (#916) ───────────────────────────────────────────────────

const changeRoleBodySchema = z
  .object({ role: z.enum(ASSIGNABLE_ROLES) })
  .strict();

/**
 * PATCH /api/v1/admin/users/:id/role
 * Body: { role } only. Any other field is rejected (strict), so a forged
 * `admin` flag or `actorRole` in the body cannot influence authority.
 */
export async function changeUserRoleHandler(req: AdminRequest, res: Response): Promise<void> {
  if (!(await enforceOperation(req, res, 'users:change_role'))) return;

  const id = getRouteId(req.params.id);
  if (!id || !req.adminId) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'User ID is required' } });
    return;
  }

  if (req.adminId === id) {
    res.status(403).json({
      error: { code: 'SELF_ACTION_FORBIDDEN', message: 'Operators cannot change their own role.' },
    });
    return;
  }

  const parsed = changeRoleBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(422).json({