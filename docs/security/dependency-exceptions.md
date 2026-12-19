# Dependency Exception Register

This file is the authoritative register of active suppressions for dependency
advisory findings that cannot be remediated within the standard response window.

**Process:** See `docs/security-exceptions.md` for the full exception process,
including how to raise an issue, get approval, and configure per-tool suppressions.

**Expiry policy:** No exception may exceed 90 days. Expired entries cause the
`audit-exceptions-expiry` CI job to fail. The Security On-Call reviews all entries
at the quarterly review and must either close them (patch applied) or re-justify
with a new expiry date.

**Response windows** (from `DEPLOYMENT.md §7.10.4`):

| Severity | Window |
|---------|--------|
| Critical | 24 hours |
| High | 7 days |
| Moderate | 30 days |
| Low | Next quarterly review |

---

## Active exceptions

*No active exceptions. Add entries in the table below when a finding cannot be
remediated within its response window.*

| ID | Tool | Package | Severity | Reason | Compensating control | Owner | Expires | Issue |
|----|------|---------|---------|--------|---------------------|-------|---------|-------|

---

## Closed exceptions

| ID | Tool | Package | Severity | Closed date | Resolution |
|----|------|---------|---------|------------|-----------|

---

## How to add an entry

1. Open a GitHub issue with label `security-exception` containing all fields
   from `docs/security-exceptions.md §Raising an exception`.
2. Get maintainer approval.
3. Add a row to the **Active exceptions** table above.
4. Add the corresponding suppression in the tool-specific config:
   - **Yarn/npm:** add to `.yarn-audit-suppressions.json` (root or workspace)
   - **Cargo:** add `[[advisories.ignore]]` block in `apps/contracts/.cargo/audit.toml`
   - **Trivy:** add CVE line to `.trivyignore` with `# EXPIRES: YYYY-MM-DD` comment
5. Set `Expires` to no more than 90 days from today.
6. When the upstream patch is released, remove the row, remove the tool
   suppression, and move the entry to **Closed exceptions**.
