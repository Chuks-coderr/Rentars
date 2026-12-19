# Backup & Restore — RPO/RTO Targets and Owners

This document defines the Recovery Point Objective (RPO) and Recovery Time
Objective (RTO) for each data store, documents backup sources and retention,
and records the responsible owner for each category. It is the companion to
the procedural detail in `docs/backup-restore-verification.md` and the
cross-component recovery runbook at `docs/RECOVERY_RUNBOOK.md §2`.

---

## Definitions

| Term | Definition |
|------|-----------|
| **RPO** | Recovery Point Objective — the maximum data-loss window acceptable after a failure. If backups run every 15 min, the worst-case RPO is 15 min. |
| **RTO** | Recovery Time Objective — the maximum time from detection of an outage to a verified, operational restore in an isolated environment. |

---

## Targets by data store

| # | Data store | RPO target | RTO target | Owner | Backup cadence | Backup location |
|---|-----------|-----------|-----------|-------|---------------|----------------|
| 1 | **Database** (Supabase/PostgreSQL — bookings, payments, users) | **15 min** | **30 min** to verified isolated restore | Database Owner (DBA) | Continuous PITR + daily snapshot | Supabase-managed + cross-region replica |
| 2 | **Object storage** (Supabase Storage — property images, evidence files) | **24 h** | **1 h** | Infrastructure Lead | Daily bucket snapshot | Supabase Storage snapshot + S3 mirror `rentars-property-images-mirror` |
| 3 | **Redis cache** | **0** (cache is derived; rebuildable) | **5 min** | Backend On-Call | None required — cache rebuilt from Postgres on cold start | n/a |
| 4 | **Smart contracts** (Soroban on Stellar) | **0** (on-chain state is permanent and immutable) | n/a — contracts cannot be "restored"; recovery = redeploy + repoint | Contracts Lead | WASM + ABI committed to `apps/contracts/` and tagged in every release manifest | `apps/contracts/` + `docs/releases/manifest-*.json` |
| 5 | **Configuration / secrets** | **1 h** (secrets versioned in provider on every change) | **1 h** | Security On-Call | Versioned in secrets manager on every change | Secrets manager (AWS Secrets Manager / Fly.io Secrets) |

---

## Automated backup validation

The restore drill (`scripts/backup-restore-drill.sh`) enforces the RPO and
RTO targets programmatically via two environment variables:

| Variable | Default | Meaning |
|---------|--------|--------|
| `DRILL_RPO_SECONDS` | `86400` (24 h) | Drill fails if the backup file is older than this many seconds. Set to `900` (15 min) when drilling against a live PITR-enabled database. |
| `DRILL_RTO_SECONDS` | `1800` (30 min) | Drill fails if the time from `pg_restore` start to validation complete exceeds this value. |

The scheduled `restore-drill` workflow (`.github/workflows/restore-drill.yml`)
sets both values explicitly so a configuration drift is caught immediately.

---

## Restore drill schedule and evidence

Restore drills run on two schedules:

| Trigger | Scope | Frequency | Workflow |
|---------|-------|-----------|---------|
| **Scheduled (CI)** | Sanitized schema + seed fixtures from `tests/fixtures/restore-drill/` | Every push + PR (`ci.yml` `restore-drill` job) | `.github/workflows/ci.yml` |
| **Scheduled (nonproduction DB)** | Sanitized nonproduction database (live-like data, no PII) | Weekly — Mondays 03:30 UTC | `.github/workflows/restore-drill.yml` |

Every drill produces a JSON report (`restore-drill-<id>.json`) uploaded as a
CI artifact (90-day retention). The report records:

- `status` — `passed` or `failed`
- `recovery.rto_seconds` — actual restore + validation duration
- `recovery.backup_age_seconds` — backup age (bounds RPO at drill time)
- Per-check results (checksum, decrypt, tables, extensions, RLS, references, write probe)
- Any remediation actions flagged by the drill script

A failed drill opens a GitHub issue automatically (label `drill-failed`). The
issue must have an owner and a due date before it is closed, and the
corresponding follow-up risk must be recorded in `docs/RECOVERY_RUNBOOK.md §7.2`.

---

## Drill results history

| Date | Trigger | RTO achieved | RPO (backup age) | Result | Report artifact | Issue |
|------|---------|-------------|-----------------|--------|----------------|-------|
| *(populate after first drill run)* | | | | | | |

After each drill, append a row. This table is the evidence reviewed at launch
readiness (see `LAUNCH_READINESS.md`).

---

## Responsible owners

| Category | Owner role | Accountability |
|---------|-----------|---------------|
| Database backup cadence and PITR config | Database Owner (DBA) | Ensures backups run on schedule and PITR window meets RPO |
| Restore drill results review | On-Call SRE | Reviews weekly drill report; files issues for failures |
| Security of backup encryption key | Security On-Call | Rotates `BACKUP_ENCRYPTION_KEY` on schedule; stores in secrets manager |
| Object storage snapshot validation | Infrastructure Lead | Verifies S3 mirror sync weekly |
| Drill schedule and issue triage | Incident Commander | Owns follow-up risk register in `RECOVERY_RUNBOOK.md §7.2` |

---

## See also

- `docs/backup-restore-verification.md` — full drill procedure and check descriptions
- `docs/RECOVERY_RUNBOOK.md §2` — RPO/RTO table for all components (database, storage, Redis, contracts, RPC, email, frontend)
- `docs/RECOVERY_RUNBOOK.md §6` — nonproduction monthly drill phases
- `scripts/backup-restore-drill.sh` — drill implementation
- `.github/workflows/restore-drill.yml` — scheduled drill workflow
- `.github/workflows/ci.yml` (`restore-drill` job) — PR-gate drill
