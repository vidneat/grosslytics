# Privacy Audit — Grosslytics Tracker

This document provides a line-by-line audit of everything [`packages/tracker/src/g.ts`](./packages/tracker/src/g.ts), [`packages/tracker/src/c.ts`](./packages/tracker/src/c.ts), and [`packages/shared/src/privacy.ts`](./packages/shared/src/privacy.ts) read, store, and transmit in a visitor's browser.

## 1. Cookies & Fingerprinting

- **Cookies read or written:** None (`document.cookie` is never accessed).
- **Fingerprinting:** None (no canvas, WebGL, audio, font, screen resolution, or hardware concurrency probes).
- **Bot suppression:** Exits immediately when `navigator.webdriver` is truthy.

## 2. Browser Storage Used

Only three keys are stored, strictly in first-party Web Storage (with graceful fallback to an in-memory random ID if storage is blocked):

| Storage | Key | Value | Purpose |
| :--- | :--- | :--- | :--- |
| `localStorage` | `gl_vid` | 128-bit random ID (`crypto.getRandomValues`) | Links a visitor's checkout webhook back to their acquisition source |
| `sessionStorage` | `gl_ses` | 128-bit random ID (`crypto.getRandomValues`) | Groups pageviews within a single tab session |
| `sessionStorage` | `gl_s` | Resolved source string (e.g. `chatgpt.com (AI)`) | Preserves the entry source during internal navigation so your own domain never overwrites attribution |
| `sessionStorage` | `gl_u` | Serialized UTM tuple (`[source, medium, campaign, content, term]`) | Preserves paid/email UTMs across same-site page loads without cookies |

## 3. Client-Side PII Redaction ([`packages/shared/src/privacy.ts`](./packages/shared/src/privacy.ts))

Before any event is serialized or sent:

1. **Query strings & fragments stripped:** `analyticsPath()` splits on `?` and `#` and discards everything after them.
2. **Sensitive auth/invite paths redacted:** Segments following `/reset`, `/reset-password`, `/password-reset`, `/verify`, `/verify-email`, `/magic-link`, `/invite`, `/oauth`, or `/token` are replaced with `/:redacted`.
3. **Email addresses in paths redacted:** Any path segment containing `@` or `%40` is replaced with `/:redacted`.
4. **UUIDs & long tokens redacted:** Any UUID or 24+ character alphanumeric/underscore token in a path segment is replaced with `/:redacted`.
5. **Referrer paths stripped:** `referrerHost()` parses `document.referrer` and keeps only the `hostname` for `http:`/`https:` URLs (rejecting `javascript:` or non-HTTP schemes, and dropping all referrer paths/queries).

## 4. Checkout Link Decoration ([`packages/tracker/src/g.ts`](./packages/tracker/src/g.ts))

`g.js` appends the anonymous `vid` **only** to `https:` links whose exact hostname matches one of four checkout providers, and **never** overwrites an existing parameter:

- `buy.stripe.com`, `checkout.stripe.com` → `client_reference_id`
- `polar.sh`, `buy.polar.sh` → `reference_id`
- `checkout.dodopayments.com` → `metadata_visitor_id`
- `gumroad.com`, `*.gumroad.com` → `visitor_id`

## 5. Opt-In Click Map ([`packages/tracker/src/c.ts`](./packages/tracker/src/c.ts))

`c.js` is never loaded unless you explicitly add its `<script>` tag. When enabled:

- Ignores clicks when `document.designMode === 'on'` or inside `[contenteditable]` or `[data-gl-private]` subtrees.
- Never reads visible `.innerText` or typed text (`.value`) on any element — it uses only explicit static attributes (`aria-label`, `data-gl-goal`, `name`, `placeholder`, `type` on form fields, or `id`), falling back to the lowercase tag name.
- Labels are whitespace-normalized and truncated to 60 characters.
- Only fires on the 1st click and (if repeated 3 times within 700 ms) the 3rd click (`rage: 1`).

## 6. Network Transport

Events are sent via `fetch(api, { method: 'POST', body, keepalive: true, mode: 'no-cors', referrerPolicy: 'strict-origin' })`. No credentials or cookies are attached.
