/**
 * Dispute administration policy tests (Issue #1175).
 *
 * Covers the acceptance criteria that can be asserted without a database:
 *   - unauthorized resolution: non-admin roles cannot administer disputes,
 *     and scope checks deny resolve/evidence to support/finance;
 *   - conflicting reviewers: an assigned or already-recorded reviewer blocks a
 *     different administrator from recording the decision;
 *   - payment failure: a failed settlement is never reported as completed,
 *     and party summaries never claim settlement before verification;
 *   - reopened disputes: reopenable only while settlement is not verified;
 *   - privacy: participant payloads never leak evidence or reviewer fields;
 *   - outcome mapping: split maps to a consequence, not a hidden decision.
 *
 * Settlement verification itself (escrow release / refund confirmation) is
 * exercised by the payment state-machine and refund suites.
 */

import { describe, expect, it } from 'vitest';
import {
  buildPartyDisputeSummary,
  isDisputeReopenable,
  isReviewerAllowed,
  mapDisputeOutcome,
  mapSettlementState,
  stripDisputeInternalFields,
} from '@/services/disputePolicy.js';
import { canPerform } from '@/config/adminPermissions.js';

// ─── Unauthorized resolution ──────────────────────────────────────────────────

describe('dispute administration authorization', () => {
  it('allows only admin and moderator roles to administer disputes', () => {
    expect(canPerform('admin', 'disputes:resolve')).toBe(true);
    expect(canPerform('moderator', 'disputes:resolve')).toBe(true);
    expect(canPerform('administrator', 'disputes:resolve')).toBe(true);
  });

  it('denies dispute resolution and evidence access to support and finance roles', () => {
    expect(canPerform('support', 'disputes:resolve')).toBe(false);
    expect(canPerform('finance', 'disputes:resolve')).toBe(false);
    expect(canPerform('support', 'disputes:evidence')).toBe(false);
    expect(canPerform('finance', 'disputes:evidence')).toBe(false);
  });

  it('denies dispute administration to tenant/host/user roles and unknown roles', () => {
    expect(canPerform('user', 'disputes:resolve')).toBe(false);
    expect(canPerform('host', 'disputes:resolve')).toBe(false);
    expect(canPerform('tenant', 'disputes:resolve')).toBe(false);
    expect(canPerform(null, 'disputes:resolve')).toBe(false);
    expect(canPerform('mystery-role', 'disputes:resolve')).toBe(false);
  });

  it('lets every operations role keep read-only dispute visibility', () => {
    expect(canPerform('support', 'disputes:read')).toBe(true);
    expect(canPerform('finance', 'disputes:read')).toBe(true);
    expect(canPerform('moderator', 'disputes:read')).toBe(true);
  });

  it('fails closed for unknown operations', () => {
    expect(
      canPerform('admin', 'disputes:nonexistent_operation' as 'disputes:read'),
    ).toBe(false);
  });
});

// ─── Conflicting reviewers / assignment policy ────────────────────────────────

describe('dispute reviewer assignment policy', () => {
  const ASSIGNED = 'reviewer-assigned';
  const RECORDED = 'reviewer-recorded';
  const OTHER = 'another-admin';

  it('allows the assigned reviewer to record the decision', () => {
    expect(isReviewerAllowed(RECORDED, ASSIGNED, ASSIGNED)).toBe(true);
  });

  it('blocks a different administrator when a reviewer is assigned', () => {
    expect(isReviewerAllowed(RECORDED, ASSIGNED, OTHER)).toBe(false);
  });

  it('blocks a conflicting reviewer after a decision was recorded (no assignment)', () => {
    expect(isReviewerAllowed(RECORDED, null, RECORDED)).toBe(true);
    expect(isReviewerAllowed(RECORDED, null, OTHER)).toBe(false);
  });

  it('allows any dispute administrator when nobody is assigned or recorded yet', () => {
    expect(isReviewerAllowed(null, null, OTHER)).toBe(true);
  });

  it('prefers the assignment over the recorded reviewer identity', () => {
    // Assignment wins: even the original recorder cannot bypass a reassignment.
    expect(isReviewerAllowed(RECORDED, ASSIGNED, RECORDED)).toBe(false);
    expect(isReviewerAllowed(RECORDED, ASSIGNED, ASSIGNED)).toBe(true);
  });
});

// ─── Outcome mapping (split is a consequence, not a hidden decision) ──────────

describe('dispute outcome mapping', () => {
  it('maps tenant refunds and host releases onto the canonical decision', () => {
    expect(mapDisputeOutcome('refund_tenant')).toBe('refund_tenant');
    expect(mapDisputeOutcome('release_to_host')).toBe('release_to_host');
  });

  it('maps a split outcome to the host-side escrow decision', () => {
    expect(mapDisputeOutcome('split')).toBe('release_to_host');
  });

  it('defaults unknown or missing outcomes to the host side (never refund)', () => {
    expect(mapDisputeOutcome(undefined)).toBe('release_to_host');
    expect(mapDisputeOutcome('garbage')).toBe('release_to_host');
  });
});

// ─── Settlement state: a decision never implies completed settlement ──────────

describe('dispute settlement state mapping', () => {
  it('maps recorded settlement statuses onto party-facing states', () => {
    expect(mapSettlementState('settled')).toBe('completed');
    expect(mapSettlementState('failed')).toBe('failed');
    expect(mapSettlementState('pending')).toBe('pending');
    expect(mapSettlementState('in_progress')).toBe('pending');
    expect(mapSettlementState('not_applicable')).toBe('none');
    expect(mapSettlementState(null)).toBe('none');
  });

  it('never reports a failed or pending settlement as completed', () => {
    for (const status of ['failed', 'pending', 'in_progress', null, undefined]) {
      expect(mapSettlementState(status)).not.toBe('completed');
    }
  });
});

describe('party-facing dispute summaries', () => {
  it('describes a verified settlement as settled', () => {
    const summary = buildPartyDisputeSummary('refund_tenant', 'completed');
    expect(summary).toContain('tenant');
    expect(summary).toContain('settled');
  });

  it('describes a pending settlement as still processing', () => {
    const summary = buildPartyDisputeSummary('release_to_host', 'pending');
    expect(summary).toContain('host');
    expect(summary).toContain('still being processed');
    expect(summary).not.toContain('settled');
  });

  it('describes a failed payment without claiming the dispute is done', () => {
    const summary = buildPartyDisputeSummary('release_to_host', 'failed');
    expect(summary).toContain('could not be completed');
    expect(summary).not.toContain('settled');
  });

  it('keeps undecided disputes explicitly under review', () => {
    expect(buildPartyDisputeSummary(null, 'none')).toContain('under review');
    expect(buildPartyDisputeSummary('split', 'none')).toContain('split outcome');
  });

  it('never mentions reviewers, evidence or internal notes', () => {
    for (const state of ['none', 'pending', 'completed', 'failed'] as const) {
      const summary = buildPartyDisputeSummary('refund_tenant', state);
      expect(summary.toLowerCase()).not.toContain('reviewer');
      expect(summary.toLowerCase()).not.toContain('evidence');
      expect(summary.toLowerCase()).not.toContain('admin');
    }
  });
});

// ─── Reopened disputes ────────────────────────────────────────────────────────

describe('dispute reopen policy', () => {
  it('allows reopening while settlement is pending or failed', () => {
    expect(isDisputeReopenable('pending', true)).toBe(true);
    expect(isDisputeReopenable('in_progress', true)).toBe(true);
    expect(isDisputeReopenable('failed', true)).toBe(true);
  });

  it('blocks reopening a dispute whose settlement has been verified', () => {
    expect(isDisputeReopenable('settled', true)).toBe(false);
  });

  it('blocks reopening when no decision has been recorded yet', () => {
    expect(isDisputeReopenable('pending', false)).toBe(false);
    expect(isDisputeReopenable(null, false)).toBe(false);
  });
});

// ─── Participant payload privacy ───────────────────────────────────────────────

describe('participant payload redaction', () => {
  it('strips evidence, reviewer and internal-note fields from payloads', () => {
    const payload = stripDisputeInternalFields({
      stage: 'decision_recorded',
      bookingId: 'booking-1',
      outcome: 'refund_tenant',
      reviewer_id: 'admin-9',
      reviewerNotes: 'internal reasoning',
      evidenceUrls: ['https://storage/evidence/1'],
      admin_notes: 'do not share',
      internalNote: 'secret',
      supportLink: 'internal',
    });

    expect(payload).toEqual({
      stage: 'decision_recorded',
      bookingId: 'booking-1',
      outcome: 'refund_tenant',
    });
  });

  it('keeps participant-facing settlement fields intact', () => {
    const payload = stripDisputeInternalFields({
      stage: 'settlement_failed',
      bookingId: 'booking-1',
      outcome: 'split',
      financialAction: 'split',
      financialStatus: 'failed',
    });

    expect(payload.financialStatus).toBe('failed');
    expect(payload.financialAction).toBe('split');
    expect(Object.keys(payload)).not.toContain('reviewer_id');
  });
});
