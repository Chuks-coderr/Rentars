# Database-level search plan benchmark

This directory contains the SQL-driven companion to
`apps/backend/tests/search-benchmark.test.ts` (the Supabase-client JS benchmark).

## What it proves

Index existence alone does not prove the production query shape uses those
indexes or stays within acceptable cost. This benchmark:

1. Applies the **full migration chain** (`database/setup.sql`) to a scratch
   database, so it validates the schema an environment would really have —
   including the `exec_explain` RPC from migration `00100`.
2. Seeds a **reproducible synthetic dataset** (`search-plan-benchmark.sql`):
   property rows clustered around 8 geographic centres with deterministic
   jitter, prices spread `$50–$999` with narrow selective bands, varied
   amenity arrays with a rare 4-amenity combo every 97th row, a rare
   full-text token (`zephyr`) every 97th row, and one hot property with a
   dense non-overlapping booking calendar. No production data is used.
3. Runs `ANALYZE` after seeding — fresh planner statistics are part of the
   benchmark contract.
4. Captures `EXPLAIN` plans for the principal search combinations and asserts
   **broad plan properties** (index-name regex match, absence of `Seq Scan`),
   never exact cost numbers, so PostgreSQL minor-version cost-model changes do
   not flip the benchmark.

## Scenario → expected index

| Scenario | Representative query | Expected index (regex) | Default-planner Seq Scan? |
|---|---|---|---|
| Full-text search | `search_vector @@ plainto_tsquery('english','zephyr')` | `idx_properties_search_vector_gin` | must be absent |
| Geospatial radius | `ST_DWithin(location, point, 25 000 m)` | `idx_properties_(location_gist\|geolocation)` | must be absent |
| Amenities contains | `amenities @> ARRAY['hot_tub','bbq','spa']` | `idx_properties_amenities_gin` | must be absent |
| Price range | `price_per_night BETWEEN 100 AND 102` | `idx_properties_(price_per_night\|status_price)` | must be absent |
| Combined filters | status + full-text + price band + amenity | GIN bitmap path (`idx_properties_search_vector_gin`) | must be absent |
| Booking availability overlap | `property_id = X AND status IN (...) AND check_in < :end AND check_out > :start` | `idx_bookings_property*` | must be absent |
| Available listings feed | `status = 'available' ORDER BY created_at DESC LIMIT 20` | `idx_properties_(status\|status_price\|owner_status)` | backstop only (non-selective filter) |

Two assertion layers per scenario:

- **Default planner**: the plan for a *selective* representative query must not
  contain `Seq Scan`. A violation here is a real plan regression.
- **`enable_seqscan=off` backstop**: proves the expected index exists, is
  usable by this query shape, and has not been renamed or dropped. If the
  planner still sequential-scans with seq scans disabled, the index is gone
  or inapplicable.

## Running locally

```bash
docker run -d -e POSTGRES_PASSWORD=postgres -p 55433:5432 supabase/postgres:15.6.1.117

cd apps/backend/tests/db
PGHOST=127.0.0.1 PGPORT=55433 PGUSER=postgres PGPASSWORD=postgres \
  SEARCH_BENCH_ROWS=20000 ./run-search-plan-benchmark.sh
```

Knobs:

- `SEARCH_BENCH_ROWS` — seeded property count (default 20000; raise for
  stricter plan pressure).
- `SEARCH_BENCH_BOOKINGS` — spread booking count (default 4000).
- `SEARCH_BENCH_DB` — scratch database name (default `search_plan_benchmark`).
- `SEARCH_BENCH_KEEP_DB=1` — keep the scratch database after a *pass* for
  inspection; failures always keep it.

## CI / scheduled validation

`.github/workflows/search-plan-validation.yml` runs the same script weekly
(Monday 04:00 UTC) and on demand against an isolated `supabase/postgres`
service container. Treat any scheduled failure as a plan regression until the
plan output shows otherwise.

## Rerun policy

Re-run this benchmark (and update the scenario table above) whenever:

- a search index is created, dropped, or renamed,
- a filtered column's type changes,
- a new principal search filter combination ships,
- the geospatial or full-text query shape in
  `src/services/propertySearch.service.ts` changes materially.

The JS benchmark (`bun run test:search-benchmark`) covers the same query
shapes through the Supabase client with timing guards and `exec_explain`
plan assertions; this SQL benchmark additionally validates schema parity of
the migration chain itself.
