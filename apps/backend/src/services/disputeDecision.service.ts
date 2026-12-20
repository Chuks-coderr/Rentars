/**
 * Dispute decision administration (Issue #1175).
 *
 * Owns everything an administrator does to a dispute *around* the money:
 *   - reviewer assignment policy (`assignDisputeReviewer`)
 *   - the explicit, auditable decision record (`recordDisputeDecision`)
 *   - reopen and settlement-retry policies for failed settlement
 *   - the admin-facing decision + status timeline read model
 *
 * Financial settlement stays in the payment/refund services
 * (`refund.service.completeDisputeSettlement`, escrow release/verification in
 * `booking.service`). This module never marks money as moved; it records the
 * decision and the settlement state those services report back.
 *
 * Privacy contract: evidence rows and reviewer reasoning are admin-only. The
 * party-facing summary is produced here in a redacted form and is the only
 * dispute content ever forwarded to participants outside the participant
 * timeline read model in `booking.service`.
 */

import { supabase } from '@/config/supabase.js';
import { auditLogger } from './auditLogger.service.js';
import { BookingService } from './booking.service.js';
import type { BookingActor } from './bookingAuthorization.service.js';
import type {
  DisputeDecision,
  DisputeDecisionRecord,
  DisputeSettlementStatus,
  DisputeStatusTransition,
  DisputeEvidence,
} from './booking.service.js';
import type { ServiceResponse } from './index.js';

// ─── Errors ───────────────────────────────────────────────────────────────────

export type DisputeDecisionErrorCode =
  | 'DISPUTE_FORBIDDEN'
  | 'DISPUTE_NOT_FOUND'
  | 'DISPUTE_CONFLICTING_REVIEWER'
  | 'DISPUTE_REVIEWER_MISMATCH'
  | 'DISPUTE_NO_DECISION'
  | 'DISPUTE_ALREADY_DECIDED'
  | 'DISPUTE_NOT_REOPENABLE'
  | 'DISPUTE_VALIDATION';

const ERROR_STATUS: Record<DisputeDecisionErrorCode, number> = {
  DISPUTE_FORBIDDEN: 403,
  DISPUTE_NOT_FOUND: 404,
  DISPUTE_CONFLICTING_REVIEWER: 409,
  DISPUTE_REVIEWER_MISMATCH: 409,
  DISPUTE_NO_DECISION: 409,
  DISPUTE_ALREADY_DECIDED: 409,
  DISPUTE_NOT_REOPENABLE: 409,
  DISPUTE_VALIDATION: 422,
};

/** Typed failure surfaced to controllers as HTTP status + stable code. */
export class DisputeDecisionError extends Error {
  readonly code: DisputeDecisionErrorCode;
  readonly statusCode: number;
  readonly detail?: unknown;

  constructor(code: DisputeDecisionErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = 'DisputeDecisionError';
    this.code = code;
    this.statusCode = ERROR_STATUS[code];
    this.detail = detail;
  }
}

function fail(
  code: DisputeDecisionErrorCode,
  message: string,
  detail?: unknown,
): { success: false; error: DisputeDecisionError } {
  return { success: false, error: new DisputeDecisionError(code, message, detail) };
}

// ─── Pure policy (shared, unit-tested in disputePolicy.ts) ────────────────────

// The pure dispute policies (role gate, outcome mapping, reviewer conflict,
// settlement-state mapping, party summary, reopen policy, participant payload
// redaction) live in disputePolicy.ts so they can be tested without Supabase.
// They are re-exported here for controller/test convenience.
export {
  canAdministerDisputes,
  DISPUTE_OUTCOMES,
  DISPUTE_PAYMENT_CONSEQUENCES,
  mapDisputeOutcome,
  isReviewerAllowed,
  mapSettlementState,
  buildPartyDisputeSummary,
  isDisputeReopenable,
  stripDisputeInternalFields,
} from './disputePolicy.js';
export type {
  DisputeOutcome,
  DisputePaymentConsequence,
  DisputeSettlementState,
} from './disputePolicy.js';
import {
  buildPartyDisputeSummary,
  canAdministerDisputes,
  isDisputeReopenable,
  isReviewerAllowed,
  mapDisputeOutcome,
  mapSettlementState,
} from './disputePolicy.js';
import type {
  DisputeOutcome,
  DisputePaymentConsequence,
} from './disputePolicy.js';

// ─── Assignment policy ────────────────────────────────────────────────────────

export interface DisputeAdminRow {
  booking_id: string;
  status: string | null;
  assigned_reviewer_id: string | null;
  opened_at: string | null;
  under_review_at: string | null;
  decided_at: string | null;
  resolved_at: string | null;
}

async function loadDisputeRow(
  bookingId: string,
): Promise<DisputeAdminRow | null> {
  const { data, error } = await supabase
    .from('disputes')
    .select(
      'booking_id, status, assigned_reviewer_id, opened_at, under_review_at, decided_at, resolved_at',
    )
    .eq('booking_id', bookingId)
    .maybeSingle();

  if (error) throw new DisputeDecisionError('DISPUTE_NOT_FOUND', error.message);
  return (data as DisputeAdminRow | null) ?? null;
}

/**
 * Assign (or reassign while still undecided) the administrator responsible
 * for investigating a dispute. Only admins/moderators may assign; an
 * already-recorded decision locks the reviewer.
 */
export async function assignDisputeReviewer(
  bookingId: string,
  actor: BookingActor,
  reviewerId: string,
): Promise<ServiceResponse<DisputeAdminRow>> {
  if (!bookingId || !reviewerId) {
    return fail('DISPUTE_VALIDATION', 'bookingId and reviewerId are required');
  }
  if (!canAdministerDisputes(actor.role)) {
    await auditLogger.log({
      actorId: actor.id,
      action: 'dispute.assign_reviewer',
      resourceType: 'dispute',
      resourceId: bookingId,
      success: false,
      error: 'insufficient role',
      meta: { actor_role: actor.role ?? null },
    });
    return fail('DISPUTE_FORBIDDEN', 'Only admins or moderators may assign dispute reviewers');
  }

  const existing = await loadDisputeRow(bookingId).catch(() => null);
  if (!existing) {
    return fail('DISPUTE_NOT_FOUND', 'No dispute exists for this booking');
  }

  const { data: decision } = await supabase
    .from('dispute_decisions')
    .select('reviewer_id')
    .eq('booking_id', bookingId)
    .maybeSingle();
  if (decision && (decision as { reviewer_id: string }).reviewer_id) {
    return fail('DISPUTE_ALREADY_DECIDED', 'A decision is already recorded for this dispute');
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('disputes')
    .update({
      assigned_reviewer_id: reviewerId,
      status: existing.status === 'raised' ? 'under_review' : existing.status,
      under_review_at: existing.under_review_at ?? now,
    })
    .eq('booking_id', bookingId)
    .select('booking_id, status, assigned_reviewer_id, opened_at, under_review_at, decided_at, resolved_at')
    .single();

  if (error || !data) {
    return fail('DISPUTE_NOT_FOUND', error?.message ?? 'Failed to assign reviewer');
  }

  await new BookingService().recordDisputeStatusTransition(bookingId, {
    fromStatus: existing.status ?? 'raised',
    status: 'under_review',
    actorId: actor.id,
    actorRole: actor.role ?? null,
    reason: `Reviewer assigned (${reviewerId})`,
  });

  await auditLogger.log({
    actorId: actor.id,
    action: 'dispute.assign_reviewer',
    resourceType: 'dispute',
    resourceId: bookingId,
    success: true,
    meta: { reviewer_id: reviewerId, actor_role: actor.role ?? null },
  });

  return { success: true, data: data as DisputeAdminRow };
}

// ─── Decision recording ───────────────────────────────────────────────────────

export interface RecordDisputeDecisionInput {
  bookingId: string;
  actor: BookingActor;
  outcome: DisputeOutcome | string;
  reasoning?: string;
  evidenceRefs?: ReadonlyArray<string>;
  paymentConsequence?: DisputePaymentConsequence | string;
}

/**
 * Record the explicit decision for a dispute: reviewer identity, decision,
 * reasoning, evidence references and intended payment consequence. Money is
 * NOT moved here — settlement state starts `pending` and only the verified
 * settlement path may set it to `settled` or `failed`.
 */
export async function recordDisputeDecision(
  input: RecordDisputeDecisionInput,
): Promise<ServiceResponse<DisputeDecisionRecord>> {
  const { bookingId, actor } = input;

  if (!bookingId) return fail('DISPUTE_VALIDATION', 'bookingId is required');
  if (!canAdministerDisputes(actor.role)) {
    await auditLogger.log({
      actorId: actor.id,
      action: 'dispute.decision_recorded',
      resourceType: 'dispute',
      resourceId: bookingId,
      success: false,
      error: 'insufficient role',
      meta: { actor_role: actor.role ?? null },
    });
    return fail('DISPUTE_FORBIDDEN', 'Only admins or moderators may record dispute decisions');
  }

  if (!input.reasoning || input.reasoning.trim().length < 10) {
    return fail('DISPUTE_VALIDATION', 'A decision reasoning of at least 10 characters is required');
  }

  const disputeRow = await loadDisputeRow(bookingId).catch(() => null);
  if (!disputeRow) {
    return fail('DISPUTE_NOT_FOUND', 'No dispute exists for this booking');
  }

  const { data: existingDecision } = await supabase
    .from('dispute_decisions')
    .select('reviewer_id')
    .eq('booking_id', bookingId)
    .maybeSingle();

  const recordedReviewer = existingDecision
    ? ((existingDecision as { reviewer_id: string | null }).reviewer_id ?? null)
    : null;

  if (!isReviewerAllowed(recordedReviewer, disputeRow.assigned_reviewer_id, actor.id)) {
    await auditLogger.log({
      actorId: actor.id,
      action: 'dispute.decision_recorded',
      resourceType: 'dispute',
      resourceId: bookingId,
      success: false,
      error: recordedReviewer && recordedReviewer !== actor.id
        ? 'conflicting reviewer'
        : 'reviewer mismatch',
      meta: { actor_role: actor.role ?? null },
    });
    return recordedReviewer && recordedReviewer !== actor.id
      ? fail(
          'DISPUTE_CONFLICTING_REVIEWER',
          'A decision for this dispute was already recorded by another reviewer',
        )
      : fail(
          'DISPUTE_REVIEWER_MISMATCH',
          'Only the administrator assigned to this dispute may record its decision',
        );
  }

  const decision = mapDisputeOutcome(input.outcome);
  const paymentConsequence =
    input.paymentConsequence ??
    (decision === 'refund_tenant' ? 'refund' : 'release');

  const result = await new BookingService().recordDisputeDecision(bookingId, actor, {
    decision,
    reasoning: input.reasoning,
    evidenceRefs: input.evidenceRefs ? [...input.evidenceRefs] : undefined,
    paymentConsequence,
  });

  if (!result.success) {
    return { success: false, error: result.error };
  }

  // Reflect the decision on the dispute aggregate + its append-only timeline.
  const now = new Date().toISOString();
  await supabase
    .from('disputes')
    .update({ status: 'decision_recorded', decided_at: now })
    .eq('booking_id', bookingId);

  await supabase
    .from('bookings')
    .update({ dispute_status: 'decision_recorded' })
    .eq('id', bookingId);

  return result;
}

// ─── Reopen policy ─────────────────────────────────────────────────────────────

/**
 * Reopen a dispute whose settlement has not been verified (failed or still
 * pending). The recorded decision is preserved for audit; the dispute returns
 * to the raised state so a corrected decision can be issued after settlement
 * is fixed. Fully settled disputes are not reopenable.
 */
export async function reopenDispute(
  bookingId: string,
  actor: BookingActor,
  reason: string,
): Promise<ServiceResponse<{ reopened: true }>> {
  if (!bookingId) return fail('DISPUTE_VALIDATION', 'bookingId is required');
  if (!canAdministerDisputes(actor.role)) {
    return fail('DISPUTE_FORBIDDEN', 'Only admins or moderators may reopen disputes');
  }
  if (!reason || reason.trim().length < 10) {
    return fail('DISPUTE_VALIDATION', 'A reopen reason of at least 10 characters is required');
  }

  const disputeRow = await loadDisputeRow(bookingId).catch(() => null);
  if (!disputeRow) return fail('DISPUTE_NOT_FOUND', 'No dispute exists for this booking');

  const decision = await getDisputeDecision(bookingId);
  const decisionRecord = decision.success ? decision.data : null;

  if (!isDisputeReopenable(decisionRecord?.settlement_status, !!decisionRecord)) {
    return fail(
      'DISPUTE_NOT_REOPENABLE',
      'A dispute whose settlement has been verified cannot be reopened',
    );
  }

  await supabase
    .from('disputes')
    .update({ status: 'raised', resolved_at: null })
    .eq('booking_id', bookingId);

  await supabase
    .from('bookings')
    .update({ dispute_status: 'raised' })
    .eq('id', bookingId);

  await new BookingService().recordDisputeStatusTransition(bookingId, {
    fromStatus: disputeRow.status ?? 'decision_recorded',
    status: 'dispute_reopened',
    actorId: actor.id,
    actorRole: actor.role ?? null,
    reason,
  });

  await auditLogger.log({
    actorId: actor.id,
    action: 'dispute.reopened',
    resourceType: 'dispute',
    resourceId: bookingId,
    success: true,
    meta: { reason, actor_role: actor.role ?? null },
  });

  return { success: true, data: { reopened: true } };
}

// ─── Read models ──────────────────────────────────────────────────────────────

/** Fetch the recorded decision row for a dispute, if any. */
export async function getDisputeDecision(
  bookingId: string,
): Promise<ServiceResponse<DisputeDecisionRecord | null>> {
  if (!bookingId) return fail('DISPUTE_VALIDATION', 'bookingId is required');

  const { data, error } = await supabase
    .from('dispute_decisions')
    .select('*')
    .eq('booking_id', bookingId)
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data as DisputeDecisionRecord | null) ?? null };
}

export interface DisputeAdminTimeline {
  booking_id: string;
  dispute_status: string | null;
  assigned_reviewer_id: string | null;
  opened_at: string | null;
  under_review_at: string | null;
  decided_at: string | null;
  resolved_at: string | null;
  decision: DisputeDecisionRecord | null;
  transitions: DisputeStatusTransition[];
  evidence_count: number;
  settlement_state: DisputeSettlementState;
  party_summary: string;
}

/**
 * Admin-facing dispute dossier: assignment, decision (reviewer, reasoning,
 * evidence refs, payment consequence), full status timeline, and the verified
 * settlement state. Only dispute administrators may call this — participants
 * get the redacted timeline from `booking.service.getDisputeTimelineForActor`.
 */
export async function getDisputeAdminTimeline(
  bookingId: string,
  actor: BookingActor,
): Promise<ServiceResponse<DisputeAdminTimeline>> {
  if (!bookingId) return fail('DISPUTE_VALIDATION', 'bookingId is required');
  if (!canAdministerDisputes(actor.role)) {
    await auditLogger.log({
      actorId: actor.id,
      action: 'dispute.timeline.read',
      resourceType: 'dispute',
      resourceId: bookingId,
      success: false,
      error: 'insufficient role',
      meta: { actor_role: actor.role ?? null },
    });
    return fail('DISPUTE_FORBIDDEN', 'Only dispute administrators may read the full dispute timeline');
  }

  const disputeRow = await loadDisputeRow(bookingId).catch(() => null);
  if (!disputeRow) return fail('DISPUTE_NOT_FOUND', 'No dispute exists for this booking');

  const [decisionResult, transitionsResult, evidenceResult] = await Promise.all([
    supabase.from('dispute_decisions').select('*').eq('booking_id', bookingId).maybeSingle(),
    supabase
      .from('dispute_status_history')
      .select('*')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true }),
    supabase
      .from('dispute_evidence')
      .select('id', { count: 'exact', head: true })
      .eq('booking_id', bookingId),
  ]);

  if (decisionResult.error) return { success: false, error: decisionResult.error.message };
  if (transitionsResult.error) return { success: false, error: transitionsResult.error.message };
  if (evidenceResult.error) return { success: false, error: evidenceResult.error.message };

  const decisionRecord = (decisionResult.data as DisputeDecisionRecord | null) ?? null;
  const settlementState = mapSettlementState(decisionRecord?.settlement_status);

  return {
    success: true,
    data: {
      booking_id: bookingId,
      dispute_status: disputeRow.status,
      assigned_reviewer_id: disputeRow.assigned_reviewer_id,
      opened_at: disputeRow.opened_at,
      under_review_at: disputeRow.under_review_at,
      decided_at: disputeRow.decided_at,
      resolved_at: disputeRow.resolved_at,
      decision: decisionRecord,
      transitions: (transitionsResult.data ?? []) as DisputeStatusTransition[],
      evidence_count: evidenceResult.count ?? 0,
      settlement_state: settlementState,
      party_summary: buildPartyDisputeSummary(decisionRecord?.decision, settlementState),
    },
  };
}

/**
 * Admin dispute list row: booking facts joined with the decision and
 * settlement state so the admin console can always distinguish "decision
 * recorded" from "settlement verified".
 */
export interface DisputeAdminListItem {
  id: string;
  property_id: string | null;
  user_id: string | null;
  status: string | null;
  dispute_status: string | null;
  check_in: string | null;
  check_out: string | null;
  total_price: number | null;
  created_at: string | null;
  assigned_reviewer_id: string | null;
  decision_recorded: boolean;
  decision_recorded_at: string | null;
  decision_outcome: DisputeDecision | null;
  payment_consequence: string | null;
  reviewer_id: string | null;
  settlement_state: DisputeSettlementState;
  settlement_completed_at: string | null;
  settlement_failed_reason: string | null;
}

/** Compose one admin list row from a booking + its decision/dispute rows. */
export function buildDisputeAdminListItem(
  booking: {
    id: string;
    property_id?: string | null;
    user_id?: string | null;
    status?: string | null;
    dispute_status?: string | null;
    check_in?: string | null;
    check_out?: string | null;
    total_price?: number | null;
    created_at?: string | null;
  },
  dispute: DisputeAdminRow | null,
  decision: DisputeDecisionRecord | null,
): DisputeAdminListItem {
  const settlementState = mapSettlementState(decision?.settlement_status);
  return {
    id: booking.id,
    property_id: booking.property_id ?? null,
    user_id: booking.user_id ?? null,
    status: booking.status ?? null,
    dispute_status: booking.dispute_status ?? dispute?.status ?? 'raised',
    check_in: booking.check_in ?? null,
    check_out: booking.check_out ?? null,
    total_price: booking.total_price ?? null,
    created_at: booking.created_at ?? null,
    assigned_reviewer_id: dispute?.assigned_reviewer_id ?? null,
    decision_recorded: !!decision,
    decision_recorded_at: decision?.created_at ?? null,
    decision_outcome: decision?.decision ?? null,
    payment_consequence: decision?.payment_consequence ?? null,
    reviewer_id: decision?.reviewer_id ?? null,
    settlement_state: settlementState,
    settlement_completed_at: decision?.settled_at ?? null,
    settlement_failed_reason: decision?.settlement_error ?? null,
  };
}

/** Type re-exports for controllers/tests. */
export type { DisputeEvidence, DisputeStatusTransition };
