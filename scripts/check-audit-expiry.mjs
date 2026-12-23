#!/usr/bin/env node
/**
 * check-audit-expiry.mjs
 *
 * Scans advisory-suppression files for expired entries.
 * Files checked:
 *   - apps/contracts/.cargo/audit.toml  (Rust/RUSTSEC)
 *   - .trivyignore                      (container CVEs)
 *   - docs/security-exceptions.md       (manual register, not enforced by tools)
 *
 * Exits 1 if any entry has an expiry date that is today or in the past.
 * Exits 0 when all entries are unexpired or no suppression files exist.
 *
 * Usage:
 *   node scripts/check-audit-expiry.mjs
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);

let expired = 0;
let checked = 0;

function checkDate(label, dateStr, source) {
  if (!dateStr) return;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) {
    console.warn(`  WARN  ${label}: unparseable expiry date "${dateStr}" in ${source}`);
    return;
  }
  checked++;
  if (d <= TODAY) {
    console.error(`  EXPIRED  ${label}: expiry was ${dateStr} — update or remove entry in ${source}`);
    expired++;
  } else {
    const daysLeft = Math.ceil((d - TODAY) / 86400000);
    if (daysLeft <= 14) {
      console.warn(`  EXPIRING SOON  ${label}: expires ${dateStr} (${daysLeft} days) in ${source}`);
    } else {
      console.log(`  ok  ${label}: expires ${dateStr} in ${source}`);
    }
  }
}

// ── .trivyignore ──────────────────────────────────────────────────────────────
const trivyPath = resolve(ROOT, '.trivyignore');
if (existsSync(trivyPath)) {
  const lines = readFileSync(trivyPath, 'utf8').split('\n');
  let currentReason = '';
  for (const line of lines) {
    const reasonMatch = line.match(/EXPIRES:\s*(\d{4}-\d{2}-\d{2})/);
    if (reasonMatch) currentReason = reasonMatch[1];
    // CVE lines start with CVE- or GHSA-
    const cveMatch = line.match(/^(CVE-\S+|GHSA-\S+)/);
    if (cveMatch) {
      checkDate(cveMatch[1], currentReason || null, '.trivyignore');
      currentReason = '';
    }
  }
}

// ── apps/contracts/.cargo/audit.toml ─────────────────────────────────────────
const auditTomlPath = resolve(ROOT, 'apps/contracts/.cargo/audit.toml');
if (existsSync(auditTomlPath)) {
  const content = readFileSync(auditTomlPath, 'utf8');
  // Match TOML [[advisories.ignore]] entries: id = "RUSTSEC-..." + expires = "..."
  const blocks = content.split(/\[\[advisories\.ignore\]\]/);
  for (const block of blocks.slice(1)) {
    const idMatch = block.match(/id\s*=\s*"([^"]+)"/);
    const expiresMatch = block.match(/expires\s*=\s*"([^"]+)"/);
    if (idMatch) {
      checkDate(idMatch[1], expiresMatch ? expiresMatch[1] : null, 'apps/contracts/.cargo/audit.toml');
    }
  }
}

// ── docs/security-exceptions.md ──────────────────────────────────────────────
// Scan for expiry dates in table rows of the form: | YYYY-MM-DD | ...
const secExPath = resolve(ROOT, 'docs/security-exceptions.md');
if (existsSync(secExPath)) {
  const lines = readFileSync(secExPath, 'utf8').split('\n');
  for (const line of lines) {
    // Table row containing an expiry date in a column
    const dateMatch = line.match(/\|\s*(\d{4}-\d{2}-\d{2})\s*\|/);
    const idMatch = line.match(/(CVE-\S+|RUSTSEC-\S+|GHSA-\S+)/);
    if (dateMatch && idMatch) {
      checkDate(idMatch[1], dateMatch[1], 'docs/security-exceptions.md');
    }
  }
}

console.log('');
if (checked === 0) {
  console.log('No advisory suppressions found — nothing to check.');
  process.exit(0);
}

if (expired > 0) {
  console.error(
    `\x1b[31m${expired} expired suppression(s) found.\x1b[0m ` +
    'Each must be remediated or re-justified with a new expiry date. ' +
    'See docs/security-exceptions.md for the process.'
  );
  process.exit(1);
}

console.log(`\x1b[32mAll ${checked} advisory suppression(s) are within their expiry dates.\x1b[0m`);
