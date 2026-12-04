<div align="center">

# Grosslytics JS — 1.8 KB Revenue Attribution Tracker

**Privacy-first, cookie-less web & net-profit attribution script for SaaS and D2C brands.**  
Connect every blog post, paid ad, and AI search click directly to actual bank-account profit—after gateway fees, refunds, taxes, and ad spend.

[![Tracker Size](https://img.shields.io/badge/size-1.8%20KB%20Brotli-10b981)](./build.ts)
[![Click Map Size](https://img.shields.io/badge/click%20map-800%20B%20Brotli-2563eb)](./src/c.ts)
[![License: AGPLv3](https://img.shields.io/badge/License-AGPLv3-yellow.svg)](./LICENSE)
[![Zero Cookies](https://img.shields.io/badge/Cookies-Zero-10b981)](./PRIVACY_AUDIT.md)
[![CI](https://github.com/vidneat/grosslytics/actions/workflows/ci.yml/badge.svg)](https://github.com/vidneat/grosslytics/actions/workflows/ci.yml)

[Website](https://grosslytics.com) • [Get Started](https://grosslytics.com/start) • [Documentation](https://grosslytics.com/docs) • [Privacy Audit](./PRIVACY_AUDIT.md) • [Fee Calculator](https://grosslytics.com/tools/payment-fee-calculator)

</div>

---

## Why This Repo Is Public

You shouldn't have to trust a black-box script running on your checkout pages.  
Grosslytics keeps its **entire client-side tracker and opt-in click map 100% open-source (AGPLv3)** so your team can audit every byte that executes in your visitors' browsers.

- **1.81 KB Brotli (`g.js`)** — Zero runtime dependencies. Zero layout shift. Built and size-checked in CI (`build.ts`).
- **Zero cookies & zero PII** — Strips query strings, emails, UUIDs, long tokens, and password-reset/magic-link paths client-side before any beacon leaves the browser.
- **AI Search & In-App Browser native** — Detects referrals from ChatGPT, Perplexity, Claude, Gemini, Copilot, and in-app webviews (Instagram, Facebook, LinkedIn, TikTok, Telegram, X).
- **Automatic Checkout Attribution** — Decorates HTTPS checkout links for Stripe, Polar, Dodo Payments, Lemon Squeezy, and Gumroad with an anonymous visitor ID (and preserves any existing reference parameter). Works alongside server-side webhook attribution for Razorpay and Paddle.
- **Drop-in Goal Compatibility** — Existing `data-fast-goal`, `data-umami-event`, `plausible-event-name=*`, `window.plausible()`, and `window.umami.track()` calls work without rewrites.

---

## Exact Payload Transparency

Here is every field [`src/g.ts`](./src/g.ts) sends in a JSON `POST` (`fetch` with `keepalive: true`, `mode: 'no-cors'`, `referrerPolicy: 'strict-origin'`) — nothing hidden, no cookies, no browser fingerprinting:

| Field | Example Value | Purpose |
| :--- | :--- | :--- |
| `sid` | `gl_site_123` | Your site ID (`data-site-id` or `data-domain`) |
| `vid` | `18429104-...` | Anonymous random ID in `localStorage` (`gl_vid`) for checkout attribution |
| `ses` | `39104821-...` | Anonymous random ID in `sessionStorage` (`gl_ses`) for session grouping |
| `t` | `pageview` \| `leave` \| `goal` | Event type (`click` for opt-in `c.js`) |
| `n` | `/pricing` | Redacted pathname (`analyticsPath()`) or goal name (max 100 chars) |
| `src` | `chatgpt.com (AI)` | Resolved acquisition source (persisted per session in `sessionStorage`) |
| `ref` | `chatgpt.com` | Referrer hostname only (`referrerHost()` — path & query stripped) |
| `sd` | `72` | Maximum scroll depth percentage (`0–100`) |
| `dur` | `42` | Active visible reading time in seconds (hidden tab time excluded) |
| `us`, `um`, `uc` | `newsletter`, `email`, `q4` | Standard `utm_source`, `utm_medium`, `utm_campaign` (only when present) |
| `meta` | `{"plan":"pro"}` | Optional goal metadata or click label (only when provided) |

Read the full line-by-line breakdown in [PRIVACY_AUDIT.md](./PRIVACY_AUDIT.md).

---

## Quickstart (30 Seconds)

### 1. Drop-In HTML Script

Add this single tag to your `<head>`:

```html
<script
  defer
  src="https://grosslytics.com/g.js"
  data-site-id="YOUR_SITE_ID"
></script>
```

> Using a Content Security Policy? Allow `https://grosslytics.com` in both `script-src` and `connect-src`. See the [full setup docs](https://grosslytics.com/docs).

### 2. Track Custom Goals (Optional)

Use HTML attributes — or keep your existing DataFast, Umami, or Plausible markup:

```html
<button data-gl-goal="signup">Start free trial</button>
```

Or trigger goals from JavaScript:

```js
window.grosslytics?.('signup', { plan: 'pro' });
```

### 3. Opt-In Click Map (Optional — 800 B Brotli)

Add `c.js` after `g.js` on high-intent pages (pricing, checkout) to capture clicked element labels (never typed input), dead clicks, and rage clicks:

```html
<script
  defer
  src="https://grosslytics.com/c.js"
  data-site-id="YOUR_SITE_ID"
></script>
```

---

## Build & Verify Locally

Requires [Bun](https://bun.sh):

```bash
bun install
bun run typecheck
bun run build
bun test
```

Running `bun run build` compiles and minifies `src/g.ts` and `src/c.ts` with `esbuild` + `terser`, prints exact raw and Brotli byte sizes, and fails if `dist/g.js` exceeds its size budget.

---

## License

GNU AGPLv3 — see [LICENSE](./LICENSE).
