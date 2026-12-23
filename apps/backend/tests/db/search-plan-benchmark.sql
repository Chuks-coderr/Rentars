-- Search plan benchmark — reproducible seed dataset.
--
-- Applied by tests/db/run-search-plan-benchmark.sh to a scratch database that
-- already has the full migration chain applied (database/setup.sql). All rows
-- are attributable to two fixed benchmark users, so the whole dataset is
-- removable by deleting those users (FK cascades cover properties + bookings).
--
-- Distribution goals (see tests/db/README.md):
--   * geography clustered around 8 city centres with deterministic jitter,
--   * price spread $50–$999 plus narrow bands for range-selectivity checks,
--   * amenity sets varied per row, with a rare 4-amenity combo on every 97th
--     row so "contains" filters stay selective,
--   * a rare full-text token ('zephyr') on every 97th row so text search is
--     selective rather than matching the whole table,
--   * one hot property carrying many non-overlapping bookings so the
--     availability-overlap query is property-selective.
--
-- The properties_location_update and properties_search_vector_update
-- triggers (migrations 00014/00033/00059) populate `location` and
-- `search_vector` automatically on INSERT.

-- ── Benchmark users ──────────────────────────────────────────────────────────

INSERT INTO users (id, email, password_hash)
VALUES ('00000000-0000-0000-0000-0000000000b0', 'bench-owner@example.invalid', NULL)
ON CONFLICT (id) DO NOTHING;

INSERT INTO users (id, email, password_hash)
SELECT
  ('00000000-0000-0000-0000-' || substr(md5('bench-tenant-' || i), 1, 12))::uuid,
  'bench-tenant-' || i || '@example.invalid',
  NULL
FROM generate_series(1, 40) AS i
ON CONFLICT (id) DO NOTHING;

-- ── Properties ───────────────────────────────────────────────────────────────

INSERT INTO properties (
  owner_id,
  title,
  description,
  city,
  country,
  price_per_night,
  status,
  max_guests,
  bedrooms,
  bathrooms,
  property_type,
  amenities,
  latitude,
  longitude,
  created_at
)
SELECT
  '00000000-0000-0000-0000-0000000000b0'::uuid,
  -- Rare token makes full-text queries selective (~1% of rows).
  CASE WHEN i % 97 = 0
       THEN 'Zephyr Benchmark Loft ' || i || ' in ' ||
            (ARRAY['Paris','Berlin','Tokyo','New York','London','Sydney','Cairo','Sao Paulo'])[1 + i % 8]
       ELSE 'Benchmark Property ' || i || ' in ' ||
            (ARRAY['Paris','Berlin','Tokyo','New York','London','Sydney','Cairo','Sao Paulo'])[1 + i % 8]
  END,
  'Spacious benchmark listing ' || i || ' with panoramic views and fast wifi.',
  (ARRAY['Paris','Berlin','Tokyo','New York','London','Sydney','Cairo','Sao Paulo'])[1 + i % 8],
  (ARRAY['FR','DE','JP','US','GB','AU','EG','BR'])[1 + i % 8],
  (50 + (i % 950))::numeric(10,2),
  'available',
  1 + i % 8,
  1 + i % 5,
  1 + i % 3,
  (ARRAY['Apartment','House','Villa','Condo','Studio','Cabin','Loft'])[1 + i % 7],
  CASE
    WHEN i % 97 = 0 THEN ARRAY['wifi','hot_tub','bbq','spa']::text[]
    WHEN i % 6 = 0  THEN ARRAY['wifi','pool','gym']::text[]
    WHEN i % 6 = 1  THEN ARRAY['parking','fireplace']::text[]
    WHEN i % 6 = 2  THEN ARRAY['air_conditioning','washer_dryer','kitchen']::text[]
    WHEN i % 6 = 3  THEN ARRAY['wifi']::text[]
    WHEN i % 6 = 4  THEN ARRAY['kitchen','garden','bbq']::text[]
    ELSE                 ARRAY['wifi','hot_tub']::text[]
  END,
  -- Cluster around 8 city centres; deterministic sub-degree jitter keeps the
  -- radius query selective while exercising the GIST index ordering.
  -- Scaling stays within the numeric(10,8)/(11,8) column ranges (< 100 degrees).
  (48.85 + (i % 8) * 5.0 + ((i % 1000) * 0.001))::numeric(10,8),
  (2.35  + (i % 8) * 12.0 + ((i % 1000) * 0.001))::numeric(11,8),
  NOW() - ((i % 365) || ' days')::interval
FROM generate_series(1, :row_count) AS i;

-- ── Bookings ─────────────────────────────────────────────────────────────────

-- Spread bookings across seeded properties (distinct date windows per row to
-- respect the booking overlap exclusion constraint).
WITH targets AS (
  SELECT p.id,
         row_number() OVER (ORDER BY p.created_at DESC, p.id) AS rn
  FROM properties p
  WHERE p.owner_id = '00000000-0000-0000-0000-0000000000b0'::uuid
)
INSERT INTO bookings (property_id, tenant_id, check_in, check_out, total_price, status)
SELECT
  t.id,
  ('00000000-0000-0000-0000-' || substr(md5('bench-tenant-' || ((t.rn % 40) + 1)), 1, 12))::uuid,
  DATE '2025-01-01' + ((t.rn * 7) % 300),
  DATE '2025-01-01' + ((t.rn * 7) % 300) + 2,
  500,
  CASE WHEN t.rn % 2 = 0 THEN 'confirmed' ELSE 'pending' END
FROM targets t
WHERE t.rn <= :booking_count;

-- One hot property with a dense, non-overlapping booking calendar so the
-- availability-overlap query is property_id-selective.
WITH hot AS (
  SELECT id
  FROM properties
  WHERE owner_id = '00000000-0000-0000-0000-0000000000b0'::uuid
  ORDER BY created_at DESC, id
  LIMIT 1
)
INSERT INTO bookings (property_id, tenant_id, check_in, check_out, total_price, status)
SELECT
  hot.id,
  ('00000000-0000-0000-0000-' || substr(md5('bench-tenant-' || ((n % 40) + 1)), 1, 12))::uuid,
  DATE '2026-01-01' + (n * 7),
  DATE '2026-01-01' + (n * 7) + 2,
  750,
  CASE WHEN n % 2 = 0 THEN 'confirmed' ELSE 'pending' END
FROM hot, generate_series(0, 149) AS n;

-- ── Statistics refresh ───────────────────────────────────────────────────────
-- Fresh planner statistics are part of the benchmark contract: without ANALYZE
-- the planner may legitimately pick a sequential scan for stale estimates.
ANALYZE properties;
ANALYZE bookings;
