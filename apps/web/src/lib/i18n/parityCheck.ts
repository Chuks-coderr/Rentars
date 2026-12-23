import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export interface LocaleFile {
  locale: string;
  path: string;
  data: Record<string, unknown>;
}

export interface ParityIssue {
  type:
    | 'missing-key'
    | 'extra-key'
    | 'placeholder-mismatch'
    | 'plural-mismatch'
    | 'empty-value'
    | 'invalid-json';
  locale: string;
  key?: string;
  message: string;
}

export interface ParityResult {
  ok: boolean;
  issues: ParityIssue[];
  locales: string[];
  keyCount: number;
}

export const SUPPORTED_LOCALES = ['en', 'es', 'fr', 'pt'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;

function flatten(
  input: Record<string, unknown>,
  prefix = '',
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(input)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value as Record<string, unknown>, fullKey, out);
    } else if (typeof value === 'string') {
      out[fullKey] = value;
    } else if (value !== undefined && value !== null) {
      out[fullKey] = String(value);
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(value)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found).sort();
}

function pluralBaseKey(key: string): string | null {
  const match = PLURAL_SUFFIX_RE.exec(key);
  if (!match) return null;
  return key.slice(0, key.length - match[0].length);
}

function collectPluralGroups(flat: Record<string, string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const key of Object.keys(flat)) {
    const base = pluralBaseKey(key);
    if (!base) continue;
    const list = groups.get(base) ?? [];
    list.push(key);
    groups.set(base, list);
  }
  return groups;
}

function loadLocaleFile(locale: string, filePath: string): LocaleFile | ParityIssue {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return { locale, path: filePath, data: parsed };
  } catch (err) {
    return {
      type: 'invalid-json',
      locale,
      message: `Failed to parse locale file ${filePath}: ${(err as Error).message}`,
    };
  }
}

function findLocaleFiles(localesDir: string): Map<string, string> {
  const result = new Map<string, string>();
  const entries = readdirSync(localesDir);
  for (const entry of entries) {
    const full = join(localesDir, entry);
    if (!statSync(full).isFile()) continue;
    if (!entry.endsWith('.json')) continue;
    const locale = entry.replace(/\.json$/, '');
    result.set(locale, full);
  }
  return result;
}

export function checkLocaleParity(localesDir: string): ParityResult {
  const issues: ParityIssue[] = [];
  const files = findLocaleFiles(localesDir);

  for (const locale of SUPPORTED_LOCALES) {
    if (!files.has(locale)) {
      issues.push({
        type: 'missing-key',
        locale,
        message: `Missing locale file for "${locale}" in ${localesDir}`,
      });
    }
  }

  const loaded: LocaleFile[] = [];
  for (const locale of SUPPORTED_LOCALES) {
    const filePath = files.get(locale);
    if (!filePath) continue;
    const loadedOrIssue = loadLocaleFile(locale, filePath);
    if ('type' in loadedOrIssue) {
      issues.push(loadedOrIssue);
    } else {
      loaded.push(loadedOrIssue);
    }
  }

  if (loaded.length === 0) {
    return { ok: false, issues, locales: [], keyCount: 0 };
  }

  const flattened = new Map<string, Record<string, string>>();
  for (const file of loaded) {
    flattened.set(file.locale, flatten(file.data));
  }

  const referenceLocale = 'en';
  const reference = flattened.get(referenceLocale) ?? flattened.get(loaded[0].locale)!;
  const referenceKeys = new Set(Object.keys(reference));

  for (const file of loaded) {
    const flat = flattened.get(file.locale)!;
    const keys = new Set(Object.keys(flat));

    for (const key of referenceKeys) {
      if (!keys.has(key)) {
        issues.push({
          type: 'missing-key',
          locale: file.locale,
          key,
          message: `[${file.locale}] missing key "${key}"`,
        });
      }
    }

    for (const key of keys) {
      if (!referenceKeys.has(key)) {
        issues.push({
          type: 'extra-key',
          locale: file.locale,
          key,
          message: `[${file.locale}] extra key "${key}" not present in "${referenceLocale}"`,
        });
      }
    }

    for (const key of keys) {
      const value = flat[key];
      if (typeof value === 'string' && value.trim() === '') {
        issues.push({
          type: 'empty-value',
          locale: file.locale,
          key,
          message: `[${file.locale}] key "${key}" has an empty value`,
        });
      }
    }

    for (const key of keys) {
      if (!referenceKeys.has(key)) continue;
      const refValue = reference[key];
      const value = flat[key];
      if (typeof refValue !== 'string' || typeof value !== 'string') continue;
      const refPlaceholders = extractPlaceholders(refValue);
      const placeholders = extractPlaceholders(value);
      if (refPlaceholders.join(',') !== placeholders.join(',')) {
        issues.push({
          type: 'placeholder-mismatch',
          locale: file.locale,
          key,
          message: `[${file.locale}] key "${key}" placeholders [${placeholders.join(', ')}] do not match "${referenceLocale}" [${refPlaceholders.join(', ')}]`,
        });
      }
    }

    const refPluralGroups = collectPluralGroups(reference);
    const pluralGroups = collectPluralGroups(flat);
    for (const [base, refForms] of refPluralGroups) {
      const forms = pluralGroups.get(base);
      if (!forms) {
        issues.push({
          type: 'plural-mismatch',
          locale: file.locale,
          key: base,
          message: `[${file.locale}] missing plural group "${base}" present in "${referenceLocale}"`,
        });
        continue;
      }
      const refSuffixes = refForms.map((k) => k.slice(base.length)).sort();
      const suffixes = forms.map((k) => k.slice(base.length)).sort();
      if (refSuffixes.join(',') !== suffixes.join(',')) {
        issues.push({
          type: 'plural-mismatch',
          locale: file.locale,
          key: base,
          message: `[${file.locale}] plural group "${base}" forms [${suffixes.join(', ')}] do not match "${referenceLocale}" [${refSuffixes.join(', ')}]`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    locales: loaded.map((l) => l.locale),
    keyCount: referenceKeys.size,
  };
}

export function formatParityReport(result: ParityResult, localesDir?: string): string {
  const lines: string[] = [];
  const dirLabel = localesDir ? ` (${relative(process.cwd(), resolve(localesDir))})` : '';
  if (result.ok) {
    lines.push(
      `i18n parity check passed${dirLabel}: ${result.locales.join(', ')} — ${result.keyCount} keys in sync.`,
    );
    return lines.join('\n');
  }
  lines.push(`i18n parity check failed${dirLabel}: ${result.issues.length} issue(s) found.`);
  for (const issue of result.issues) {
    lines.push(`  - [${issue.type}] ${issue.message}`);
  }
  return lines.join('\n');
}

export function assertLocaleParity(localesDir: string): void {
  const result = checkLocaleParity(localesDir);
  if (!result.ok) {
    throw new Error(formatParityReport(result, localesDir));
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = resolve(entry);
    const resolvedSelf = resolve(new URL(import.meta.url).pathname);
    return resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const defaultDir = resolve(process.cwd(), 'src/lib/i18n/locales');
  const argDir = process.argv[2];
  const localesDir = argDir ? resolve(process.cwd(), argDir) : defaultDir;
  const result = checkLocaleParity(localesDir);
  const report = formatParityReport(result, localesDir);
  if (result.ok) {
    console.log(report);
  } else {
    console.error(report);
    process.exitCode = 1;
  }
}