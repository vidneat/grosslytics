import { Hono } from 'hono';
import * as v from 'valibot';
import { DashboardQuerySchema } from '@grosslytics/shared/schemas';
import { isTimeZone } from '@grosslytics/shared/attribution';
import { D1StorageAdapter, loadUsdRates, queryDashboard, siteRange } from '@grosslytics/db-d1';
import { DASH_RANGES, MAX_FUNNEL_STEPS, RETENTION_DAYS, type DashFilter } from '@grosslytics/shared/dashboard';
import { MAX_CUSTOM_DAYS } from '@grosslytics/shared/attribution';
import type { AttributionModel } from '@grosslytics/shared/types';
import type { Bindings } from '../env.js';
import { hashToken, newTokenSecret } from '../auth.js';
import { formatMinorDecimal, isSupportedCurrency, REPORTING_CURRENCIES } from '@grosslytics/shared/money';
import { FOOTER_SNIPPET, PAYMENT_GATEWAYS } from '@grosslytics/shared/constants';
import { extractPayment, recordPayment } from './webhooks.js';
import { footerRequired, verifyFooter } from '../footer.js';
import { isDnsHostname } from '../domains.js';
import { encryptSiteSecret, hasSiteSecretsKey } from '../site-secrets.js';
import { saveStripeActivity } from '../stripe-revenue.js';

export const statsRoute = new Hono<{ Bindings: Bindings }>();

// GET /api/stats - Channel analytics with multi-touch attribution
statsRoute.get('/', async (c) => {
	const query = c.req.query();
	const parsed = v.safeParse(DashboardQuerySchema, query);
	if (!parsed.success) {
		return c.json({ error: 'Invalid query parameters', issues: parsed.issues }, 400);
	}

	const { siteId, range = '30d', model = 'first' } = parsed.output;
	const { start, end } = await siteRange(c.env.DB, siteId, range as '24h' | '7d' | '30d' | '90d');

	const adapter = new D1StorageAdapter(c.env.DB);
	const stats = await adapter.queryChannelStats(
		siteId,
		start,
		end,
		model as AttributionModel,
	);

	return c.json({
		siteId,
		range,
		model,
		start,
		end,
		channels: stats,
	});
});

// GET /api/stats/journey/:vid - Buyer Journey Inspector
statsRoute.get('/journey/:vid', async (c) => {
	const vid = c.req.param('vid');
	const siteId = c.req.query('siteId');

	if (!siteId) {
		return c.json({ error: 'siteId required' }, 400);
	}

	const adapter = new D1StorageAdapter(c.env.DB);
	const journey = await adapter.getBuyerJourney(siteId, vid);

	return c.json({
		siteId,
		visitorId: vid,
		events: journey,
	});
});

// GET /api/stats/live - WebSocket upgrade to SiteLiveHub Durable Object
statsRoute.get('/live-ticket', async (c) => {
	const grant = c.get('liveGrant');
	if (!grant) return c.text('siteId required', 400);
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(grant.siteId).first();
	if (!site) return c.text('Unknown site', 404);
	const ticket = 'gl_live_' + newTokenSecret().slice('gl_pat_'.length);
	await c.env.DB.prepare('INSERT INTO live_tickets VALUES (?, ?, ?, ?, unixepoch() + 30)').bind(await hashToken(ticket), grant.siteId, grant.kind, grant.hash).run();
	return c.json({ ticket }, 200, { 'Cache-Control': 'no-store' });
});

statsRoute.get('/live', async (c) => {
	const siteId = c.req.query('siteId');
	if (!siteId) {
		return c.text('siteId required', 400);
	}

	if (!c.env.SITE_LIVE_HUB) {
		return c.text('Durable Objects not configured', 500);
	}

	const id = c.env.SITE_LIVE_HUB.idFromName(siteId);
	const stub = c.env.SITE_LIVE_HUB.get(id);

	const request = new Request(c.req.raw);
	request.headers.set('x-grosslytics-live-grant', JSON.stringify(c.get('liveGrant')));
	request.headers.set('sec-websocket-protocol', 'grosslytics-live');
	request.headers.delete('cookie');
	request.headers.delete('authorization');
	return stub.fetch(request);
});


// range=custom needs from and to (site-local YYYY-MM-DD, both included)
const rangeFields = {
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	range: v.optional(v.picklist(DASH_RANGES), '30d'),
	from: v.optional(v.pipe(v.string(), v.isoDate())),
	to: v.optional(v.pipe(v.string(), v.isoDate())),
};
/** The custom dates when the range is custom and they are usable; `false` when it is custom and they are not. */
function customRange(p: { range: string; from?: string; to?: string }) {
	if (p.range !== 'custom') return undefined;
	const days = p.from && p.to ? (Date.parse(p.to) - Date.parse(p.from)) / 86_400_000 + 1 : 0;
	return days >= 1 && days <= MAX_CUSTOM_DAYS ? { from: p.from!, to: p.to! } : false;
}

const DashParams = v.object({
	...rangeFields,
	model: v.optional(v.picklist(['first', 'last', 'linear']), 'first'),
	mode: v.optional(v.picklist(['gross', 'net', 'profit']), 'net'),
	source: v.optional(v.pipe(v.string(), v.maxLength(512))),
	page: v.optional(v.pipe(v.string(), v.maxLength(2048))),
	country: v.optional(v.pipe(v.string(), v.maxLength(8))),
	device: v.optional(v.pipe(v.string(), v.maxLength(16))),
});
export type DashParamsInput = v.InferInput<typeof DashParams>;

/** Parses dashboard query params into queryDashboard() options; shared with the public share route. */
export function parseDashParams(query: Record<string, string>) {
	const parsed = v.safeParse(DashParams, query);
	if (!parsed.success) return null;
	const p = parsed.output;
	const filters: DashFilter[] = (['source', 'page', 'country', 'device'] as const).flatMap((dim) => (p[dim] ? [{ dim, value: p[dim]! }] : []));
	const custom = customRange(p);
	if (custom === false) return null;
	return { siteId: p.siteId, range: p.range, custom, model: p.model, mode: p.mode, filters };
}

// GET /api/stats/dashboard - every dashboard panel in one response
statsRoute.get('/dashboard', async (c) => {
	const p = parseDashParams(c.req.query());
	if (!p) return c.json({ error: 'Invalid query parameters' }, 400);
	return c.json(await queryDashboard(c.env.DB, p.siteId, p), 200, { 'Cache-Control': 'private, no-store' });
});

// GET /api/stats/sites - sites this API serves (on Hosted Cloud, the signed-in account's), with the payment gateways that have a webhook secret
statsRoute.get('/sites', async (c) => {
	c.header('Cache-Control', 'private, no-store');
	const cols = "s.site_id AS id, s.domain, s.name, s.public_share_enabled AS shared, COALESCE(s.timezone, 'UTC') AS timezone, (SELECT group_concat(gateway) FROM site_secrets x WHERE x.site_id = s.site_id) AS payments, COALESCE((SELECT days FROM site_retention r WHERE r.site_id = s.site_id), 0) AS retention, EXISTS (SELECT 1 FROM site_footer f WHERE f.site_id = s.site_id) AS footer";
	const { results } = await c.env.DB.prepare(`SELECT ${cols} FROM sites s ORDER BY s.created_at`).all<Record<string, unknown> & { payments: string | null; footer: number; domain: string }>();
	const gate = footerRequired(c.env);
	return c.json({ sites: results.map(({ footer, ...r }) => ({ ...r, verifyDomain: false, payments: r.payments ? r.payments.split(',') : [], locked: gate && !footer && r.domain !== 'localhost' })) });
});

const SiteBody = v.object({
	// Accepts a pasted URL ("https://www.acme.io/pricing" → "acme.io"); `localhost` is for local testing
	domain: v.pipe(
		v.string(),
		v.transform((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/:?#].*$/, '')),
		v.check((domain) => domain === 'localhost' || isDnsHostname(domain)),
		v.maxLength(255),
	),
	name: v.optional(v.pipe(v.string(), v.maxLength(255))),
	currency: v.optional(v.picklist(REPORTING_CURRENCIES), 'USD'),
	// Sent automatically from the browser, so an unknown zone falls back to UTC instead of blocking site creation
	timezone: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(64), v.check(isTimeZone)), 'UTC'), 'UTC'),
});

// POST /api/stats/sites - add a site; returns its id for the tracker's data-site-id
statsRoute.post('/sites', async (c) => {
	const parsed = v.safeParse(SiteBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Enter a domain like acme.io, or localhost for testing.' }, 400);
	const id = `gl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
	await c.env.DB.prepare('INSERT INTO sites (site_id, domain, name, currency, timezone) VALUES (?, ?, ?, ?, ?)').bind(id, parsed.output.domain, parsed.output.name || parsed.output.domain, parsed.output.currency, parsed.output.timezone).run();
	return c.json({ id, domain: parsed.output.domain }, 201);
});

// POST /api/stats/sites/:id/footer - look for the "Powered by Grosslytics" link on the site's homepage now
statsRoute.post('/sites/:id/footer', async (c) => {
	if (!footerRequired(c.env)) return c.json({ error: 'Footer verification is unavailable on this deployment.' }, 404);
	const id = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT domain FROM sites WHERE site_id = ?').bind(id).first<{ domain: string }>();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const result = await verifyFooter(c.env.DB, id, site.domain);
	if (result === 'ok') return c.json({ ok: true });
	return c.json(
		{
			error:
				result === 'unreachable'
					? `Could not load https://${site.domain}/. Check the site is online, then try again.`
					: `No “Powered by Grosslytics” link found on https://${site.domain}/. Add ${FOOTER_SNIPPET} to the page's HTML, then try again.`,
		},
		422,
	);
});

// POST /api/stats/sites/:id/timezone - the IANA zone the dashboard's days, hours and heatmap use
statsRoute.post('/sites/:id/timezone', async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as { timezone?: unknown };
	if (typeof body.timezone !== 'string' || body.timezone.length > 64 || !isTimeZone(body.timezone)) return c.json({ error: 'Pick a timezone such as Europe/London.' }, 400);
	await c.env.DB.prepare('UPDATE sites SET timezone = ? WHERE site_id = ?').bind(body.timezone, c.req.param('id')).run();
	return c.json({ ok: true });
});

const FunnelBody = v.object({
	steps: v.pipe(
		v.array(
			v.object({
				label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(60)),
				kind: v.picklist(['visit', 'page', 'goal', 'payment']),
				match: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
			}),
		),
		v.check((steps) => steps.length === 0 || (steps.length >= 2 && steps.length <= MAX_FUNNEL_STEPS)),
	),
});

// POST /api/stats/sites/:id/funnel {steps} - save custom sequential funnel steps (empty array resets to default)
statsRoute.post('/sites/:id/funnel', async (c) => {
	const parsed = v.safeParse(FunnelBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: `Define between 2 and ${MAX_FUNNEL_STEPS} funnel steps, or pass an empty list to reset.` }, 400);
	const id = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(id).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const steps = parsed.output.steps.map((s) => ({
		label: s.label,
		kind: s.kind,
		...(s.kind === 'page' ? { match: s.match ? (s.match.startsWith('/') ? s.match : `/${s.match}`) : '/' } : s.kind === 'goal' && s.match ? { match: s.match } : {}),
	}));
	await (steps.length === 0
		? c.env.DB.prepare('DELETE FROM site_funnels WHERE site_id = ?').bind(id)
		: c.env.DB.prepare('INSERT INTO site_funnels (site_id, steps_json) VALUES (?, ?) ON CONFLICT (site_id) DO UPDATE SET steps_json = excluded.steps_json').bind(id, JSON.stringify(steps))
	).run();
	return c.json({ ok: true, steps });
});

// POST /api/stats/sites/:id/retention {days} - delete this site's raw events after that many days (the daily cron does it); 0 keeps them forever
statsRoute.post('/sites/:id/retention', async (c) => {
	const { days } = (await c.req.json().catch(() => ({}))) as { days?: unknown };
	if (!RETENTION_DAYS.includes(days as (typeof RETENTION_DAYS)[number])) return c.json({ error: 'Pick one of the listed periods.' }, 400);
	const id = c.req.param('id');
	await (days === 0
		? c.env.DB.prepare('DELETE FROM site_retention WHERE site_id = ?').bind(id)
		: c.env.DB.prepare('INSERT INTO site_retention (site_id, days) VALUES (?, ?) ON CONFLICT (site_id) DO UPDATE SET days = excluded.days').bind(id, days)
	).run();
	return c.json({ ok: true });
});

// POST /api/stats/sites/:id/secrets {gateway, secret} - the payment webhook's signing secret; an empty secret removes it.
// Write-only: secrets are never returned. Needed on Hosted Cloud, where env secrets can't be per customer.
statsRoute.post('/sites/:id/secrets', async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as { gateway?: unknown; secret?: unknown };
	const gateway = body.gateway as (typeof PAYMENT_GATEWAYS)[number];
	if (!PAYMENT_GATEWAYS.includes(gateway)) return c.json({ error: 'Unknown payment provider.' }, 400);
	const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
	if (secret && (secret.length < 8 || secret.length > 512)) return c.json({ error: 'That does not look like a webhook signing secret.' }, 400);
	const site = c.req.param('id');
	if (secret && !hasSiteSecretsKey(c.env.SITE_SECRETS_KEY)) return c.json({ error: 'The server needs SITE_SECRETS_KEY to store webhook credentials.' }, 503);
	await (secret
		? c.env.DB.prepare('INSERT INTO site_secrets (site_id, gateway, secret) VALUES (?, ?, ?) ON CONFLICT (site_id, gateway) DO UPDATE SET secret = excluded.secret').bind(site, gateway, await encryptSiteSecret(c.env, site, gateway, secret))
		: c.env.DB.prepare('DELETE FROM site_secrets WHERE site_id = ? AND gateway = ?').bind(site, gateway)
	).run();
	return c.json({ ok: true });
});

// POST /api/stats/sites/:id/share - turn the public revenue page on or off
statsRoute.post('/sites/:id/share', async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
	if (typeof body.enabled !== 'boolean') return c.json({ error: 'Choose whether to publish the page.' }, 400);
	const siteId = c.req.param('id');
	await c.env.DB.prepare('UPDATE sites SET public_share_enabled = ? WHERE site_id = ?').bind(Number(body.enabled), siteId).run();
	return c.json({ ok: true });
});

statsRoute.post('/sites/:id/crawl-key', async (c) => {
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const key = 'gl_crawl_' + newTokenSecret().slice('gl_pat_'.length);
	await c.env.DB.prepare('INSERT INTO site_crawl_keys VALUES (?, ?) ON CONFLICT (site_id) DO UPDATE SET key_hash = excluded.key_hash').bind(siteId, await hashToken(key)).run();
	return c.json({ key }, 201, { 'Cache-Control': 'no-store' });
});

const AdSpendBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	source: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
	date: v.pipe(v.string(), v.isoDate()),
	amountCents: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

// POST /api/stats/ad-spend - daily spend per source (sets, not adds, so re-imports are safe)
statsRoute.post('/ad-spend', async (c) => {
	const parsed = v.safeParse(AdSpendBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'siteId, source, date (YYYY-MM-DD) and amountCents required' }, 400);
	const b = parsed.output;
	await c.env.DB.prepare('INSERT INTO ad_spend (site_id, source, spend_date, amount_cents) VALUES (?, ?, ?, ?) ON CONFLICT (site_id, source, spend_date) DO UPDATE SET amount_cents = excluded.amount_cents')
		.bind(b.siteId, b.source, b.date, b.amountCents)
		.run();
	return c.json({ ok: true });
});

const AdSpendRows = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	rows: v.pipe(v.array(v.object({ source: AdSpendBody.entries.source, date: AdSpendBody.entries.date, amountCents: AdSpendBody.entries.amountCents })), v.minLength(1), v.maxLength(2000)),
});

// POST /api/stats/ad-spend/bulk - a CSV import (date, source, amount); same set-not-add rule, one transaction
statsRoute.post('/ad-spend/bulk', async (c) => {
	const parsed = v.safeParse(AdSpendRows, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Each row needs a date (YYYY-MM-DD), a source and an amount of 0 or more. Up to 2,000 rows.' }, 400);
	const { siteId, rows } = parsed.output;
	const stmt = c.env.DB.prepare('INSERT INTO ad_spend (site_id, source, spend_date, amount_cents) VALUES (?, ?, ?, ?) ON CONFLICT (site_id, source, spend_date) DO UPDATE SET amount_cents = excluded.amount_cents');
	await c.env.DB.batch(rows.map((r) => stmt.bind(siteId, r.source, r.date, r.amountCents)));
	return c.json({ ok: true, saved: rows.length });
});

const AnnotationBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	at: v.pipe(v.number(), v.integer(), v.minValue(0)),
	label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
});

// POST /api/stats/annotations - a marker on the chart ("Launched on Product Hunt")
statsRoute.post('/annotations', async (c) => {
	const parsed = v.safeParse(AnnotationBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'siteId, at (unix seconds) and label required' }, 400);
	const b = parsed.output;
	await c.env.DB.prepare('INSERT INTO annotations (site_id, at, label) VALUES (?, ?, ?)').bind(b.siteId, b.at, b.label).run();
	return c.json({ ok: true }, 201);
});

// POST /api/stats/annotations/:id/delete {siteId} - remove a chart note; the site must match, so a note id alone can't reach another site
statsRoute.post('/annotations/:id/delete', async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as { siteId?: unknown };
	if (typeof body.siteId !== 'string') return c.json({ error: 'siteId required' }, 400);
	const res = await c.env.DB.prepare('DELETE FROM annotations WHERE id = ? AND site_id = ?').bind(Number(c.req.param('id')), body.siteId).run();
	return res.meta.changes ? c.json({ ok: true }) : c.json({ error: 'That note no longer exists.' }, 404);
});

// API tokens: read-only, one site each, for MCP, scripts or a teammate. Master API_TOKEN only (enforced in requireToken).
const TokenBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
});

// GET /api/stats/tokens?siteId= - tokens for one site (never the secrets)
statsRoute.get('/tokens', async (c) => {
	const siteId = c.req.query('siteId');
	if (!siteId) return c.json({ error: 'siteId required' }, 400);
	const { results } = await c.env.DB.prepare('SELECT id, name, suffix, created_at AS createdAt, last_used_at AS lastUsedAt FROM api_tokens WHERE site_id = ? ORDER BY created_at DESC').bind(siteId).all();
	return c.json({ tokens: results });
});

// POST /api/stats/tokens - create one; the secret is returned this once and only its hash is stored
statsRoute.post('/tokens', async (c) => {
	const parsed = v.safeParse(TokenBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Give the token a name.' }, 400);
	const site = await c.env.DB.prepare('SELECT site_id FROM sites WHERE site_id = ?').bind(parsed.output.siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const token = newTokenSecret();
	const id = crypto.randomUUID();
	await c.env.DB.prepare('INSERT INTO api_tokens (id, site_id, name, token_hash, suffix) VALUES (?, ?, ?, ?, ?)')
		.bind(id, parsed.output.siteId, parsed.output.name, await hashToken(token), token.slice(-4))
		.run();
	return c.json({ id, name: parsed.output.name, token }, 201, { 'Cache-Control': 'no-store' });
});

// POST /api/stats/tokens/:id/revoke - takes effect on the next request
statsRoute.post('/tokens/:id/revoke', async (c) => {
	await c.env.DB.prepare('DELETE FROM api_tokens WHERE id = ?').bind(c.req.param('id')).run();
	return c.json({ ok: true });
});

const RangeQuery = v.object(rangeFields);
/** Start and end for the AI-crawl and click panels, or null for bad params. */
async function panelRange(db: D1Database, query: Record<string, string>) {
	const q = v.safeParse(RangeQuery, query);
	const custom = q.success ? customRange(q.output) : false;
	if (!q.success || custom === false) return null;
	return { siteId: q.output.siteId, ...(await siteRange(db, q.output.siteId, q.output.range, undefined, custom)) };
}

// GET /api/stats/ai-crawls - which AI bots read which pages (reported server-side, see /docs)
statsRoute.get('/ai-crawls', async (c) => {
	const q = await panelRange(c.env.DB, c.req.query());
	if (!q) return c.json({ error: 'siteId required; a custom range needs from and to (YYYY-MM-DD)' }, 400);
	const { siteId, start, end } = q;
	const where = "FROM ai_crawls WHERE site_id = ?1 AND day >= date(?2, 'unixepoch') AND day <= date(?3 - 1, 'unixepoch')";
	const [bots, pages] = await c.env.DB.batch<{ k: string; hits: number }>([
		c.env.DB.prepare(`SELECT bot AS k, SUM(hits) AS hits ${where} GROUP BY bot ORDER BY hits DESC LIMIT 20`).bind(siteId, start, end),
		c.env.DB.prepare(`SELECT path AS k, SUM(hits) AS hits ${where} GROUP BY path ORDER BY hits DESC LIMIT 20`).bind(siteId, start, end),
	]);
	return c.json({ bots: bots!.results, pages: pages!.results });
});

// GET /api/stats/clicks - what people click on pages running the opt-in click script (c.js)
statsRoute.get('/clicks', async (c) => {
	const q = await panelRange(c.env.DB, c.req.query());
	if (!q) return c.json({ error: 'siteId required; a custom range needs from and to (YYYY-MM-DD)' }, 400);
	const { siteId, start, end } = q;
	const { results } = await c.env.DB.prepare(
		`WITH click_events AS (
		 SELECT event_name, visitor_id, CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.custom') END AS custom
		 FROM events WHERE site_id = ?1 AND event_type = 'click' AND created_at >= ?2 AND created_at < ?3
		), safe_clicks AS (
		 SELECT event_name, visitor_id, CASE WHEN json_valid(custom) THEN custom END AS meta FROM click_events
		)
		SELECT event_name AS page, json_extract(meta, '$.el') AS el, COUNT(*) AS clicks, COUNT(DISTINCT visitor_id) AS visitors,
		 COUNT(CASE WHEN json_extract(meta, '$.dead') = 1 THEN 1 END) AS dead,
		 COUNT(CASE WHEN json_extract(meta, '$.rage') = 1 THEN 1 END) AS rage,
		 COUNT(DISTINCT CASE WHEN visitor_id IN (SELECT visitor_id FROM reported_payments WHERE site_id = ?1 AND reported_status = 'succeeded' AND visitor_id IS NOT NULL) THEN visitor_id END) AS buyers
		 FROM safe_clicks WHERE json_type(meta, '$.el') = 'text'
		 GROUP BY page, el ORDER BY clicks DESC LIMIT 100`,
	).bind(siteId, start, end).all();
	return c.json({ clicks: results });
});

const ImportBody = v.object({
	key: v.pipe(v.string(), v.trim(), v.regex(/^(sk|rk)_(live|test)_[A-Za-z0-9]+$/)),
	kind: v.optional(v.picklist(['sessions', 'invoices', 'charges', 'refunds']), 'sessions'),
	after: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_]+$/), v.maxLength(255))),
});
// POST /api/stats/sites/:id/import/stripe {key, kind?, after?} - past Stripe payments, one page per call. The key is used for this call only and never stored.
statsRoute.post('/sites/:id/import/stripe', async (c) => {
	const parsed = v.safeParse(ImportBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Paste a Stripe secret or restricted key (sk_… or rk_…).' }, 400);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT currency FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string }>();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const { key, kind, after } = parsed.output;
	const ledger = kind === 'charges' || kind === 'refunds';
	const following = { sessions: 'invoices', invoices: 'charges', charges: 'refunds', refunds: null } as const;
	const nextKind = following[kind];
	const endpoint = kind === 'sessions' ? 'checkout/sessions' : kind;
	// Payment upserts use more D1 statements than a ledger row.
	const params = new URLSearchParams({ limit: ledger ? '40' : '4' });
	if (kind === 'sessions') params.set('status', 'complete');
	if (kind === 'invoices') params.set('status', 'paid');
	if (ledger) params.set('expand[]', 'data.balance_transaction');
	if (after) params.set('starting_after', after);
	const observedAt = Math.floor(Date.now() / 1000);
	const headers: Record<string, string> = { authorization: `Bearer ${key}` };
	// Preserve the invoice's PaymentIntent and Charge references on history imports.
	if (kind === 'invoices') headers['stripe-version'] = '2024-10-28.acacia';
	const res = await fetch(`https://api.stripe.com/v1/${endpoint}?${params}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
	if (ledger && res.status === 403) {
		await res.body?.cancel();
		return c.json({ imported: 0, skipped: 0, next: nextKind ? { kind: nextKind } : null, auditUnavailable: kind });
	}
	const page = (await res.json().catch(() => null)) as { data?: any[]; has_more?: boolean } | null;
	if (!res.ok || !Array.isArray(page?.data)) return c.json({ error: `Stripe could not list ${kind} (${res.status}). Check the key and its read permissions.` }, 400);

	const usdRates = await loadUsdRates(c.env.DB);
	let imported = 0;
	let skipped = 0;
	for (const obj of page.data) {
		if (ledger) {
			if (obj.currency && isSupportedCurrency(obj.currency, usdRates)) await saveStripeActivity(c.env.DB, siteId, kind === 'charges' ? 'charge' : 'refund', obj, observedAt);
			continue;
		}
		const type = kind === 'sessions' ? 'checkout.session.completed' : 'invoice.paid';
		const p = extractPayment('stripe', { id: `import:revenue-v2:${obj.id}`, type, data: { object: obj } }, new Headers());
		if (!p || !isSupportedCurrency(p.currency, usdRates)) {
			skipped++;
			continue;
		}
		if ((await recordPayment(c.env, siteId, 'stripe', p, false, usdRates)) === 'recorded') imported++;
		else skipped++;
	}
	const last = page.data.at(-1)?.id as string | undefined;
	const next = page.has_more && last ? { kind, after: last } : nextKind ? { kind: nextKind } : null;
	return c.json({ imported, skipped, next });
});

// Owner CSV export, one page at a time, with no customer identifiers.
statsRoute.get('/sites/:id/stripe-audit', async (c) => {
	const siteId = c.req.param('id');
	const q = parseDashParams({ ...c.req.query(), siteId });
	const after = c.req.query('after');
	const cursor = after ? /^(\d{1,12}):([A-Za-z0-9_]{1,255})$/.exec(after) : null;
	if (!q || (after && !cursor)) return c.json({ error: 'Invalid audit range or cursor.' }, 400);
	const site = await new D1StorageAdapter(c.env.DB).getSite(siteId);
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const { start, end } = await siteRange(c.env.DB, siteId, q.range, undefined, q.custom);
	const { results } = await c.env.DB.prepare(
		`SELECT p.created_at, p.payment_id, upper(p.currency) AS currency,
		 (SELECT group_concat(reference_id) FROM payment_references WHERE site_id = p.site_id AND gateway = p.gateway AND payment_id = p.payment_id) AS stripe_references,
		 json_extract(details, '$.charge_ids') AS charge_ids, json_extract(details, '$.refund_ids') AS refund_ids,
		 charged_cents, charged_cents - gross_amount_cents AS original_tax_cents, refunded_cents,
		 reported_fee, fee_source, reported_gross, reported_net, reported_status, first_touch_source, attribution_reason
		 FROM reported_payments p WHERE site_id = ?1 AND gateway = 'stripe'
		 AND created_at >= ?2 AND created_at < ?3 AND reported_status IN ('succeeded', 'refunded')
		 AND (created_at, payment_id) > (?4, ?5)
		 ORDER BY created_at, payment_id LIMIT 501`,
	).bind(siteId, start, end, cursor ? Number(cursor[1]) : start, cursor?.[2] ?? '').all<{
		created_at: number; payment_id: string; currency: string; stripe_references: string | null; charge_ids: string | null; refund_ids: string | null;
		charged_cents: number; original_tax_cents: number; refunded_cents: number; reported_fee: number; fee_source: string;
		reported_gross: number; reported_net: number; reported_status: string; first_touch_source: string; attribution_reason: string | null;
	}>();
	const page = results.slice(0, 500);
	const last = page.at(-1);
	const rows = page.map((p) => {
		const d = (cents: number) => formatMinorDecimal(cents, p.currency);
		return [
			new Date(p.created_at * 1000).toISOString(), p.payment_id, p.stripe_references ?? '', p.charge_ids ?? '', p.refund_ids ?? '', p.currency,
			d(p.charged_cents), d(p.original_tax_cents), d(p.refunded_cents), d(p.reported_fee), p.fee_source,
			d(p.reported_gross), d(p.reported_net), p.reported_status, p.first_touch_source, p.attribution_reason ?? '',
		];
	});
	return c.json({ rows, next: last && results.length > 500 ? `${last.created_at}:${last.payment_id}` : null }, 200, { 'Cache-Control': 'no-store' });
});
