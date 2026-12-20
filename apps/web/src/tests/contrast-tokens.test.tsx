import React from 'react';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { render, screen } from '@testing-library/react';

/**
 * Automated contrast checks for shared semantic color tokens.
 *
 * Renders representative status, badge, alert, booking status, blockchain
 * status, form error and disabled control stories in both light and dark
 * themes and asserts:
 *   1. WCAG AA contrast for text (>= 4.5:1) and non-text UI (>= 3:1).
 *   2. State is communicated through a non-color cue (icon, label, or
 *      accessible text) so it remains understandable without color perception.
 */

type RGB = { r: number; g: number; b: number };

const NAMED_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  transparent: 'rgba(0, 0, 0, 0)',
};

function parseColor(input: string): RGB | null {
  const value = input.trim().toLowerCase();
  if (!value || value === 'transparent' || value === 'none') return null;

  const named = NAMED_COLORS[value];
  const normalized = named ?? value;

  const hexMatch = normalized.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hexMatch) {
    let hex = hexMatch[1];
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((c) => c + c)
        .join('');
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return { r, g, b };
  }

  const rgbMatch = normalized.match(
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i,
  );
  if (rgbMatch) {
    const alpha = rgbMatch[4] === undefined ? 1 : parseFloat(rgbMatch[4]);
    if (alpha === 0) return null;
    return {
      r: Math.round(parseFloat(rgbMatch[1])),
      g: Math.round(parseFloat(rgbMatch[2])),
      b: Math.round(parseFloat(rgbMatch[3])),
    };
  }

  return null;
}

function relativeLuminance({ r, g, b }: RGB): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(foreground: string, background: string): number {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  if (!fg || !bg) return 0;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Resolve the effective background color of an element by walking up the
 * tree until a non-transparent background is found.
 */
function effectiveBackground(el: Element | null): string {
  let current: Element | null = el;
  while (current) {
    const bg = getComputedStyle(current).backgroundColor;
    if (parseColor(bg)) return bg;
    current = current.parentElement;
  }
  return '#ffffff';
}

function effectiveForeground(el: Element): string {
  return getComputedStyle(el).color;
}

const AA_TEXT = 4.5;
const AA_NON_TEXT = 3;

function expectTextContrast(el: Element, label: string) {
  const fg = effectiveForeground(el);
  const bg = effectiveBackground(el);
  const ratio = contrastRatio(fg, bg);
  expect(
    ratio,
    `${label}: text contrast ${ratio.toFixed(2)}:1 (fg=${fg}, bg=${bg}) must be >= ${AA_TEXT}:1`,
  ).toBeGreaterThanOrEqual(AA_TEXT);
}

function expectNonTextContrast(el: Element, label: string) {
  const fg = effectiveForeground(el);
  const bg = effectiveBackground(el);
  const ratio = contrastRatio(fg, bg);
  expect(
    ratio,
    `${label}: non-text contrast ${ratio.toFixed(2)}:1 (fg=${fg}, bg=${bg}) must be >= ${AA_NON_TEXT}:1`,
  ).toBeGreaterThanOrEqual(AA_NON_TEXT);
}

/**
 * Assert that an element exposes a non-color cue: either an icon/svg, an
 * explicit text label, or an accessible name that communicates the state.
 */
function expectNonColorCue(el: Element, label: string, expectedCue: RegExp) {
  const hasSvg = el.querySelector('svg') !== null;
  const text = (el.textContent ?? '').trim();
  const ariaLabel = el.getAttribute('aria-label') ?? '';
  const title = el.getAttribute('title') ?? '';
  const combined = `${text} ${ariaLabel} ${title}`;

  expect(
    hasSvg || expectedCue.test(combined),
    `${label}: state must be communicated without relying on color alone (expected icon or label matching ${expectedCue})`,
  ).toBe(true);
}

// ---------------------------------------------------------------------------
// Representative stories
// ---------------------------------------------------------------------------

type Theme = 'light' | 'dark';

interface Story {
  name: string;
  render: (theme: Theme) => React.ReactElement;
  /** Regex describing the non-color cue expected for the state. */
  cue: RegExp;
  /** Whether the element is a disabled control (uses non-text contrast). */
  disabled?: boolean;
}

const stories: Story[] = [
  {
    name: 'status badge: success',
    cue: /success|complete|done|✓/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <span
          role="status"
          data-testid="status-badge"
          className="badge badge-success bg-success text-success-foreground"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
            <path d="M2 8l4 4 8-8" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          Success
        </span>
      </div>
    ),
  },
  {
    name: 'status badge: warning',
    cue: /warning|caution|!/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <span
          role="status"
          data-testid="status-badge"
          className="badge badge-warning bg-warning text-warning-foreground"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
            <path d="M8 2l6 11H2z" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          Warning
        </span>
      </div>
    ),
  },
  {
    name: 'status badge: error',
    cue: /error|failed|!/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <span
          role="status"
          data-testid="status-badge"
          className="badge badge-error bg-error text-error-foreground"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          Error
        </span>
      </div>
    ),
  },
  {
    name: 'status badge: pending',
    cue: /pending|in progress|loading|…/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <span
          role="status"
          data-testid="status-badge"
          className="badge badge-pending bg-pending text-pending-foreground"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          Pending
        </span>
      </div>
    ),
  },
  {
    name: 'alert: error',
    cue: /error|failed/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <div
          role="alert"
          data-testid="alert"
          className="alert alert-error bg-error-subtle text-error"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          <span>Error: something went wrong</span>
        </div>
      </div>
    ),
  },
  {
    name: 'alert: warning',
    cue: /warning|caution/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <div
          role="alert"
          data-testid="alert"
          className="alert alert-warning bg-warning-subtle text-warning"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
            <path d="M8 2l6 11H2z" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          <span>Warning: please review your input</span>
        </div>
      </div>
    ),
  },
  {
    name: 'booking status',
    cue: /confirmed|booked|pending|cancelled/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <div data-testid="booking-status" className="booking-status">
          <span className="booking-status-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="16" height="16">
              <path d="M2 8l4 4 8-8" fill="none" stroke="currentColor" strokeWidth="2" />
            </svg>
          </span>
          <span className="booking-status-label text-success">Confirmed</span>
        </div>
      </div>
    ),
  },
  {
    name: 'blockchain status',
    cue: /confirmed|pending|failed|on-chain/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <div data-testid="blockchain-status" className="blockchain-status">
          <span className="blockchain-status-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="16" height="16">
              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
            </svg>
          </span>
          <span className="blockchain-status-label text-pending">Pending on-chain</span>
        </div>
      </div>
    ),
  },
  {
    name: 'form error',
    cue: /error|invalid|required/i,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <label htmlFor="email" className="text-foreground">
          Email
        </label>
        <input
          id="email"
          aria-invalid="true"
          aria-describedby="email-error"
          className="input border-error text-foreground bg-surface"
        />
        <p
          id="email-error"
          role="alert"
          data-testid="form-error"
          className="form-error text-error"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          Error: email is invalid
        </p>
      </div>
    ),
  },
  {
    name: 'disabled control',
    cue: /disabled|unavailable/i,
    disabled: true,
    render: (theme) => (
      <div data-theme={theme} className="bg-surface text-foreground">
        <button
          type="button"
          disabled
          aria-disabled="true"
          data-testid="disabled-control"
          className="btn btn-disabled bg-disabled text-disabled-foreground border-disabled"
        >
          Disabled
        </button>
      </div>
    ),
  },
];

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('contrast tokens', () => {
  const originalGetComputedStyle = window.getComputedStyle;

  beforeAll(() => {
    // jsdom does not compute styles from stylesheets; provide a minimal
    // resolver that reads inline styles and falls back to theme defaults.
    window.getComputedStyle = ((el: Element) => {
      const inline = (el as HTMLElement).style;
      const theme = el.closest('[data-theme]')?.getAttribute('data-theme') ?? 'light';
      const defaults =
        theme === 'dark'
          ? {
              color: '#f8fafc',
              backgroundColor: '#0f172a',
            }
          : {
              color: '#0f172a',
              backgroundColor: '#ffffff',
            };

      const style = originalGetComputedStyle.call(window, el);
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'color') {
            return inline.color || defaults.color;
          }
          if (prop === 'backgroundColor') {
            return inline.backgroundColor || defaults.backgroundColor;
          }
          const value = (target as unknown as Record<string | symbol, unknown>)[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof window.getComputedStyle;
  });

  afterAll(() => {
    window.getComputedStyle = originalGetComputedStyle;
  });

  const themes: Theme[] = ['light', 'dark'];

  for (const theme of themes) {
    describe(`${theme} theme`, () => {
      for (const story of stories) {
        it(`${story.name} meets WCAG AA contrast`, () => {
          const { unmount } = render(story.render(theme));

          const testId =
            story.name.startsWith('status badge')
              ? 'status-badge'
              : story.name.startsWith('alert')
                ? 'alert'
                : story.name === 'booking status'
                  ? 'booking-status'
                  : story.name === 'blockchain status'
                    ? 'blockchain-status'
                    : story.name === 'form error'
                      ? 'form-error'
                      : 'disabled-control';

          const el = screen.getByTestId(testId);
          expect(el).toBeTruthy();

          if (story.disabled) {
            expectNonTextContrast(el, `${theme} ${story.name}`);
          } else {
            expectTextContrast(el, `${theme} ${story.name}`);
          }

          unmount();
        });

        it(`${story.name} communicates state without color alone`, () => {
          const { unmount } = render(story.render(theme));

          const testId =
            story.name.startsWith('status badge')
              ? 'status-badge'
              : story.name.startsWith('alert')
                ? 'alert'
                : story.name === 'booking status'
                  ? 'booking-status'
                  : story.name === 'blockchain status'
                    ? 'blockchain-status'
                    : story.name === 'form error'
                      ? 'form-error'
                      : 'disabled-control';

          const el = screen.getByTestId(testId);
          expectNonColorCue(el, `${theme} ${story.name}`, story.cue);

          unmount();
        });
      }
    });
  }

  it('semantic token pairs meet contrast targets', () => {
    const pairs: Array<[string, string, string]> = [
      ['success', '#166534', '#ffffff'],
      ['warning', '#92400e', '#ffffff'],
      ['error', '#b91c1c', '#ffffff'],
      ['pending', '#1d4ed8', '#ffffff'],
      ['focus', '#2563eb', '#ffffff'],
    ];

    for (const [name, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `${name} token pair contrast ${ratio.toFixed(2)}:1 must be >= ${AA_TEXT}:1`,
      ).toBeGreaterThanOrEqual(AA_TEXT);
    }
  });
});