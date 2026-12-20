/**
 * Formatting utilities for currency and dates with i18n support
 * These are convenience wrappers around the i18n formatting system
 */

import type { Locale } from './i18n/config';
import { formatCurrency, formatDate as formatDateI18n } from './i18n/formatting';

const DEFAULT_LOCALE: Locale = 'en';
const USDC_DECIMALS = 2;

/**
 * Resolve a locale (or arbitrary BCP 47 tag) to a valid Intl locale tag,
 * falling back to the default locale when the input is missing or invalid.
 */
function resolveIntlLocale(locale?: string): string {
  if (!locale) {
    return DEFAULT_LOCALE;
  }

  try {
    // Throws RangeError for structurally invalid tags
    return Intl.getCanonicalLocales(locale)[0] ?? DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

/**
 * Pluralize a unit label using Intl.PluralRules so each locale picks the
 * correct plural category (e.g. "1 night" / "2 nights", "1 noche" / "2 noches").
 */
function formatUnitCount(
  count: number,
  locale: string,
  forms: { one: string; other: string; zero?: string }
): string {
  const intlLocale = resolveIntlLocale(locale);
  const pluralRules = new Intl.PluralRules(intlLocale);
  const category = pluralRules.select(count);

  const unit =
    category === 'zero' && forms.zero
      ? forms.zero
      : category === 'one'
        ? forms.one
        : forms.other;

  return `${new Intl.NumberFormat(intlLocale).format(count)} ${unit}`;
}

/**
 * Format USDC amount with proper precision and locale
 */
export function formatUSDC(amount: number, locale: Locale = DEFAULT_LOCALE): string {
  return formatCurrency(amount, locale, 'USD');
}

/**
 * Format price per night with USDC currency
 */
export function formatPricePerNight(
  pricePerNight: number,
  locale: Locale = DEFAULT_LOCALE
): string {
  const intlLocale = resolveIntlLocale(locale);
  const price = formatUSDC(pricePerNight, locale);

  // Use Intl.NumberFormat unit formatting where available so the "per night"
  // suffix follows locale conventions instead of a hardcoded English string.
  try {
    const unitFormatter = new Intl.NumberFormat(intlLocale, {
      style: 'unit',
      unit: 'night',
      unitDisplay: 'short',
    });
    const unitPart = unitFormatter.formatToParts(1).find((p) => p.type === 'unit');
    if (unitPart) {
      return `${price} / ${unitPart.value}`;
    }
  } catch {
    // Fall through to the generic separator below
  }

  return `${price} / ${formatUnitCount(1, locale, { one: 'night', other: 'nights' }).replace(/^\S+\s/, '')}`;
}

/**
 * Format a date in a readable way
 */
export function formatDate(
  date: Date | string,
  locale: Locale = DEFAULT_LOCALE,
  options?: Intl.DateTimeFormatOptions
): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;

  const formatter = new Intl.DateTimeFormat(resolveIntlLocale(locale), {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    ...options,
  });

  return formatter.format(dateObj);
}

/**
 * Format a date without year (for same-year ranges)
 */
export function formatDateShort(
  date: Date | string,
  locale: Locale = DEFAULT_LOCALE
): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;

  const formatter = new Intl.DateTimeFormat(resolveIntlLocale(locale), {
    month: 'short',
    day: 'numeric',
  });

  return formatter.format(dateObj);
}

/**
 * Format a date range
 * Examples:
 *   - "Jun 25 – Jul 2, 2026" (different months/years)
 *   - "Jun 25 – Jul 2, 2026" (same year)
 *   - "Jan 15 – 22, 2026" (same month and year)
 */
export function formatDateRange(
  startDate: Date | string,
  endDate: Date | string,
  locale: Locale = DEFAULT_LOCALE
): string {
  const start = typeof startDate === 'string' ? new Date(startDate) : startDate;
  const end = typeof endDate === 'string' ? new Date(endDate) : endDate;
  const intlLocale = resolveIntlLocale(locale);

  // Check if same month and year
  if (
    start.getMonth() === end.getMonth() &&
    start.getFullYear() === end.getFullYear()
  ) {
    const startFormatter = new Intl.DateTimeFormat(intlLocale, {
      month: 'short',
      day: 'numeric',
    });
    const endDay = new Intl.NumberFormat(intlLocale).format(end.getDate());
    return `${startFormatter.format(start)} – ${endDay}`;
  }

  // Check if same year
  if (start.getFullYear() === end.getFullYear()) {
    const startFormatter = new Intl.DateTimeFormat(intlLocale, {
      month: 'short',
      day: 'numeric',
    });
    const endFormatter = new Intl.DateTimeFormat(intlLocale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

    return `${startFormatter.format(start)} – ${endFormatter.format(end)}`;
  }

  // Different years
  return `${formatDate(start, locale)} – ${formatDate(end, locale)}`;
}

/**
 * Format a duration in nights
 */
export function formatNights(
  nights: number,
  locale: Locale = DEFAULT_LOCALE
): string {
  return formatUnitCount(nights, locale, { one: 'night', other: 'nights' });
}

/**
 * Format total price
 */
export function formatTotalPrice(
  pricePerNight: number,
  numberOfNights: number,
  locale: Locale = DEFAULT_LOCALE
): string {
  const total = pricePerNight * numberOfNights;
  return formatUSDC(total, locale);
}

/**
 * Get user's preferred locale from browser
 */
export function getPreferredLocale(): string {
  if (typeof navigator === 'undefined') {
    return DEFAULT_LOCALE;
  }

  const language = navigator.language || DEFAULT_LOCALE;
  return resolveIntlLocale(language);
}
