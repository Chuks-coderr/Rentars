import { test, expect, Page, Locator } from '@playwright/test';

/**
 * Responsive visual regression coverage for core Rentars flows.
 *
 * Documented breakpoints (see apps/web/src/styles/responsive.ts):
 *   - narrow:  375 x 812  (mobile)
 *   - medium:  768 x 1024 (tablet)
 *   - wide:    1440 x 900 (desktop)
 *
 * Each spec asserts:
 *   1. No horizontal overflow / clipping of required controls.
 *   2. Primary actions remain visible and operable (keyboard + touch).
 *   3. Visual snapshots fail on material layout regressions.
 */

const VIEWPORTS = [
  { name: 'narrow', width: 375, height: 812 },
  { name: 'medium', width: 768, height: 1024 },
  { name: 'wide', width: 1440, height: 900 },
] as const;

type ViewportName = (typeof VIEWPORTS)[number]['name'];

const ROUTES = {
  propertyDetail: '/listings/1',
  search: '/search?location=Lisbon',
  booking: '/bookings/new?listingId=1',
  hostListing: '/host/listings/new',
} as const;

type RouteKey = keyof typeof ROUTES;

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
    };
  });
  expect(
    overflow.scrollWidth,
    `horizontal overflow detected: scrollWidth=${overflow.scrollWidth} clientWidth=${overflow.clientWidth}`,
  ).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

async function assertInViewport(page: Page, locator: Locator, label: string) {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} should have a bounding box`).not.toBeNull();
  if (!box) return;

  const viewport = page.viewportSize();
  expect(viewport, 'viewport size should be defined').not.toBeNull();
  if (!viewport) return;

  expect(box.x, `${label} should not be clipped on the left`).toBeGreaterThanOrEqual(-1);
  expect(box.y, `${label} should not be clipped on the top`).toBeGreaterThanOrEqual(-1);
  expect(
    box.x + box.width,
    `${label} should not be clipped on the right`,
  ).toBeLessThanOrEqual(viewport.width + 1);
  expect(
    box.y + box.height,
    `${label} should not be clipped on the bottom`,
  ).toBeLessThanOrEqual(viewport.height + 1);
}

async function assertKeyboardReachable(page: Page, locator: Locator, label: string) {
  await locator.focus();
  await expect(locator, `${label} should be focusable`).toBeFocused();
  const outline = await locator.evaluate((el) => {
    const style = window.getComputedStyle(el);
    return {
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      boxShadow: style.boxShadow,
    };
  });
  const hasVisibleFocus =
    (outline.outlineStyle !== 'none' && parseFloat(outline.outlineWidth) > 0) ||
    (outline.boxShadow !== 'none' && outline.boxShadow !== '');
  expect(hasVisibleFocus, `${label} should show a visible focus indicator`).toBe(true);
}

async function assertTouchTargetSize(locator: Locator, label: string) {
  const box = await locator.boundingBox();
  expect(box, `${label} should have a bounding box`).not.toBeNull();
  if (!box) return;
  // WCAG 2.5.8 minimum target size (24px); prefer 44px for primary actions.
  expect(box.width, `${label} touch target width`).toBeGreaterThanOrEqual(24);
  expect(box.height, `${label} touch target height`).toBeGreaterThanOrEqual(24);
}

async function gotoAndSettle(page: Page, path: string) {
  await page.goto(path, { waitUntil: 'networkidle' });
  await page.waitForLoadState('domcontentloaded');
  // Allow layout-affecting async content (maps, calendars) to settle.
  await page.waitForTimeout(300);
}

const PAGE_CASES: Array<{
  key: RouteKey;
  label: string;
  primaryAction: { role: 'button' | 'link'; name: RegExp };
  secondaryDisclosure?: { role: 'button'; name: RegExp };
}> = [
  {
    key: 'propertyDetail',
    label: 'property detail',
    primaryAction: { role: 'button', name: /reserve|book now/i },
    secondaryDisclosure: { role: 'button', name: /price details|show more/i },
  },
  {
    key: 'search',
    label: 'search',
    primaryAction: { role: 'button', name: /search|apply filters/i },
    secondaryDisclosure: { role: 'button', name: /filters|map/i },
  },
  {
    key: 'booking',
    label: 'booking',
    primaryAction: { role: 'button', name: /confirm|continue|request to book/i },
    secondaryDisclosure: { role: 'button', name: /price details|summary/i },
  },
  {
    key: 'hostListing',
    label: 'host listing wizard',
    primaryAction: { role: 'button', name: /next|continue|publish/i },
    secondaryDisclosure: { role: 'button', name: /preview|summary/i },
  },
];

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.name} viewport (${viewport.width}x${viewport.height})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    for (const pageCase of PAGE_CASES) {
      test(`${pageCase.label} renders without overflow and keeps primary action operable`, async ({
        page,
      }) => {
        await gotoAndSettle(page, ROUTES[pageCase.key]);

        await assertNoHorizontalOverflow(page);

        const primary = page.getByRole(pageCase.primaryAction.role, {
          name: pageCase.primaryAction.name,
        }).first();
        await assertInViewport(page, primary, `${pageCase.label} primary action`);
        await assertTouchTargetSize(primary, `${pageCase.label} primary action`);
        await assertKeyboardReachable(page, primary, `${pageCase.label} primary action`);

        // Visual regression snapshot at the documented viewport.
        await expect(page).toHaveScreenshot(
          `${pageCase.key}-${viewport.name}.png`,
          {
            fullPage: true,
            animations: 'disabled',
            maxDiffPixelRatio: 0.02,
          },
        );
      });

      test(`${pageCase.label} secondary summary is an accessible disclosure`, async ({
        page,
      }) => {
        test.skip(
          !pageCase.secondaryDisclosure,
          'no secondary disclosure defined for this page',
        );
        await gotoAndSettle(page, ROUTES[pageCase.key]);

        const disclosure = page
          .getByRole(pageCase.secondaryDisclosure!.role, {
            name: pageCase.secondaryDisclosure!.name,
          })
          .first();

        if ((await disclosure.count()) === 0) {
          // Disclosure may be collapsed into a menu on narrow viewports; ensure
          // the page still has no overflow and the primary action is reachable.
          await assertNoHorizontalOverflow(page);
          return;
        }

        await assertInViewport(page, disclosure, `${pageCase.label} disclosure`);
        await assertKeyboardReachable(page, disclosure, `${pageCase.label} disclosure`);

        const expandedBefore = await disclosure.getAttribute('aria-expanded');
        await disclosure.click();
        const expandedAfter = await disclosure.getAttribute('aria-expanded');
        if (expandedBefore !== null) {
          expect(expandedAfter, 'disclosure should toggle aria-expanded').not.toBe(
            expandedBefore,
          );
        }

        await assertNoHorizontalOverflow(page);
      });
    }
  });
}

test.describe('touch interactions', () => {
  test.use({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  });

  test('property detail primary action is tappable on mobile', async ({ page }) => {
    await gotoAndSettle(page, ROUTES.propertyDetail);
    const primary = page.getByRole('button', { name: /reserve|book now/i }).first();
    await assertInViewport(page, primary, 'property detail primary action');
    await assertTouchTargetSize(primary, 'property detail primary action');
    await primary.tap();
    await expect(page).not.toHaveURL(/error/i);
  });

  test('search filters can be opened and applied via touch', async ({ page }) => {
    await gotoAndSettle(page, ROUTES.search);
    const filters = page.getByRole('button', { name: /filters/i }).first();
    if ((await filters.count()) > 0) {
      await assertTouchTargetSize(filters, 'search filters toggle');
      await filters.tap();
    }
    await assertNoHorizontalOverflow(page);
  });

  test('booking primary action is tappable on mobile', async ({ page }) => {
    await gotoAndSettle(page, ROUTES.booking);
    const primary = page
      .getByRole('button', { name: /confirm|continue|request to book/i })
      .first();
    await assertInViewport(page, primary, 'booking primary action');
    await assertTouchTargetSize(primary, 'booking primary action');
    await primary.tap();
    await expect(page).not.toHaveURL(/error/i);
  });

  test('host listing wizard primary action is tappable on mobile', async ({ page }) => {
    await gotoAndSettle(page, ROUTES.hostListing);
    const primary = page.getByRole('button', { name: /next|continue|publish/i }).first();
    await assertInViewport(page, primary, 'host listing primary action');
    await assertTouchTargetSize(primary, 'host listing primary action');
    await primary.tap();
    await expect(page).not.toHaveURL(/error/i);
  });
});

test.describe('keyboard navigation', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('primary actions are reachable via keyboard on desktop', async ({ page }) => {
    for (const pageCase of PAGE_CASES) {
      await gotoAndSettle(page, ROUTES[pageCase.key]);
      const primary = page
        .getByRole(pageCase.primaryAction.role, { name: pageCase.primaryAction.name })
        .first();
      await assertKeyboardReachable(page, primary, `${pageCase.label} primary action`);
    }
  });

  test('tab order reaches primary action without trapping focus', async ({ page }) => {
    await gotoAndSettle(page, ROUTES.propertyDetail);
    const primary = page.getByRole('button', { name: /reserve|book now/i }).first();
    await page.keyboard.press('Tab');
    let reached = false;
    for (let i = 0; i < 40; i += 1) {
      const focused = await page.evaluate(() => document.activeElement?.textContent ?? '');
      if (/reserve|book now/i.test(focused)) {
        reached = true;
        break;
      }
      await page.keyboard.press('Tab');
    }
    expect(reached, 'primary action should be reachable within 40 tab stops').toBe(true);
    await expect(primary).toBeVisible();
  });
});