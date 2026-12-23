#!/usr/bin/env node
/**
 * check-workspaces.mjs
 *
 * Verifies that the correct package manager CLI is available for each
 * workspace and that the expected lockfiles are present. Exits 1 if any
 * check fails.  Called by the root `check:workspaces` npm script and the
 * `runtime-check` CI job.
 *
 * Usage:
 *   node scripts/check-workspaces.mjs
 */

import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

let errors = 0;

function pass(msg) {
  console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
}

function fail(msg) {
  console.error(`  \x1b[31m✗\x1b[0m ${msg}`);
  errors++;
}

function checkCommand(cmd) {
  try {
    const out = execSync(`${cmd} --version`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    return out;
  } catch {
    return null;
  }
}

function checkLockfile(rel) {
  const abs = resolve(ROOT, rel);
  if (existsSync(abs)) {
    pass(`Lockfile present: ${rel}`);
    return true;
  } else {
    fail(`Lockfile MISSING: ${rel}  — run the correct install command and commit the lockfile`);
    return false;
  }
}

console.log('\nChecking workspace package manager requirements...\n');

// ── Yarn (root + apps/web) ───────────────────────────────────────────────────
const yarnVersion = checkCommand('yarn');
if (yarnVersion) {
  pass(`yarn ${yarnVersion} (required for root and apps/web)`);
} else {
  fail('yarn not found — install via: corepack enable && corepack prepare yarn@1.22.22 --activate');
}

checkLockfile('yarn.lock');
checkLockfile('apps/web/yarn.lock');

// ── Bun (apps/backend) ───────────────────────────────────────────────────────
const bunVersion = checkCommand('bun');
if (bunVersion) {
  pass(`bun ${bunVersion} (required for apps/backend)`);
} else {
  fail('bun not found — install via: curl -fsSL https://bun.sh/install | bash');
}

// bun.lock is the lockfile format for Bun >= 1.1.0
const backendLock = existsSync(resolve(ROOT, 'apps/backend/bun.lock'));
const backendLockb = existsSync(resolve(ROOT, 'apps/backend/bun.lockb'));
if (backendLock) {
  pass('Lockfile present: apps/backend/bun.lock');
} else if (backendLockb) {
  pass('Lockfile present: apps/backend/bun.lockb (legacy binary format)');
} else {
  fail('Lockfile MISSING: apps/backend/bun.lock  — run: cd apps/backend && bun install');
  errors++;
}

// ── Cargo (apps/contracts) ────────────────────────────────────────────────────
const cargoVersion = checkCommand('cargo');
if (cargoVersion) {
  pass(`cargo ${cargoVersion} (required for apps/contracts)`);
} else {
  // Cargo is optional for contributors not working on contracts
  console.log('  \x1b[33m-\x1b[0m cargo not found (only required for apps/contracts)');
}

checkLockfile('apps/contracts/Cargo.lock');

// ── Summary ───────────────────────────────────────────────────────────────────
console.log('');
if (errors > 0) {
  console.error(`\x1b[31mWorkspace check FAILED: ${errors} issue(s) found.\x1b[0m`);
  console.error('See docs/PACKAGE_MANAGERS.md for the correct install sequence.');
  process.exit(1);
}

console.log('\x1b[32mAll workspace checks passed.\x1b[0m');
