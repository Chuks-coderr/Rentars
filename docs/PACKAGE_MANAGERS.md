# Package Manager Strategy

This document is the authoritative reference for which package manager to use
in each workspace, what lockfiles are committed, and how CI installs
dependencies. Read it before running `install` in any workspace.

---

## Supported toolchain versions

| Tool | Pinned version | Applies to |
|------|---------------|-----------|
| Node.js | 20.18.0 | All workspaces (`.nvmrc`, `.tool-versions`) |
| Bun | 1.1.38 | `apps/backend` only |
| Yarn Classic | 1.22.x (`packageManager: yarn@1.22.22`) | Root workspace, `apps/web` |
| Rust / Cargo | 1.82.0 | `apps/contracts` only (`.tool-versions`, `rust-toolchain.toml`) |

If your installed version differs, use a version manager (`.nvmrc` → `nvm`,
`.tool-versions` → `asdf`, `rustup` for Rust).

---

## Workspace install commands

### Root workspace (workspace orchestration, Biome, concurrently)

```bash
# Install root devDependencies only — do NOT use npm or bun at the root.
yarn install --frozen-lockfile
```

Lockfile committed: `yarn.lock` (root).

The root workspace uses **Yarn Classic (1.x)** because it manages the workspace
layout (`packages: ["apps/*"]`). The root `package.json` does **not** contain
application dependencies; it holds only devDependencies used by root scripts
(Biome, concurrently).

### `apps/backend` (Bun runtime, Express API)

```bash
cd apps/backend
bun install --frozen-lockfile
```

Lockfile committed: `apps/backend/bun.lock`.

Backend uses **Bun** for all install, run, and test operations. Never run
`yarn install` or `npm install` inside `apps/backend`.

### `apps/web` (Next.js, Yarn workspace member)

```bash
cd apps/web
yarn install --frozen-lockfile
```

Lockfile committed: `apps/web/yarn.lock`.

The web workspace is a Yarn workspace member. Run `yarn install` from either
the repo root (which also installs the root deps) or directly in `apps/web`.
Never run `bun install` or `npm install` inside `apps/web`.

### `apps/contracts` (Rust / Cargo)

```bash
cd apps/contracts
cargo build --target wasm32-unknown-unknown --release --workspace
```

Lockfile committed: `apps/contracts/Cargo.lock`.

Rust toolchain is managed by `rust-toolchain.toml` (channel 1.82.0). Do not
edit the lockfile by hand; it is updated automatically by `cargo update`.

---

## CI install sequence

The `runtime-check` job in `.github/workflows/ci.yml` performs the canonical
install sequence used to validate every PR:

```bash
# 1. Root and web workspace (Yarn)
yarn install --frozen-lockfile          # root
cd apps/web && yarn install --frozen-lockfile

# 2. Backend workspace (Bun)
cd apps/backend && bun install --frozen-lockfile
```

All installs use frozen lockfiles. A lockfile drift (manifest updated but
lockfile not regenerated) fails the build immediately.

---

## Updating dependencies

### Patch/minor updates (automated via Dependabot)

Dependabot opens grouped PRs for patch and minor updates in `apps/web` (Yarn)
and `apps/backend` (Bun). These PRs require the relevant test suite to pass
before merging.

### Major updates (manual)

Major-version bumps for framework packages (Next.js, React, Bun runtime,
Soroban SDK, Freighter, Supabase client) must be opened as individual PRs with:
- Release notes and breaking-change notes attached
- Relevant test suite passing
- Reviewer sign-off from the component owner

### After editing a manifest

Regenerate the lockfile before pushing:

```bash
# Backend
cd apps/backend && bun install

# Web
cd apps/web && yarn install

# Contracts
cd apps/contracts && cargo update
```

Commit the updated lockfile in the same PR as the manifest change.

---

## Lockfiles committed

| Workspace | Lockfile | Manager |
|-----------|---------|---------|
| Root | `yarn.lock` | Yarn Classic 1.x |
| `apps/web` | `apps/web/yarn.lock` | Yarn Classic 1.x |
| `apps/backend` | `apps/backend/bun.lock` | Bun |
| `apps/contracts` | `apps/contracts/Cargo.lock` | Cargo |

`package-lock.json` and `bun.lockb` are excluded by `.gitignore`. npm is not a
supported package manager in any workspace.

---

## What NOT to do

| Action | Why it is wrong |
|--------|----------------|
| `npm install` at root or in any workspace | npm is not supported; produces an `npm-shrinkwrap.json` or `package-lock.json` that conflicts with Yarn/Bun |
| `bun install` at root | Root uses Yarn workspaces; Bun at the root ignores the workspace layout |
| `yarn install` in `apps/backend` | Backend uses Bun; Yarn produces a `yarn.lock` that conflicts with `bun.lock` |
| `bun install` in `apps/web` | Web is a Yarn workspace member; using Bun there breaks the workspace hoisting |
| `cargo install` without `--locked` for workspace tools | Breaks reproducibility |
| Committing a generated `package-lock.json` | npm is not the supported manager; remove it and re-install with the correct tool |

---

## Troubleshooting

### `error: lockfile version X requires a newer version of Cargo`

Your local `cargo` is older than 1.82.0. Run `rustup update stable` or use
the version from `.tool-versions` via `asdf`.

### `error Lockfile was not up-to-date`

You edited `package.json` but did not run `yarn install` to update `yarn.lock`.
Run `yarn install` and commit the new lockfile.

### `bun: lockfile is out of date`

You edited `apps/backend/package.json` but did not run `bun install` to update
`bun.lock`. Run `bun install` in `apps/backend` and commit the lockfile.

### `yarn: command not found` on a fresh machine

Install Yarn Classic via Corepack (ships with Node.js ≥ 16):

```bash
corepack enable
corepack prepare yarn@1.22.22 --activate
```

Or via npm: `npm install -g yarn@1.22.22`

### `bun: command not found`

Install Bun: `curl -fsSL https://bun.sh/install | bash`
