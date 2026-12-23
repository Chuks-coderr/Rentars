# Manual Accessibility Sign-off Matrix

Automated axe audits (`apps/web/e2e/accessibility.spec.ts`) and keyboard
interaction tests cover only what automation can prove. This matrix tracks the
**manual** checks that must be signed off before launch. It backs the
"Accessibility — manual sign-off" row in [`docs/CAPABILITY_MATRIX.md`](./CAPABILITY_MATRIX.md)
and Section "Accessibility" of `LAUNCH_READINESS.md`.

## Release gate rule

- Release is **blocked** while any row below is `Not signed off`.
- A row moves to `Pass` only with a named tester, a date, and the tool(s) used
  recorded in Notes. A `Fail` stays blocking until the underlying issue is fixed
  and the row is re-signed.
- Scope of sign-off is the flow in that row, in both light and dark theme.
- Current progress: **0 / 36 rows signed off.**

## Checks per flow

Every flow is checked in four categories: **Keyboard** (Tab/Shift+Tab order,
Enter/Space activation, arrow keys in pickers/dropdowns, Escape closes modals,
no keyboard traps), **Zoom 200 %** (no clipped or unreachable content),
**Screen reader** (headings, labels, error linkage via `aria-describedby`,
`aria-live` status announcements), and **Contrast/focus** (WCAG AA text 4.5:1,
interactive 3:1, visible focus indicator).

| # | Flow | Category | Status | Tester | Date | Notes |
|---|------|----------|--------|--------|------|-------|
| 1 | Search — filters and sort controls | Keyboard | Not signed off | — | — | Includes FilterSidebar toggles (`aria-expanded`) |
| 2 | Search — filters and sort controls | Zoom 200% | Not signed off | — | — | — |
| 3 | Search — filters and sort controls | Screen reader | Not signed off | — | — | — |
| 4 | Search — filters and sort controls | Contrast/focus | Not signed off | — | — | — |
| 5 | Property detail — gallery and layout | Keyboard | Not signed off | — | — | — |
| 6 | Property detail — gallery and layout | Zoom 200% | Not signed off | — | — | — |
| 7 | Property detail — gallery and layout | Screen reader | Not signed off | — | — | — |
| 8 | Property detail — gallery and layout | Contrast/focus | Not signed off | — | — | — |
| 9 | Booking — date pickers and submit | Keyboard | Not signed off | — | — | Native date inputs + `react-day-picker` calendar |
| 10 | Booking — date pickers and submit | Zoom 200% | Not signed off | — | — | — |
| 11 | Booking — date pickers and submit | Screen reader | Not signed off | — | — | Validation errors must announce via `aria-describedby` |
| 12 | Booking — date pickers and submit | Contrast/focus | Not signed off | — | — | — |
| 13 | Booking detail — cancellation actions | Keyboard | Not signed off | — | — | — |
| 14 | Booking detail — cancellation actions | Zoom 200% | Not signed off | — | — | — |
| 15 | Booking detail — cancellation actions | Screen reader | Not signed off | — | — | — |
| 16 | Booking detail — cancellation actions | Contrast/focus | Not signed off | — | — | — |
| 17 | Dashboard — data tables and role navigation | Keyboard | Not signed off | — | — | Host + tenant dashboards |
| 18 | Dashboard — data tables and role navigation | Zoom 200% | Not signed off | — | — | — |
| 19 | Dashboard — data tables and role navigation | Screen reader | Not signed off | — | — | Table headers and sort state must announce |
| 20 | Dashboard — data tables and role navigation | Contrast/focus | Not signed off | — | — | — |
| 21 | Wallet connection modal | Keyboard | Not signed off | — | — | Focus trap, Escape-to-close, focus restoration (see `apps/web/KEYBOARD_ACCESSIBILITY.md` gap list) |
| 22 | Wallet connection modal | Zoom 200% | Not signed off | — | — | — |
| 23 | Wallet connection modal | Screen reader | Not signed off | — | — | — |
| 24 | Wallet connection modal | Contrast/focus | Not signed off | — | — | — |
| 25 | Map view — pan/zoom and marker access | Keyboard | Not signed off | — | — | Known gap: Leaflet `DivIcon` markers are not keyboard-reachable; sign off the list-view fallback path |
| 26 | Map view — pan/zoom and marker access | Zoom 200% | Not signed off | — | — | — |
| 27 | Map view — pan/zoom and marker access | Screen reader | Not signed off | — | — | — |
| 28 | Map view — pan/zoom and marker access | Contrast/focus | Not signed off | — | — | — |
| 29 | Messages — compose/send/thread navigation | Keyboard | Not signed off | — | — | — |
| 30 | Messages — compose/send/thread navigation | Zoom 200% | Not signed off | — | — | — |
| 31 | Messages — compose/send/thread navigation | Screen reader | Not signed off | — | — | — |
| 32 | Messages — compose/send/thread navigation | Contrast/focus | Not signed off | — | — | — |
| 33 | Auth — login/register/reset forms | Keyboard | Not signed off | — | — | Automated reachability test exists; manual pass still required |
| 34 | Auth — login/register/reset forms | Zoom 200% | Not signed off | — | — | — |
| 35 | Auth — login/register/reset forms | Screen reader | Not signed off | — | — | — |
| 36 | Auth — login/register/reset forms | Contrast/focus | Not signed off | — | — | — |

## How to sign off a row

1. Perform the check with the tools listed in
   [`apps/web/ACCESSIBILITY_TESTING.md`](../apps/web/ACCESSIBILITY_TESTING.md)
   (NVDA/VoiceOver/TalkBack, 200 % zoom, contrast analyzer).
2. Repeat in dark theme (`prefers-color-scheme: dark`).
3. Set the row's Status to `Pass` (or `Fail` with a linked issue), fill Tester,
   Date, and Notes (tools + environment).
4. Update the progress line above and the manual-sign-off row in
   `docs/CAPABILITY_MATRIX.md`.

## Automated coverage that complements this matrix

```bash
cd apps/web
yarn install
yarn build                      # or `yarn dev` in another terminal
CI=true PORT=3001 yarn playwright test e2e/accessibility.spec.ts --project=chromium
```

The same spec runs in CI as the `accessibility-audit` job and includes
keyboard interaction tests plus dark-theme scans; exceptions there are scoped
per element with dated review comments. Automated passes do **not** satisfy any
row in this matrix.

*Owner: Frontend (see CAPABILITY_MATRIX.md "Frontend / UX" section). Last updated: 2026-12-19.*
