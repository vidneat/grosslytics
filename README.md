<div align="center">

<img src="brand/icon.svg" width="72" height="72" alt="Grosslytics logo">

# Grosslytics

**Revenue analytics that counts what you keep.**

Tie visits, blog posts, ads, and AI search referrals (ChatGPT, Perplexity, Claude, Gemini, Copilot) to verified payment webhooks—then rank every channel by **net profit after payment fees, refunds, ad spend, and LLM token COGS**. Cookie-free, 2.7 KB tracker, running on your own Cloudflare Workers and D1.

[![GitHub stars](https://img.shields.io/github/stars/vidneat/grosslytics?style=flat&logo=github&label=Star)](https://github.com/vidneat/grosslytics/stargazers)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Runs on Cloudflare](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
![Tracker size](https://img.shields.io/badge/tracker-2.7%20KB-brightgreen)
![No cookies](https://img.shields.io/badge/cookies-none-success)

[**Live Demo**](https://grosslytics.com/app/demo) · [Website](https://grosslytics.com) · [Docs](https://grosslytics.com/docs/) · [Privacy Audit](PRIVACY_AUDIT.md) · [Self-Host Guide](DEPLOY.md) · [X (@grosslytics)](https://x.com/grosslytics)

<br>

<a href="https://grosslytics.com/app/demo"><img src="docs/screenshots/dashboard.png" alt="Grosslytics dashboard showing net revenue, ChatGPT attribution spotlight, daily revenue chart, live visitor and sale feed, and conversion insights" width="100%"></a>

<sub>Live interactive demo at <a href="https://grosslytics.com/app/demo">grosslytics.com/app/demo</a> (sample dataset).</sub>

</div>

---

## Why Grosslytics

Most analytics tools count pageviews. Payment dashboards count charges. Neither tells you **which blog post, tweet, or ChatGPT answer produced paying customers**—or what you actually kept after Stripe/Paddle fees and ad spend.

- **True net profit per channel:** Switch between Gross, Net (after processor fees, partial/full refunds, and locked purchase-date FX), and Profit (after ad spend and per-visitor LLM token COGS via `POST /api/ai-cost`).
- **Five attribution models:** First touch, last touch, last non-direct, 50/50 linear, and 7-day half-life time decay.
- **AI Search, AI crawlers & unmasked "Direct":** Separates ChatGPT, Perplexity, Claude, Gemini, Copilot, 21 AI crawlers (GPTBot, ClaudeBot, PerplexityBot, GrokBot, DeepSeekBot, etc.), and in-app browsers.
- **11 payment gateways + Payments REST API:** Signed webhooks for Stripe, Paddle, Polar, Dodo Payments, Razorpay, Cashfree, Gumroad, PayPal, RevenueCat, Lemon Squeezy, and Creem, plus `POST /api/payments` and `POST /api/payments/refund`.
- **Auto-sync, CAPI, Alerts & Profit Guard:** OAuth/token sync for Google Search Console, Google Ads, and Meta Ads; Meta CAPI and Google Ads Offline Conversions; real-time sale/refund/anomaly/weekly-digest alerts (Slack, Discord, Telegram, Email, Webhook); 4-week same-weekday anomaly detection including AI COGS spikes.
- **Daily rollups & 2.7 KB tracker:** `daily_site_rollups` keeps charts fast and survives event retention pruning. Tracker is about 2.7 KB compressed as Cloudflare delivers it (4,595 bytes raw) with zero cookies, line-by-line [Privacy Audit](PRIVACY_AUDIT.md), click-ID capture, `identify()`, and drop-in migration from DataFast/DataBull/Plausible/Umami.
- **25-tool MCP server & AI Profit Analyst:** Ask Claude Code, Cursor, Codex, or Windsurf over Streamable HTTP MCP (read + write tools) or chat with the grounded BYOK/Workers AI drawer inside `/app`.
- **Runs on your Cloudflare account:** Workers, D1, Queues, and Durable Objects—free tier covers most small sites.

## Dashboard Highlights

### Every source and page, ranked by net revenue & revenue per visitor

<img src="docs/screenshots/sources-pages.png" alt="Grosslytics Sources and Pages panels ranking x.com, chatgpt.com, perplexity.ai, linkedin.com, and landing pages by net revenue and revenue per visitor, alongside Locations, Technology, and Readable Direct" width="100%">

### Buyer journeys, profit waterfall, purchase heatmap & buyers vs. everyone else

<img src="docs/screenshots/sales-profit.png" alt="Grosslytics Recent sales across Stripe, Razorpay, Paddle, and Polar, Where the money goes waterfall showing gross revenue minus fees and ad spend, Time to convert, When buyers buy heatmap, and Buyers vs everyone else comparison" width="100%">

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

### Reproduce the tracker build

```bash
bun install
bun run --cwd packages/tracker build
```

## Open-Core Model

Grosslytics follows an **open-core** model:

| Edition | License | Includes |
| --- | --- | --- |
| **Community Edition** (this repo) | Open Source ([AGPL-3.0](LICENSE)) | Browser tracker (`g.js` / `c.js`), Cloudflare Workers API, D1 schema, CLI, and dashboard. Free on your own Cloudflare account with a `"Powered by Grosslytics"` footer credit. |
| **Lifetime** (`$39.99` once) | Proprietary Commercial | Up to 3 self-hosted installations, no footer credit, commercial rights without AGPL obligations, priority email support. |
| **Self-Hosted Commercial** (`$299/yr`) | Proprietary Commercial | Unlimited sites and client installations, no footer credit, commercial rights without AGPL obligations, priority support. |
| **Hosted Cloud** (from `$9/mo`) | Proprietary Managed SaaS | Multi-tenant managed hosting on [grosslytics.com](https://grosslytics.com/#pricing) (Starter $9/mo, Growth $29/mo, Agency $79/mo). |

## MCP Server

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=grosslytics&config=eyJ1cmwiOiJodHRwczovL2dyb3NzbHl0aWNzLmNvbS9hcGkvbWNwIn0%3D)

Connect Claude Code, Cursor, VS Code, Windsurf, or Codex to query revenue attribution over Streamable HTTP MCP:

```bash
# Hosted Cloud (OAuth 2.1 — opens browser consent)
claude mcp add --transport http grosslytics https://grosslytics.com/api/mcp

# Self-hosted (per-site read-only gl_pat_ token from /app -> Settings -> API Tokens)
claude mcp add --transport http grosslytics https://analytics.yourdomain.com/api/mcp \
  --header "Authorization: Bearer gl_pat_YOUR_TOKEN"
```

**25 tools** (ranges `24h`, `7d`, `30d`, `90d`, `12m`, or `custom` `from`/`to`, optional `siteId`):
- **Read (19):** `list_sites`, `get_overview`, `query_channel_roas`, `inspect_unmasked_direct`, `get_ai_search_citations`, `get_ai_crawls`, `get_conversion_funnel`, `get_recent_sales`, `get_buyer_journeys`, `compare_buyer_reading_time`, `get_click_map`, `get_campaigns_and_utms`, `get_ltv_by_channel`, `get_geo_and_devices`, `list_funnels_and_alerts`, `get_anomalies`, `get_ai_cogs_margins`, `get_search_keywords`, `get_integrations_status`.
- **Write (6, require `mcp:write` or owner token):** `create_annotation`, `delete_annotation`, `upsert_ad_spend`, `save_funnel`, `toggle_alert`, `trigger_integration_sync`.

## Supported Payment Gateways

| Provider | Visitor matching |
| --- | --- |
| **Stripe** | Auto-tagged Payment Links (`client_reference_id`) or `metadata.visitor_id` |
| **Paddle Billing** | `customData.visitor_id` |
| **Polar** | Auto-tagged checkout links (`reference_id`) or `metadata.visitor_id` |
| **Dodo Payments** | Auto-tagged checkout links (`metadata_visitor_id`) or `metadata.visitor_id` |
| **Razorpay** | `notes.visitor_id` |
| **Cashfree** | `order_tags.visitor_id` |
| **Gumroad** | Auto-tagged product links (`?visitor_id=`) |
| **PayPal** | `purchase_units[].custom_id` |
| **RevenueCat** | Subscriber attribute `visitor_id` |
| **Lemon Squeezy** | `meta.custom_data.visitor_id` |
| **Creem** | `metadata.visitor_id` |
| **Payments REST API** | `POST /api/payments` & `/api/payments/refund` with `gl_pk_` write key |

See [DEPLOY.md](DEPLOY.md) and [grosslytics.com/docs/](https://grosslytics.com/docs/) for full webhook, REST API, and MCP setup instructions.

## License

This Community Edition repository is licensed under the **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)). Commercial licenses without AGPL obligations are available at [grosslytics.com/#pricing](https://grosslytics.com/#pricing).

If Grosslytics helps you see which channels actually pay, consider starring the repo!
