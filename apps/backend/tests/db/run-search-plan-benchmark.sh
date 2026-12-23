#!/usr/bin/env bash
# Search query-plan benchmark (EXPLAIN invariants) against a scratch database.
#
# What this proves
# ────────────────
#   1. The principal search queries resolve through the documented indexes
#      (full-text GIN, geospatial GIST, amenities GIN, price B-tree, booking
#      date/status composites) rather than sequential scans.
#   2. The plan invariants hold at default planner settings for *selective*
#      representative queries, and with enable_seqscan=off as an index-usability
#      backstop for the non-selective ones (e.g. plain status filters).
#   3. The seed dataset is fully reproducible from SQL — no production data.
#
# Assertions are deliberately broad (node shape + index name regex), never
# brittle exact cost numbers, so PostgreSQL minor-version cost model changes
# do not flip the benchmark.
#
# Rerun policy: run after any material schema or index change (new/renamed
# index, column type change, new search filter), and weekly from CI via
# .github/workflows/search-plan-validation.yml.
#
# Requires psql and PGHOST/PGPORT/PGUSER/PGPASSWORD for a superuser-like role
# (the seed needs CREATE EXTENSION postgis via setup.sql).
#
# Local run against the CI-equivalent image:
#   docker run -d -e POSTGRES_PASSWORD=postgres -p 55433:5432 supabase/postgres:15.6.1.117
#   cd apps/backend/tests/db
#   PGHOST=127.0.0.1 PGPORT=55433 PGUSER=postgres PGPASSWORD=postgres \
#     SEARCH_BENCH_ROWS=20000 ./run-search-plan-benchmark.sh
#
# Companion JS benchmark (Supabase-client path, timing guards):
#   cd apps/backend && bun run test:search-benchmark

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SETUP="$(cd "$HERE/../../database" && pwd)/setup.sql"
SEED="${HERE}/search-plan-benchmark.sql"
DB="${SEARCH_PLAN_DB:-search_plan_benchmark}"
ROWS="${SEARCH_BENCH_ROWS:-20000}"
BOOKINGS="${SEARCH_BENCH_BOOKINGS:-4000}"
OWNER='00000000-0000-0000-0000-0000000000b0'

KEEP_DB_ON_FAILURE="${SEARCH_BENCH_KEEP_DB:-}"
STATUS=0

note() { echo "[search-plan] $*"; }

cleanup() {
  if [[ "$STATUS" -ne 0 || -n "$KEEP_DB_ON_FAILURE" ]]; then
    note "keeping database '${DB}' for inspection (drop it with: psql -d postgres -c 'DROP DATABASE ${DB}')"
  else
    psql -d postgres -q -c "DROP DATABASE IF EXISTS ${DB}" >/dev/null
  fi
}
trap cleanup EXIT

# ── Provision scratch database with the full migration chain ─────────────────
psql -d postgres -v ON_ERROR_STOP=1 -q \
  -c "DROP DATABASE IF EXISTS ${DB}" \
  -c "CREATE DATABASE ${DB}"

note "applying full migration chain (database/setup.sql) to '${DB}'"
psql -d "${DB}" -v ON_ERROR_STOP=1 -q -f "${SETUP}"

# ── Seed reproducible dataset ────────────────────────────────────────────────
note "seeding ${ROWS} properties / ${BOOKINGS} spread bookings (+150 hot-property bookings)"
psql -d "${DB}" -v ON_ERROR_STOP=1 -q \
  -v row_count="${ROWS}" -v booking_count="${BOOKINGS}" \
  -f "${SEED}"

# ── Seed sanity assertions ───────────────────────────────────────────────────
prop_count="$(psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM properties WHERE owner_id = '${OWNER}'")"
if [[ "${prop_count}" != "${ROWS}" ]]; then
  note "FAIL: expected ${ROWS} seeded properties, found ${prop_count}"
  STATUS=1; exit 1
fi

fts_rows="$(psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM properties WHERE search_vector @@ plainto_tsquery('english','zephyr')")"
amen_rows="$(psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM properties WHERE amenities @> ARRAY['hot_tub','bbq','spa']::text[]")"
loc_rows="$(psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM properties WHERE location IS NOT NULL")"
note "seed sanity: properties=${prop_count} fts('zephyr')=${fts_rows} amenities(rare combo)=${amen_rows} geocoded=${loc_rows}"
if [[ "${loc_rows}" != "${ROWS}" ]]; then
  note "FAIL: location trigger did not populate every seeded row (${loc_rows}/${ROWS})"
  STATUS=1; exit 1
fi

# ── Helper: run one EXPLAIN and echo the plan text ────────────────────────────
plan_for()  { psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c "EXPLAIN (COSTS OFF) $1"; }
plan_forced() { psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c "SET enable_seqscan=off; EXPLAIN (COSTS OFF) $1"; }

# assert_no_seqscan <label> <sql>
assert_no_seqscan() {
  local label="$1" sql="$2" plan
  plan="$(plan_for "${sql}")"
  echo "--- ${label} (default planner) ---"; echo "${plan}"; echo "---"
  if echo "${plan}" | grep -q 'Seq Scan'; then
    note "FAIL: ${label} degraded to a sequential scan at default planner settings"
    STATUS=1
  else
    note "PASS: ${label} — no sequential scan at default planner settings"
  fi
}

# assert_index <label> <sql> <index-name-regex>
assert_index() {
  local label="$1" sql="$2" idx="$3" plan
  plan="$(plan_forced "${sql}")"
  if echo "${plan}" | grep -q 'Seq Scan'; then
    echo "--- ${label} (forced index) ---"; echo "${plan}"; echo "---"
    note "FAIL: ${label} still sequential even with enable_seqscan=off — expected index matching /${idx}/"
    STATUS=1
  elif ! echo "${plan}" | grep -Eq "${idx}"; then
    echo "--- ${label} (forced index) ---"; echo "${plan}"; echo "---"
    note "FAIL: ${label} used no index matching /${idx}/ (index missing, renamed, or unusable)"
    STATUS=1
  else
    note "PASS: ${label} — resolves through index matching /${idx}/"
  fi
}

# ── Search RPC/function presence (plan checks cannot replace existence) ──────
for sig in \
  'search_nearby_properties(decimal,decimal,integer)' \
  'search_properties_ranked(text,integer,integer)' \
  'get_search_suggestions(text,integer)' \
  'exec_explain(text,jsonb)'
do
  present="$(psql -d "${DB}" -At -v ON_ERROR_STOP=1 -c "SELECT to_regprocedure('${sig}') IS NOT NULL")"
  if [[ "$present" != "t" ]]; then
    note "FAIL: expected SQL function ${sig} is missing after full migration chain"
    STATUS=1
  else
    note "PASS: function ${sig} present"
  fi
done

# ── Scenario queries (mirror the service-layer principal combinations) ───────

Q_FTS="SELECT id FROM properties WHERE search_vector @@ plainto_tsquery('english','zephyr')"
IDX_FTS='idx_properties_search_vector_gin'

Q_RADIUS="SELECT id FROM properties WHERE location IS NOT NULL AND ST_DWithin(location, ST_Point(2.3522,48.8566)::geography, 25000)"
IDX_RADIUS='idx_properties_(location_gist|geolocation)'

Q_AMEN="SELECT id FROM properties WHERE amenities @> ARRAY['hot_tub','bbq','spa']::text[]"
IDX_AMEN='idx_properties_amenities_gin'

Q_PRICE="SELECT id FROM properties WHERE price_per_night BETWEEN 100 AND 102"
IDX_PRICE='idx_properties_(price_per_night|status_price)'

Q_COMBINED="SELECT id FROM properties WHERE status = 'available' AND search_vector @@ plainto_tsquery('english','zephyr') AND price_per_night BETWEEN 100 AND 400 AND amenities @> ARRAY['wifi']::text[]"

Q_BOOKINGS="SELECT id FROM bookings WHERE property_id = (SELECT id FROM properties WHERE owner_id = '${OWNER}' ORDER BY created_at DESC, id LIMIT 1) AND status IN ('pending','confirmed') AND check_in < DATE '2026-01-10' AND check_out > DATE '2026-01-03'"
IDX_BOOKINGS='idx_bookings_property'

assert_no_seqscan "full-text search"            "${Q_FTS}"
assert_index     "full-text search (index)"      "${Q_FTS}" "${IDX_FTS}"

assert_no_seqscan "geospatial radius search"    "${Q_RADIUS}"
assert_index     "geospatial radius (index)"     "${Q_RADIUS}" "${IDX_RADIUS}"

assert_no_seqscan "amenities contains filter"    "${Q_AMEN}"
assert_index     "amenities contains (index)"    "${Q_AMEN}" "${IDX_AMEN}"

assert_no_seqscan "price range filter"           "${Q_PRICE}"
assert_index     "price range (index)"           "${Q_PRICE}" "${IDX_PRICE}"

assert_no_seqscan "combined text+price+amenities" "${Q_COMBINED}"
assert_index     "combined filters (index)"      "${Q_COMBINED}" "${IDX_FTS}"

assert_no_seqscan "booking availability overlap" "${Q_BOOKINGS}"
assert_index     "booking overlap (index)"       "${Q_BOOKINGS}" "${IDX_BOOKINGS}"

# Non-selective availability listing: index-usability backstop only.
assert_index "available-listings status filter (index)" \
  "SELECT id FROM properties WHERE status = 'available' ORDER BY created_at DESC LIMIT 20" \
  'idx_properties_(status|status_price|owner_status)'

if [[ "$STATUS" -ne 0 ]]; then
  note "FAIL: one or more query-plan invariants were violated — see plans above"
  exit 1
fi

note "PASS: all search query-plan invariants held on ${ROWS} seeded rows"
