<div align="center">

<img src="brand/icon.svg" width="72" height="72" alt="Grosslytics logo">

# Grosslytics (Open-Core Community Edition)

**Revenue analytics that counts what you keep.**

Tie visits, blog posts, ads, and AI search referrals (ChatGPT, Perplexity, Claude, Gemini, Copilot) to verified payment webhooks—then rank every channel by net revenue after payment fees, refunds, and ad spend. Cookie-free, 1.8 KB Brotli tracker, running on your own Cloudflare Workers and D1.

[![GitHub stars](https://img.shields.io/github/stars/vidneat/grosslytics?style=flat&logo=github&label=Star)](https://github.com/vidneat/grosslytics/stargazers)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Runs on Cloudflare](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
![Tracker size](https://img.shields.io/badge/tracker-1.8%20KB-brightgreen)
![No cookies](https://img.shields.io/badge/cookies-none-success)

[**Live demo**](https://grosslytics.com/app/demo) · [Website](https://grosslytics.com) · [Docs](https://grosslytics.com/docs/) · [Privacy Audit](PRIVACY_AUDIT.md) · [Self-host Guide](DEPLOY.md)

</div>

---

## Open-Core Model

Grosslytics follows an **open-core** model:

- **Open Source — Community Edition ([AGPL-3.0](LICENSE), this repository):**
  - Browser tracker (`packages/tracker/src/g.ts`, 1.8 KB Brotli) and opt-in click map (`packages/tracker/src/c.ts`, 800 B Brotli) with a [line-by-line Privacy Audit](PRIVACY_AUDIT.md).
  - Self-hosted Cloudflare Workers API (`apps/edge-api`), D1 SQLite schema & queries (`packages/db-d1`), shared attribution/fee engine (`packages/shared`), CLI installer (`packages/cli`), and dashboard UI (`apps/web`).
  - Free to self-host on your own Cloudflare account via `npx grosslytics@latest install --free` (requires a `"Powered by Grosslytics"` footer credit on the tracked site) or by building from source.
- **Proprietary Commercial Editions ([grosslytics.com/#pricing](https://grosslytics.com/#pricing)):**
  - **Hosted Cloud (from $7/month):** Managed multi-tenant hosting, billing, and scaling with zero Cloudflare maintenance.
  - **Lifetime License ($39.99 once):** Commercial license (no AGPL obligations), no footer credit required, up to 3 self-hosted installations, and priority email support.
  - **Self-Hosted Commercial ($299/year):** Commercial license for unlimited sites and client installations, no footer credit required, and priority support.

## Quick Start

### Option 1: One-command free self-host (recommended)

Requires Node.js 22.23.4+ and a free Cloudflare account with a domain:

```bash
npx grosslytics@latest install --free
```

Update later from the same folder with `npx grosslytics@latest update`.

### Option 2: Build from source

```bash
bun install
bun run setup
```

### Reproduce the tracker bundle size

```bash
bun install
bun run --cwd packages/tracker build
```

## Supported Payment Gateways

Stripe, Paddle Billing, Polar, Lemon Squeezy, Dodo Payments, Razorpay, Cashfree, Gumroad, PayPal, and RevenueCat (verified webhooks). Sales tax is excluded from revenue, gateway fees are deducted (processor-reported where available, published schedules otherwise), and ad spend can be entered or imported via CSV.

See [DEPLOY.md](DEPLOY.md) and [grosslytics.com/docs/](https://grosslytics.com/docs/) for full setup, REST API, and MCP server instructions.

## License

This Community Edition repository is licensed under the **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)). Commercial licenses without AGPL obligations are available at [grosslytics.com/#pricing](https://grosslytics.com/#pricing).
