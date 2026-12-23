/**
 * Property moderation service (#979 supporting module).
 *
 * Backs the admin property moderation queue and the version-guarded bulk
 * moderation endpoint. Bulk actions are deliberately explicit:
 *   - the caller must enumerate every property id to touch,
 *   - each item carries the `version` the operator reviewed,
 *   - a stale version aborts that item only (no partial blind writes),
 *   - every applied action is written to the audit log.
 *
 * The service never deletes listings: `remove` maps to the suspended state so
 * the action stays reversible and booking/dispute history remains intact.
 */

import { supabase } from '@/config/supabase.js';
import { auditLogger } from './auditLogger.service.js';
import type { ServiceResponse } from './index.js';

export const MODERATION_ACTIONS = ['suspend', 'activate', 'remove'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export const MODERATION_STATES = ['pending_review', 'suspended', 'active'] as const;
export type ModerationState = (typeof MODERATION_STATES)[number];

const ACTION_TARGET_STATUS: Record<ModerationAction, string> = {
  suspend: 'suspended',
  activate: 'active',
  remove: 'suspended',
};

export interface ModerationQueueItem {
  id: string;
  title: string | null;
  status: string | null;
  owner_id: string | null;
  version: number | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface ModerationQueueResult {
  items: ModerationQueueItem[];
  total: number;
  page: number;
  limit: number;
}

export interface BulkModerationInput {
  action: ModerationAction;
  propertyIds: ReadonlyArray<string>;
  reason: string;
  expectedVersions: ReadonlyArray<{ id: string; version: number }>;
  actorId: string;
}

export interface BulkModerationItemResult {
  id: string;
  ok: boolean;
  reason?: string;
}

export interface BulkModerationResult {
  action: ModerationAction;
  applied: number;
  results: BulkModerationItemResult[];
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

/**
 * List properties awaiting moderation: anything not in the plain `active`
 * publishing state that an operator must either clear or confirm. Ordered
 * oldest-first so the queue drains fairly.
 */
export async function listModerationQueue(params: {
  page?: number;
  limit?: number;
}): Promise<ServiceResponse<ModerationQueueResult>> {
  const page = Math.max(1, Number(params.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(params.limit ?? 20)));
  const offset = (page - 1) * limit;

  const { data, error, count } = await supabase
    .from('properties')
    .select('id, title, status, owner_id, version, created_at, updated_at', { count: 'exact' })
    .in('status', ['pending_review', 'suspended', 'pending'])
    .order('updated_at', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) return { success: false, error: error.message };

  return {
    success: true,
    data: {
      items: (data ?? []) as ModerationQueueItem[],
      total: count ?? 0,
      page,
      limit,
    },
  };
}

/**
 * Apply one moderation action across an explicit set of listings with
 * optimistic version checks. Missing ids, invalid versions, and database
 * failures are reported per item; they never abort the remaining items.
 */
export async function bulkModerateProperties(
  input: BulkModerationInput,
): Promise<ServiceResponse<BulkModerationResult>> {
  if (!MODERATION_ACTIONS.includes(input.action)) {
    return { success: false, error: 'Unsupported moderation action' };
  }
  if (!input.reason || input.reason.trim().length < 10) {
    return { success: false, error: 'A reason of at least 10 characters is required' };
  }
  const ids = Array.from(new Set((input.propertyIds ?? []).filter(isUuid)));
  if (ids.length === 0) {
    return { success: false, error: 'At least one property id is required' };
  }
  if (ids.length > 200) {
    return { success: false, error: 'Bulk moderation is capped at 200 items per request' };
  }

  const expected = new Map(
    (input.expectedVersions ?? [])
      .filter((entry) => isUuid(entry.id) && Number.isFinite(entry.version))
      .map((entry) => [entry.id, Number(entry.version)]),
  );

  const targetStatus = ACTION_TARGET_STATUS[input.action];
  const results: BulkModerationItemResult[] = [];
  let applied = 0;

  const { data: current, error: fetchError } = await supabase
    .from('properties')
    .select('id, status, version')
    .in('id', ids);

  if (fetchError) return { success: false, error: fetchError.message };

  const byId = new Map(
    ((current ?? []) as Array<{ id: string; status: string | null; version: number | null }>).map(
      (row) => [row.id, row],
    ),
  );

  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      results.push({ id, ok: false, reason: 'not_found' });
      continue;
    }

    const expectedVersion = expected.get(id);
    if (expectedVersion === undefined) {
      results.push({ id, ok: false, reason: 'missing_expected_version' });
      continue;
    }
    if (row.version !== null && Number(row.version) !== expectedVersion) {
      results.push({ id, ok: false, reason: 'version_conflict' });
      continue;
    }

    const { error: updateError } = await supabase
      .from('properties')
      .update({ status: targetStatus })
      .eq('id', id);

    if (updateError) {
      results.push({ id, ok: false, reason: updateError.code ?? 'db_error' });
      continue;
    }

    applied += 1;
    results.push({ id, ok: true });

    await auditLogger.log({
      actorId: input.actorId,
      action: 'admin.property_bulk_moderate',
      resourceType: 'property',
      resourceId: id,
      meta: {
        action: input.action,
        reason: input.reason,
        previous_status: row.status ?? null,
        new_status: targetStatus,
        expected_version: expectedVersion,
      },
    });
  }

  return { success: true, data: { action: input.action, applied, results } };
}
