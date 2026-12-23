# docs/security/

Security-focused documentation for the Rentars platform.

| File | Purpose |
|------|---------|
| `dependency-exceptions.md` | Active register of advisory suppressions with owner, expiry date, and compensating control |

## Related

- `docs/security-exceptions.md` — the process for raising and approving a new exception
- `.github/workflows/security-scan.yml` — secret scanning, dependency audits, container scanning, and expiry enforcement
- `.github/workflows/dependency-audit.yml` — per-manifest dependency audit triggered on lockfile changes and nightly
- `.github/dependabot.yml` — automated grouped patch/minor PRs and major-version separation
- `DEPLOYMENT.md §7.10` — full dependency update strategy, cadence, severity-response SLAs, and verification commands
