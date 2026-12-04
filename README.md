# Grosslytics Tracker

The open-source, auditable browser tracker for [Grosslytics](https://grosslytics.com).

Inspect every line of code that runs on your visitors' browsers:

- **`src/g.ts` (`dist/g.js`)** — Main analytics & revenue attribution tracker (~1.8 KB Brotli). Tracks pageviews, active reading time, scroll depth, SPA navigation, referrer/UTM/AI-referral attribution, custom goals, and automatic checkout link decoration (Stripe, Polar, Dodo Payments, Lemon Squeezy, Gumroad).
- **`src/c.ts` (`dist/c.js`)** — Opt-in click map (~800 B Brotli). Captures clicked element labels (never typed input), dead clicks, and rage clicks on high-intent pages like pricing and checkout.
- **`src/privacy.ts`** — Client-side path and referrer redaction before any beacon leaves the browser (strips query strings, email-like path segments, UUIDs/long tokens, and password-reset/magic-link/invite paths).

## Usage

### Main tracker (`g.js`)

```html
<script
  defer
  src="https://grosslytics.com/g.js"
  data-site-id="YOUR_SITE_ID"
></script>
```

### Opt-in click map (`c.js`)

Load after `g.js` on pages where you want click/dead-click/rage-click tracking:

```html
<script
  defer
  src="https://grosslytics.com/c.js"
  data-site-id="YOUR_SITE_ID"
></script>
```

### Custom goals

Declarative attributes from Grosslytics, DataFast, Umami, and Plausible all work out of the box:

```html
<button data-gl-goal="signup">Start free trial</button>
```

Or via JavaScript:

```js
window.grosslytics?.('signup', { plan: 'pro' });
```

## Build & Test

Requires [Bun](https://bun.sh):

```bash
bun install
bun run typecheck
bun run build
bun test
```

## License

GNU AGPLv3 — see [LICENSE](./LICENSE).
