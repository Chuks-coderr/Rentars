/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ['class'],
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        // Semantic status tokens. Each pair is tuned for WCAG AA contrast in
        // both light and dark themes via the CSS variables defined in the
        // global stylesheet. Consumed by badges, alerts, booking status and
        // blockchain status components so contrast is tuned centrally.
        //
        // Usage contract:
        // - `DEFAULT` / `foreground`: solid fills (e.g. map markers, buttons)
        //   where `foreground` text sits on the `DEFAULT` background.
        // - `subtle` / `subtle-foreground`: low-emphasis surfaces (badges,
        //   inline alerts) where `subtle-foreground` text sits on `subtle`.
        // - `border`: non-text boundary for status containers and markers,
        //   meeting the 3:1 non-text contrast target against `background`.
        // Status must never be communicated by color alone; pair these tokens
        // with an icon or label in the consuming component.
        success: {
          DEFAULT: 'hsl(var(--success))',
          foreground: 'hsl(var(--success-foreground))',
          subtle: 'hsl(var(--success-subtle))',
          'subtle-foreground': 'hsl(var(--success-subtle-foreground))',
          border: 'hsl(var(--success-border))',
        },
        warning: {
          DEFAULT: 'hsl(var(--warning))',
          foreground: 'hsl(var(--warning-foreground))',
          subtle: 'hsl(var(--warning-subtle))',
          'subtle-foreground': 'hsl(var(--warning-subtle-foreground))',
          border: 'hsl(var(--warning-border))',
        },
        error: {
          DEFAULT: 'hsl(var(--error))',
          foreground: 'hsl(var(--error-foreground))',
          subtle: 'hsl(var(--error-subtle))',
          'subtle-foreground': 'hsl(var(--error-subtle-foreground))',
          border: 'hsl(var(--error-border))',
        },
        pending: {
          DEFAULT: 'hsl(var(--pending))',
          foreground: 'hsl(var(--pending-foreground))',
          subtle: 'hsl(var(--pending-subtle))',
          'subtle-foreground': 'hsl(var(--pending-subtle-foreground))',
          border: 'hsl(var(--pending-border))',
        },
        focus: {
          DEFAULT: 'hsl(var(--focus))',
          foreground: 'hsl(var(--focus-foreground))',
          subtle: 'hsl(var(--focus-subtle))',
          'subtle-foreground': 'hsl(var(--focus-subtle-foreground))',
        },
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
      // Documented breakpoint scale. Kept explicit so responsive behavior is
      // predictable and shared across the app.
      //
      // Viewport tiers used by property detail, search, booking and host
      // listing pages (and by visual regression fixtures):
      // - mobile:  < 640px  (single column, primary action pinned/reachable)
      // - sm:      640px+   (compact two-column summaries)
      // - md:      768px+   (side-by-side calendar/map, disclosures expand)
      // - lg:      1024px+  (full desktop hierarchy, sticky summaries)
      // - xl:      1280px+  (wide desktop, max-width content containers)
      // - 2xl:     1536px+  (extra-wide, no further layout changes)
      screens: {
        sm: '640px',
        md: '768px',
        lg: '1024px',
        xl: '1280px',
        '2xl': '1536px',
      },
    },
  },
  plugins: [],
};