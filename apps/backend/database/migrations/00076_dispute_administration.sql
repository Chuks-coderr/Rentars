-- 00076_dispute_administration.sql
-- Issue #1175: transparent, traceable dispute administration.
--
-- Introduces the durable dispute read/write model:
--   disputes                 one row per disputed booking (assignment + stage stamps)
--   dispute_status_history   append-only status/reasoning timeline
--   dispute_decisions        explicit decision record (reviewer, decision,
--                            reasoning, evidence refs, payment consequence,
--                            settlement state tracked separately)
--   dispute_evidence         evidence attachments; admin-only access
--
-- Design rules enforced here:
--   * a booking has at most one decision row (UNIQUE (booking_id));
--   * a decision row never claims settlement: settlement_status starts at
--     'pending' and only the verified settlement path writes 'settled'/'failed';
--   * dispute_status_history is append-only (UPDATE/DELETE blocked by trigger);
--   * evidence is unreadable to client roles (RLS deny-by-default).

-- ─── disputes aggregate ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS disputes (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id           UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  status               VARCHAR(30) NOT NULL DEFAULT 'raised',
  assigned_reviewer_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  opened_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  under_review_at      TIMESTAMPTZ NULL,
  decided_at           TIMESTAMPTZ NULL,
  resolved_at          TIMESTAMPTZ NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT disputes_booking_unique UNIQUE (booking_id),
  CONSTRAINT disputes_status_check CHECK (
    status IN ('raised', 'under_review', 'decision_recorded', 'settled', 'settlement_failed', 'reopened')
  )
);

CREATE INDEX IF NOT EXISTS idx_disputes_status ON disputes(status);
CREATE INDEX IF NOT EXISTS idx_disputes_assigned_reviewer ON disputes(assigned_reviewer_id);

-- ─── append-only status timeline ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS dispute_status_history (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id  UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  from_status VARCHAR(50) NULL,
  status      VARCHAR(50) NOT NULL,
  actor_id    UUID NULL,
  actor_role  VARCHAR(30) NULL,
  reason      TEXT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dispute_status_history_booking
  ON dispute_status_history(booking_id, created_at);

CREATE OR REPLACE FUNCTION dispute_history_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'dispute_status_history is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_dispute_status_history_append_only ON dispute_status_history;
CREATE TRIGGER trg_dispute_status_history_append_only
  BEFORE UPDATE OR DELETE ON dispute_status_history
  FOR EACH ROW EXECUTE FUNCTION dispute_history_append_only();

-- ─── explicit decision records ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS dispute_decisions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id           UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  reviewer_id          UUID NOT NULL REFERENCES users(id),
  reviewer_role        VARCHAR(30) NULL,
  decision             VARCHAR(30) NOT NULL
                       CHECK (decision IN ('refund_tenant', 'release_to_host')),
  reasoning            TEXT NOT NULL,
  evidence_refs        TEXT[] NOT NULL DEFAULT '{}',
  payment_consequence  VARCHAR(20) NOT NULL
                       CHECK (payment_consequence IN ('refund', 'release', 'split', 'none')),
  settlement_status    VARCHAR(20) NOT NULL DEFAULT 'pending'
                       CHECK (settlement_status IN
                         ('pending', 'in_progress', 'settled', 'failed', 'not_applicable')),
  settlement_reference VARCHAR(100) NULL,
  settlement_error     TEXT NULL,
  settled_at           TIMESTAMPTZ NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT dispute_decisions_booking_unique UNIQUE (booking_id)
);

CREATE INDEX IF NOT EXISTS idx_dispute_decisions_reviewer ON dispute_decisions(reviewer_id);
CREATE INDEX IF NOT EXISTS idx_dispute_decisions_settlement ON dispute_decisions(settlement_status);

-- ─── evidence (admin-only) ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS dispute_evidence (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id   UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  submitted_by UUID NOT NULL REFERENCES users(id),
  description  TEXT NULL,
  content_ref  TEXT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dispute_evidence_booking ON dispute_evidence(booking_id);

-- ─── bookings dispute status contract ────────────────────────────────────────

ALTER TABLE bookings DROP CONSTRAINT IF EXISTS chk_bookings_dispute_status;
ALTER TABLE bookings
  ADD CONSTRAINT chk_bookings_dispute_status CHECK (
    dispute_status IS NULL OR dispute_status IN
      ('none', 'raised', 'under_review', 'decision_recorded', 'settled', 'settlement_failed')
  );

-- Backfill the aggregate for disputes opened before this migration.
INSERT INTO disputes (booking_id, status, opened_at)
SELECT b.id, 'raised', COALESCE(h.created_at, b.updated_at, now())
FROM bookings b
LEFT JOIN disputes d ON d.booking_id = b.id
LEFT JOIN LATERAL (
  SELECT created_at FROM booking_status_history h
  WHERE h.booking_id = b.id AND h.status = 'Disputed'
  ORDER BY created_at ASC LIMIT 1
) h ON TRUE
WHERE d.id IS NULL
  AND (b.dispute_status IS DISTINCT FROM 'none' OR b.status = 'Disputed')
ON CONFLICT (booking_id) DO NOTHING;

-- ─── row-level security: deny by default ────────────────────────────────────
-- The API talks to Postgres with the service role, which bypasses RLS. These
-- policies exist so no client/anon/authenticated context can read evidence,
-- decisions, or timelines directly, even if a token leaks.

ALTER TABLE disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispute_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispute_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispute_evidence ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dispute_admin_service_only ON disputes;
CREATE POLICY dispute_admin_service_only ON disputes
  FOR ALL USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS dispute_history_service_only ON dispute_status_history;
CREATE POLICY dispute_history_service_only ON dispute_status_history
  FOR ALL USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS dispute_decision_service_only ON dispute_decisions;
CREATE POLICY dispute_decision_service_only ON dispute_decisions
  FOR ALL USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS dispute_evidence_service_only ON dispute_evidence;
CREATE POLICY dispute_evidence_service_only ON dispute_evidence
  FOR ALL USING (false) WITH CHECK (false);

-- ─── participant-safe timeline read model ───────────────────────────────────
-- Recreates the view authored in 00035 against tables that now exist. The
-- view exposes only stage stamps and the *verified* financial state; reviewer
-- identity, reasoning and evidence stay out of the participant projection.

CREATE OR REPLACE FUNCTION dispute_status_from_state(
  p_has_dispute BOOLEAN,
  p_under_review BOOLEAN,
  p_has_decision BOOLEAN,
  p_financial_state TEXT
) RETURNS VARCHAR(30) AS $$
BEGIN
  IF NOT COALESCE(p_has_dispute, FALSE) THEN
    RETURN 'none';
  END IF;
  IF NOT COALESCE(p_has_decision, FALSE) THEN
    IF COALESCE(p_under_review, FALSE) THEN
      RETURN 'under_review';
    END IF;
    RETURN 'raised';
  END IF;
  CASE COALESCE(p_financial_state, 'none')
    WHEN 'completed' THEN RETURN 'settled';
    WHEN 'failed'    THEN RETURN 'settlement_failed';
    ELSE RETURN 'decision_recorded';
  END CASE;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

CREATE OR REPLACE VIEW booking_dispute_timeline AS
WITH dispute_state AS (
  SELECT
    d.booking_id,
    TRUE AS has_dispute,
    BOOL_OR(d.status IN ('under_review', 'reopened')) AS under_review,
    BOOL_OR(d.decided_at IS NOT NULL) AS has_decision,
    MIN(d.opened_at) AS opened_at,
    MIN(d.under_review_at) AS under_review_at,
    MIN(d.decided_at) AS decided_at,
    MIN(d.resolved_at) AS resolved_at
  FROM disputes d
  GROUP BY d.booking_id
),
decision_state AS (
  SELECT
    dd.booking_id,
    dd.decision,
    dd.payment_consequence,
    dd.settlement_status,
    dd.settlement_reference,
    dd.settlement_error,
    dd.settled_at
  FROM dispute_decisions dd
),
financial_state AS (
  SELECT
    booking_id,
    CASE
      WHEN BOOL_OR(state = 'failed') THEN 'failed'
      WHEN BOOL_OR(state = 'pending') THEN 'pending'
      WHEN BOOL_OR(state = 'completed') THEN 'completed'
      ELSE 'none'
    END AS financial_state,
    MIN(action_at) FILTER (WHERE state = 'pending') AS financial_pending_at,
    MIN(action_at) FILTER (WHERE state = 'completed') AS financial_completed_at,
    MIN(action_at) FILTER (WHERE state = 'failed') AS financial_failed_at
  FROM (
    SELECT r.booking_id,
           CASE
             WHEN r.status IN ('completed', 'refunded', 'succeeded', 'confirmed') THEN 'completed'
             WHEN r.status IN ('failed', 'rejected') THEN 'failed'
             ELSE 'pending'
           END AS state,
           COALESCE(r.updated_at, r.created_at) AS action_at
    FROM refund_requests r
    UNION ALL
    SELECT p.booking_id,
           CASE
             WHEN p.status IN ('completed', 'succeeded', 'released', 'refunded') THEN 'completed'
             WHEN p.status IN ('failed', 'cancelled') THEN 'failed'
             ELSE 'pending'
           END AS state,
           COALESCE(p.updated_at, p.created_at) AS action_at
    FROM payments p
  ) actions
  GROUP BY booking_id
)
SELECT
  b.id AS booking_id,
  COALESCE(ds.has_dispute, FALSE) AS has_dispute,
  dispute_status_from_state(
    COALESCE(ds.has_dispute, FALSE),
    COALESCE(ds.under_review, FALSE),
    COALESCE(ds.has_decision, FALSE),
    CASE
      WHEN dec.settlement_status = 'not_applicable' THEN 'none'
      WHEN dec.settlement_status = 'settled' THEN 'completed'
      WHEN dec.settlement_status = 'failed' THEN 'failed'
      WHEN dec.settlement_status IS NULL THEN COALESCE(fs.financial_state, 'none')
      ELSE 'pending'
    END
  ) AS dispute_status,
  dec.decision AS decision_outcome,
  dec.payment_consequence,
  CASE
    WHEN dec.settlement_status = 'not_applicable' THEN 'none'
    WHEN dec.settlement_status = 'settled' THEN 'completed'
    WHEN dec.settlement_status = 'failed' THEN 'failed'
    WHEN dec.settlement_status IS NULL THEN COALESCE(fs.financial_state, 'none')
    ELSE 'pending'
  END AS settlement_state,
  ds.opened_at,
  ds.under_review_at,
  ds.decided_at,
  ds.resolved_at,
  dec.settlement_reference,
  dec.settlement_error,
  dec.settled_at,
  fs.financial_pending_at,
  fs.financial_completed_at,
  fs.financial_failed_at
FROM bookings b
LEFT JOIN dispute_state ds ON ds.booking_id = b.id
LEFT JOIN decision_state dec ON dec.booking_id = b.id
LEFT JOIN financial_state fs ON fs.booking_id = b.id;
