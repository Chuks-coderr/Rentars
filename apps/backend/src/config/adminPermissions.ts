/**
 * Admin operation permissions (Issue #1175 supporting module).
 *
 * Maps the coarse operation names used inside admin controllers to the
 * least-privilege scopes defined in `adminScopes.ts`. A controller-side
 * `enforceOperation` check is defense in depth behind the route-level
 * `requireScope` middleware: the same role→scope matrix decides both, so a
 * misconfigured route can never widen access.
 *
 * Role aliases: JWTs minted by the legacy issuer carry `administrator`
 * instead of `admin`; both are honoured and mapped to the full admin scope
 * set. Every other unknown role is denied by default.
 */

import { type AdminScope, roleHasScope } from './adminScopes.js';

export type AdminOperation =
  // Dashboard & analytics
  | 'dashboard:read'
  | 'analytics:read'
  | 'analytics:raw'
  // Users
  | 'users:read'
  | 'users:suspend'
  | 'users:restore'
  | 'users:change_role'
  // Properties / moderation
  | 'properties:read'
  | 'properties:suspend'
  | 'properties:activate'
  | 'properties:moderate_images'
  | 'moderation:queue_read'
  | 'moderation:bulk'
  // Bookings
  | 'bookings:read'
  | 'bookings:escrow_read'
  // Disputes (#1175)
  | 'disputes:read'
  | 'disputes:evidence'
  | 'disputes:resolve'
  | 'disputes:assign'
  | 'disputes:reopen'
  | 'disputes:retry_settlement'
  // Audit / rate limits / finance
  | 'audit:read'
  | 'ratelimits:read'
  | 'refunds:approve';

/** Operation → required scope. Single source of truth for controller checks. */
const OPERATION_SCOPES: Readonly<Record<AdminOperation, AdminScope>> = {
  'dashboard:read': 'admin:dashboard:read',
  'analytics:read': 'admin:analytics:read',
  'analytics:raw': 'admin:analytics:raw',

  'users:read': 'admin:users:read',
  'users:suspend': 'admin:users:suspend',
  'users:restore': 'admin:users:activate',
  'users:change_role': 'admin:users:role',

  'properties:read': 'admin:properties:read',
  'properties:suspend': 'admin:properties:suspend',
  'properties:activate': 'admin:properties:activate',
  'properties:moderate_images': 'admin:properties:moderate_images',
  'moderation:queue_read': 'admin:properties:read',
  'moderation:bulk': 'admin:properties:bulk_moderate',

  'bookings:read': 'admin:bookings:read',
  'bookings:escrow_read': 'admin:reconciliation:read',

  'disputes:read': 'admin:disputes:read',
  'disputes:evidence': 'admin:disputes:evidence',
  'disputes:resolve': 'admin:disputes:resolve',
  // Reviewer assignment, reopen and settlement retry are resolution-grade
  // dispute administration actions: same scope, same dual-approval gate.
  'disputes:assign': 'admin:disputes:resolve',
  'disputes:reopen': 'admin:disputes:resolve',
  'disputes:retry_settlement': 'admin:disputes:resolve',

  'audit:read': 'admin:audit:read',
  'ratelimits:read': 'admin:ratelimits:read',
  'refunds:approve': 'admin:refunds:approve',
};

/** Legacy JWT role claim equivalent to the canonical `admin` role. */
const ADMIN_ROLE_ALIASES = new Set(['admin', 'administrator']);

function normalizeRole(role?: string | null): string | null {
  if (!role) return null;
  const lowered = String(role).toLowerCase();
  if (ADMIN_ROLE_ALIASES.has(lowered)) return 'admin';
  return lowered;
}

/**
 * True when the actor's role holds the scope backing the operation.
 * Unknown operations and unknown roles are denied (fail closed).
 */
export function canPerform(role: string | null | undefined, operation: AdminOperation): boolean {
  const scope = OPERATION_SCOPES[operation];
  if (!scope) return false;
  const normalized = normalizeRole(role);
  if (!normalized) return false;
  return roleHasScope(normalized, scope);
}

/** Scope required by an operation, for audit entries on denial. */
export function scopeForOperation(operation: AdminOperation): AdminScope {
  return OPERATION_SCOPES[operation];
}
