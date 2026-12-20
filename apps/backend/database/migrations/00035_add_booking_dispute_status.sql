-- Add dispute workflow fields to bookings.
-- dispute_status: none | raised | under_review | decision_recorded | settled | settlement_failed
--   none               -> no dispute has been opened
--   raised             -> dispute opened by a participant
--   under_review       -> an administrator is actively reviewing
--   decision_recorded  -> a resolution decision exists but the financial action is not verified
--   settled            -> decision recorded AND the financial action (refund/release) is verified
--   settlement_failed  -> decision recorded but the financial action failed
--
-- The decision/settlement read model itself lives in migration
-- 00076_dispute_administration.sql (tables + booking_dispute_timeline view),
-- which is the single place those objects are authored.

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS dispute_status VARCHAR(30) DEFAULT 'none';

CREATE INDEX IF NOT EXISTS idx_bookings_dispute_status ON bookings(dispute_status);
