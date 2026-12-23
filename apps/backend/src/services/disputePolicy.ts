/**
 * Pure dispute administration policy (Issue #1175).
 *
 * Dependency-free rules shared by the dispute decision service, the booking
 * service and the participant notification payload builder. Keeping them pure
 * means the unauthorized-resolution, conflicting-reviewer, payment-failure and
 * reopen policies are unit-testable without Supabase or the Stellar SDK.
 */

import type {
  DisputeDecision,
  DisputeDecisionRecord,
  DisputeSettlementStatus,
} from './booking.service.js';

// ─── Roles ────────────────────────────────────────────────────────────────────

/** Roles that may read evidence, assign reviewers, decide, and reopen. */
const DISPUTE_ADMIN_ROLES = ['admin', 'moderator'] as const;

export function canAdministerDisputes(role?: string | null): boolean {
  const normalized = role ? String(role).toLowerCase() : null;
  if (!normalized) return false;
  if (normalized === 'administrator') return true;
  return (DISPUTE_ADMIN_ROLES as readonly string[]).includes(normalized);
}

// ─── Outcome / consequence mapping ─────────────────────────────────────────────

export const DISPUTE_OUTCOMES = ['refund_tenant', 'release_to_host', 'split'] as const;
export type DisputeOutcome = (typeof DISPUTE_OUTCOMES)[number];

export const DISPUTE_PAYMENT_CONSEQUENCES = ['refund', 'release', 'split', 'none'] as const;
export type DisputePaymentConsequence = (typeof DISPUTE_PAYMENT_CONSEQUENCES)[number];

/**
 * Map an admin outcome to the canonical binary decision.
 *
 * `split` is a consequence executed by the finance refund flow, not an escrow
 * side: the escrow-level decision defaults to the host side while the split is
 * recorded on the decision row, keeping the audit trail explicit.
 */
export function mapDisputeOutcome(
  outcome: DisputeOutcome | string | null | undefined,
): DisputeDecision {
  return outcome === 'refund_tenant' ? 'refund_tenant' : 'release_to_host';
}

// ─── Reviewer assignment / conflict policy ─────────────────────────────────────

/**
 * True when this actor may record (or supersede) the dispute decision.
 * Assignment wins when present; otherwise the first recorded reviewer owns it.
 */
export function isReviewerAllowed(
  recordedReviewerId: string | null | undefined,
  assignedReviewerId: string | null | undefined,
  actorId: string,
): boolean {
  if (assignedReviewerId) return assignedReviewerId === actorId;
  if (recordedReviewerId) return recordedReviewerId === actorId;
  return true;
}

// ─── Settlement state mapping ─────────────────────────────────────────────────

export type DisputeSettlementState = 'none' | 'pending' | 'completed' | 'failed';

export function mapSettlementState(
  status: DisputeSettlementStatus | string | null | undefined,
): DisputeSettlementState {
  switch (status) {
    case 'settled':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'pending':
    case 'in_progress':
      return 'pending';
    default:
      return 'none';
  }
}

/** Party-facing settlement state derived from a decision record. */
export function settlementStateOfDecision(
  decision: DisputeDecisionRecord | null | undefined,
): DisputeSettlementState {
  return mapSettlementState(decision?.settlement_status);
}

// ─── Party-safe summary ────────────────────────────────────────────────────────

/**
 * Privacy-safe party summary: outcome plus verified settlement state only.
 * Never includes reviewer identity, reasoning, or evidence references.
 */
export function buildPartyDisputeSummary(
  decision: DisputeDecision | string | null | undefined,
  settlementState: DisputeSettlementState,
): string {
  const outcome =
    decision === 'refund_tenant'
      ? 'The dispute was resolved in favor of the tenant.'
      : decision === 'release_to_host'
        ? 'The dispute was resolved in favor of the host.'
        : decision === 'split'
          ? 'The dispute was resolved with a split outcome.'
          : 'This dispute is still under review.';

  switch (settlementState) {
    case 'completed':
      return `${outcome} The related payment has been settled.`;
    case 'failed':
      return `${outcome} The related payment could not be completed and is under review.`;
    case 'pending':
      return `${outcome} The related payment is still being processed.`;
    default:
      return outcome;
  }
}

// ─── Reopen policy ─────────────────────────────────────────────────────────────

/** A dispute may be reopened only while its settlement is not verified. */
export function isDisputeReopenable(
  settlementStatus: DisputeSettlementStatus | string | null | undefined,
  hasDecision: boolean,
): boolean {
  if (!hasDecision) return false;
  return settlementStatus !== 'settled';
}

// ─── Participant payload redaction ────────────────────────────────────────────

/** Fields that must never be forwarded to participants from dispute records. */
export const DISPUTE_INTERNAL_KEYS = [
  'evidence',
  'evidenceUrls',
  'evidence_urls',
  'reviewerNotes',
  'reviewer_notes',
  'reviewerId',
  'reviewer_id',
  'internalNotes',
  'internal_notes',
  'adminNotes',
  'admin_notes',
  'resolutionNotes',
  'resolution_notes',
  'internalNote',
  'supportLink',
] as const;

/**
 * Remove every internal dispute field from a participant-facing payload.
 * Returns the same object mutated (defensive, in-place strip).
 */
export function stripDisputeInternalFields(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of DISPUTE_INTERNAL_KEYS) {
    delete payload[key];
  }
  return payload;
}
