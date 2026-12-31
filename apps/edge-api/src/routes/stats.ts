import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import * as v from 'valibot';
import { DashboardQuerySchema } from '@grosslytics/shared/schemas';
import { isTimeZone } from '@grosslytics/shared/attribution';
import { D1StorageAdapter, loadUsdRates, queryDashboard, siteRange } from '@grosslytics/db-d1';
import { DASH_DIMENSIONS, DASH_RANGES, DEFAULT_FUNNEL_STEPS, MAX_FUNNEL_STEPS, RETENTION_DAYS, type DashCustomRange, type DashFilter, type DashRange } from '@grosslytics/shared/dashboard';
import { MAX_CUSTOM_DAYS } from '@grosslytics/shared/attribution';
import { analyticsPath } from '@grosslytics/shared/privacy';
import type { AttributionModel } from '@grosslytics/shared/types';
import type { Bindings } from '../env.js';
import { hashToken, newTokenSecret } from '../auth.js';
import { WRITE_KEY_PREFIX } from './payments.js';
import { formatMinorDecimal, isSupportedCurrency, REPORTING_CURRENCIES } from '@grosslytics/shared/money';
import { FOOTER_SNIPPET, WEBHOOK_GATEWAYS } from '@grosslytics/shared/constants';
import { extractPayment, recordPayment } from './webhooks.js';
import { footerRequired, verifyFooter } from '../footer.js';
import { isDnsHostname, resolvesPublicly } from '../domains.js';
import { limited } from '../limits.js';
import { decryptSiteSecret, encryptSiteSecret, hasSiteSecretsKey } from '../site-secrets.js';
import { saveStripeActivity } from '../stripe-revenue.js';
import { ALERT_CHANNELS, ALERT_EVENTS, dispatchTestAlert, validateAlertTarget } from '../alerts.js';
import { AI_PROVIDERS, askProfitAnalyst, validateAiBaseUrl, type AiConfig } from '../ai.js';
import {
	buildOAuthStartUrl,
	INTEGRATION_PROVIDERS,
	listSiteIntegrations,
	OAUTH_NONCE_COOKIE,
	syncIntegration,
	upsertIntegrationConfig,
	type IntegrationProvider,
} from '../integrations.js';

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
	model: v.optional(v.picklist(['first', 'last', 'linear', 'last_non_direct', 'time_decay']), 'first'),
	mode: v.optional(v.picklist(['gross', 'net', 'profit']), 'net'),
	funnelId: v.optional(v.pipe(v.string(), v.maxLength(64))),
	source: v.optional(v.pipe(v.string(), v.maxLength(512))),
	page: v.optional(v.pipe(v.string(), v.maxLength(2048))),
	country: v.optional(v.pipe(v.string(), v.maxLength(12))),
	device: v.optional(v.pipe(v.string(), v.maxLength(20))),
	campaign: v.optional(v.pipe(v.string(), v.maxLength(256))),
	medium: v.optional(v.pipe(v.string(), v.maxLength(256))),
	category: v.optional(v.pipe(v.string(), v.maxLength(128))),
	browser: v.optional(v.pipe(v.string(), v.maxLength(64))),
	os: v.optional(v.pipe(v.string(), v.maxLength(64))),
	city: v.optional(v.pipe(v.string(), v.maxLength(128))),
	gateway: v.optional(v.pipe(v.string(), v.maxLength(32))),
	plan: v.optional(v.pipe(v.string(), v.maxLength(160))),
});
export type DashParamsInput = v.InferInput<typeof DashParams>;

/** Parses dashboard query params into queryDashboard() options; shared with the public share route. */
export function parseDashParams(query: Record<string, string>) {
	const parsed = v.safeParse(DashParams, query);
	if (!parsed.success) return null;
	const p = parsed.output;
	const filters: DashFilter[] = DASH_DIMENSIONS.flatMap((dim) => (p[dim] ? [{ dim, value: p[dim]! }] : []));
	const custom = customRange(p);
	if (custom === false) return null;
	return { siteId: p.siteId, range: p.range, custom, model: p.model, mode: p.mode, filters, funnelId: p.funnelId };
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
	const cols = "s.site_id AS id, s.domain, s.name, s.public_share_enabled AS shared, COALESCE(s.timezone, 'UTC') AS timezone, (SELECT group_concat(gateway) FROM site_secrets x WHERE x.site_id = s.site_id AND x.gateway NOT LIKE '%:%') AS payments, COALESCE((SELECT days FROM site_retention r WHERE r.site_id = s.site_id), 0) AS retention, EXISTS (SELECT 1 FROM site_footer f WHERE f.site_id = s.site_id) AS footer";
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

const FunnelStepSchema = v.object({
	label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(60)),
	kind: v.picklist(['visit', 'page', 'goal', 'scroll', 'payment']),
	match: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
});

const FunnelBody = v.object({
	steps: v.pipe(
		v.array(FunnelStepSchema),
		v.check((steps) => steps.length === 0 || (steps.length >= 2 && steps.length <= MAX_FUNNEL_STEPS)),
	),
});

const NamedFunnelBody = v.object({
	id: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64))),
	name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
	isDefault: v.optional(v.boolean(), false),
	steps: v.pipe(v.array(FunnelStepSchema), v.minLength(2), v.maxLength(MAX_FUNNEL_STEPS)),
});

function normalizeFunnelSteps(rawSteps: v.InferOutput<typeof FunnelStepSchema>[]) {
	return rawSteps.map((s) => ({
		label: s.label,
		kind: s.kind,
		...(s.kind === 'page'
			? { match: s.match ? (s.match.startsWith('/') ? s.match : `/${s.match}`) : '/' }
			: s.kind === 'scroll'
				? { match: String(Math.max(1, Math.min(100, Math.round(Number(s.match) || 50)))) }
				: s.kind === 'goal' && s.match
					? { match: s.match }
					: {}),
	}));
}

// POST /api/stats/sites/:id/funnel {steps} - save the funnel the dashboard shows (empty array resets to default)
statsRoute.post('/sites/:id/funnel', async (c) => {
	const parsed = v.safeParse(FunnelBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: `Define between 2 and ${MAX_FUNNEL_STEPS} funnel steps, or pass an empty list to reset.` }, 400);
	const id = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(id).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const steps = normalizeFunnelSteps(parsed.output.steps);
	// A named funnel (made through the API or MCP) is shown instead of the plain one, so edit that one. Same order as queryDashboard.
	const named = await c.env.DB.prepare(
		'UPDATE site_funnels_v2 SET steps_json = ?2 WHERE id = (SELECT id FROM site_funnels_v2 WHERE site_id = ?1 ORDER BY is_default DESC, created_at ASC, id LIMIT 1)',
	).bind(id, JSON.stringify(steps.length ? steps : DEFAULT_FUNNEL_STEPS)).run();
	if (named.meta.changes) return c.json({ ok: true, steps });
	await (steps.length === 0
		? c.env.DB.prepare('DELETE FROM site_funnels WHERE site_id = ?').bind(id)
		: c.env.DB.prepare('INSERT INTO site_funnels (site_id, steps_json) VALUES (?, ?) ON CONFLICT (site_id) DO UPDATE SET steps_json = excluded.steps_json').bind(id, JSON.stringify(steps))
	).run();
	return c.json({ ok: true, steps });
});

// GET /api/stats/sites/:id/funnels - list all saved named funnels for a site
statsRoute.get('/sites/:id/funnels', async (c) => {
	const siteId = c.req.param('id');
	const { results } = await c.env.DB.prepare(
		'SELECT id, name, steps_json AS stepsJson, is_default AS isDefault, created_at AS createdAt FROM site_funnels_v2 WHERE site_id = ? ORDER BY is_default DESC, created_at ASC',
	).bind(siteId).all<{ id: string; name: string; stepsJson: string; isDefault: number; createdAt: number }>();
	return c.json({
		funnels: results.map((r) => ({ id: r.id, name: r.name, isDefault: Boolean(r.isDefault), steps: JSON.parse(r.stepsJson), createdAt: r.createdAt })),
	});
});

// POST /api/stats/sites/:id/funnels - create or update a named funnel (up to 12 per site)
statsRoute.post('/sites/:id/funnels', async (c) => {
	const parsed = v.safeParse(NamedFunnelBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: `Provide a funnel name and between 2 and ${MAX_FUNNEL_STEPS} steps.` }, 400);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const steps = normalizeFunnelSteps(parsed.output.steps);
	if (parsed.output.id) {
		const existing = await c.env.DB.prepare('SELECT 1 FROM site_funnels_v2 WHERE id = ? AND site_id = ?')
			.bind(parsed.output.id, siteId).first();
		if (!existing) return c.json({ error: 'Funnel not found.' }, 404);
		await c.env.DB.batch([
			...(parsed.output.isDefault ? [c.env.DB.prepare('UPDATE site_funnels_v2 SET is_default = 0 WHERE site_id = ?').bind(siteId)] : []),
			c.env.DB.prepare('UPDATE site_funnels_v2 SET name = ?, steps_json = ?, is_default = ? WHERE id = ? AND site_id = ?')
				.bind(parsed.output.name, JSON.stringify(steps), Number(parsed.output.isDefault), parsed.output.id, siteId),
		]);
		return c.json({ ok: true, id: parsed.output.id, name: parsed.output.name, isDefault: parsed.output.isDefault, steps }, 200);
	}
	const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM site_funnels_v2 WHERE site_id = ?').bind(siteId).first<{ n: number }>();
	if ((count?.n ?? 0) >= 12) return c.json({ error: 'Maximum of 12 funnels per site reached.' }, 409);
	const funnelId = crypto.randomUUID();
	await c.env.DB.batch([
		...(parsed.output.isDefault ? [c.env.DB.prepare('UPDATE site_funnels_v2 SET is_default = 0 WHERE site_id = ?').bind(siteId)] : []),
		c.env.DB.prepare('INSERT INTO site_funnels_v2 (id, site_id, name, steps_json, is_default) VALUES (?, ?, ?, ?, ?)')
			.bind(funnelId, siteId, parsed.output.name, JSON.stringify(steps), Number(parsed.output.isDefault)),
	]);
	return c.json({ ok: true, id: funnelId, name: parsed.output.name, isDefault: parsed.output.isDefault, steps }, 201);
});

// POST /api/stats/sites/:id/funnels/:funnelId/delete
statsRoute.post('/sites/:id/funnels/:funnelId/delete', async (c) => {
	const res = await c.env.DB.prepare('DELETE FROM site_funnels_v2 WHERE id = ? AND site_id = ?')
		.bind(c.req.param('funnelId'), c.req.param('id')).run();
	return res.meta.changes ? c.json({ ok: true }) : c.json({ error: 'Funnel not found.' }, 404);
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
	const gateway = body.gateway as (typeof WEBHOOK_GATEWAYS)[number];
	if (!WEBHOOK_GATEWAYS.includes(gateway)) return c.json({ error: 'Unknown payment provider.' }, 400);
	const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
	if (secret && (secret.length < 8 || secret.length > 512)) return c.json({ error: 'That does not look like a webhook signing secret.' }, 400);
	const site = c.req.param('id');
	if (secret && !hasSiteSecretsKey(c.env.SITE_SECRETS_KEY)) return c.json({ error: 'The server needs SITE_SECRETS_KEY to store webhook credentials.' }, 503);
	await (secret
		? c.env.DB.prepare('INSERT INTO site_secrets (site_id, gateway, secret) VALUES (?, ?, ?) ON CONFLICT (site_id, gateway) DO UPDATE SET secret = excluded.secret').bind(site, gateway, await encryptSiteSecret(c.env, site, gateway, secret))
		: c.env.DB.prepare('DELETE FROM site_secrets WHERE site_id = ? AND gateway = ?').bind(site, gateway)
	).run();
	// A new secret has proved nothing yet, so its history starts over. Best-effort: a stale status must not fail the save.
	await c.env.DB.prepare('DELETE FROM webhook_health WHERE site_id = ? AND gateway = ?').bind(site, gateway).run().catch(() => {});
	return c.json({ ok: true });
});

// GET /api/stats/sites/:id/webhook-health - each payment provider's last verified webhook and last failure
statsRoute.get('/sites/:id/webhook-health', async (c) => {
	c.header('Cache-Control', 'private, no-store');
	const { results } = await c.env.DB.prepare(
		'SELECT gateway, last_event_at AS lastEventAt, last_event AS lastEvent, last_error_at AS lastErrorAt, last_error AS lastError FROM webhook_health WHERE site_id = ?',
	).bind(c.req.param('id')).all();
	return c.json({ health: results });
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
	amountCents: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000_000)),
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
	if (await limited(c.env.LOGIN_LIMITER, `bulk:ad:${siteId}`)) return c.json({ error: 'Too many bulk imports. Try again shortly.' }, 429);
	const stmt = c.env.DB.prepare('INSERT INTO ad_spend (site_id, source, spend_date, amount_cents) VALUES (?, ?, ?, ?) ON CONFLICT (site_id, source, spend_date) DO UPDATE SET amount_cents = excluded.amount_cents');
	await c.env.DB.batch(rows.map((r) => stmt.bind(siteId, r.source, r.date, r.amountCents)));
	return c.json({ ok: true, saved: rows.length });
});

const AnnotationBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	at: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(4_102_444_800)),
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

const WriteKeyBody = v.object({
	name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
	scope: v.optional(v.picklist(['payments', 'payments,ai_cost']), 'payments,ai_cost'),
});

// GET /api/stats/sites/:id/write-keys - list write keys for Payments API (never returns secrets)
statsRoute.get('/sites/:id/write-keys', async (c) => {
	const siteId = c.req.param('id');
	const { results } = await c.env.DB.prepare(
		'SELECT id, name, suffix, scope, created_at AS createdAt, last_used_at AS lastUsedAt FROM site_write_keys WHERE site_id = ? ORDER BY created_at DESC',
	).bind(siteId).all();
	return c.json({ keys: results });
});

// POST /api/stats/sites/:id/write-keys - mint a gl_pk_ ingestion key (shown once)
statsRoute.post('/sites/:id/write-keys', async (c) => {
	const parsed = v.safeParse(WriteKeyBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Give the key a name.' }, 400);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT site_id FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const key = WRITE_KEY_PREFIX + newTokenSecret().slice('gl_pat_'.length);
	const id = crypto.randomUUID();
	await c.env.DB.prepare(
		'INSERT INTO site_write_keys (id, site_id, name, key_hash, suffix, scope) VALUES (?, ?, ?, ?, ?, ?)',
	).bind(id, siteId, parsed.output.name, await hashToken(key), key.slice(-4), parsed.output.scope).run();
	return c.json({ id, name: parsed.output.name, scope: parsed.output.scope, key }, 201, { 'Cache-Control': 'no-store' });
});

// POST /api/stats/sites/:id/write-keys/:keyId/revoke
statsRoute.post('/sites/:id/write-keys/:keyId/revoke', async (c) => {
	await c.env.DB.prepare('DELETE FROM site_write_keys WHERE id = ? AND site_id = ?')
		.bind(c.req.param('keyId'), c.req.param('id')).run();
	return c.json({ ok: true });
});

const AlertBody = v.object({
	channel: v.picklist(ALERT_CHANNELS),
	name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
	target: v.pipe(v.string(), v.trim(), v.minLength(3), v.maxLength(1024)),
	events: v.optional(v.pipe(v.array(v.picklist(ALERT_EVENTS)), v.minLength(1)), ['sale', 'digest']),
	minAmountCents: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000_000)), 0),
	digestWeekday: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(6)), 1),
});

// GET /api/stats/sites/:id/alerts - configured alert channels (masked destinations only)
statsRoute.get('/sites/:id/alerts', async (c) => {
	const siteId = c.req.param('id');
	const { results } = await c.env.DB.prepare(
		'SELECT id, channel, name, target_masked AS targetMasked, events_csv AS eventsCsv, min_amount_cents AS minAmountCents, digest_weekday AS digestWeekday, enabled, created_at AS createdAt FROM site_alerts WHERE site_id = ? ORDER BY created_at DESC',
	).bind(siteId).all();
	return c.json({ alerts: results });
});

// POST /api/stats/sites/:id/alerts - create an encrypted Slack/Telegram/Discord/Email/Webhook alert
statsRoute.post('/sites/:id/alerts', async (c) => {
	const parsed = v.safeParse(AlertBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Enter a valid alert name, channel and destination.' }, 400);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT site_id FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const alertCount = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM site_alerts WHERE site_id = ?').bind(siteId).first<{ n: number }>();
	if ((alertCount?.n ?? 0) >= 10) return c.json({ error: 'Maximum of 10 alert channels per site reached.' }, 409);
	if (!hasSiteSecretsKey(c.env.SITE_SECRETS_KEY)) {
		return c.json({ error: 'The server needs SITE_SECRETS_KEY to store alert credentials.' }, 503);
	}
	const checked = validateAlertTarget(parsed.output.channel, parsed.output.target);
	if (!checked.ok) return c.json({ error: checked.error }, 400);
	if (parsed.output.channel === 'webhook' && c.env.ENVIRONMENT === 'production' && !(await resolvesPublicly(new URL(checked.normalized.split('|')[0]!).hostname))) {
		return c.json({ error: 'Webhook host must resolve to a public address.' }, 400);
	}

	const id = crypto.randomUUID();
	const eventsCsv = [...new Set(parsed.output.events)].join(',');
	const encrypted = await encryptSiteSecret(c.env, siteId, `alert:${id}`, checked.normalized);
	await c.env.DB.batch([
		c.env.DB.prepare(
			'INSERT INTO site_alerts (id, site_id, channel, name, target_masked, events_csv, min_amount_cents, digest_weekday, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
		).bind(id, siteId, parsed.output.channel, parsed.output.name, checked.masked, eventsCsv, parsed.output.minAmountCents, parsed.output.digestWeekday),
		c.env.DB.prepare(
			'INSERT INTO site_secrets (site_id, gateway, secret) VALUES (?, ?, ?) ON CONFLICT (site_id, gateway) DO UPDATE SET secret = excluded.secret',
		).bind(siteId, `alert:${id}`, encrypted),
	]);
	return c.json({ id, channel: parsed.output.channel, name: parsed.output.name, targetMasked: checked.masked, eventsCsv, enabled: 1 }, 201);
});

// POST /api/stats/sites/:id/alerts/:alertId/toggle {enabled}
statsRoute.post('/sites/:id/alerts/:alertId/toggle', async (c) => {
	const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
	if (typeof body?.enabled !== 'boolean') return c.json({ error: 'enabled boolean required.' }, 400);
	const res = await c.env.DB.prepare('UPDATE site_alerts SET enabled = ? WHERE id = ? AND site_id = ?')
		.bind(Number(body.enabled), c.req.param('alertId'), c.req.param('id')).run();
	return res.meta.changes ? c.json({ ok: true }) : c.json({ error: 'Alert not found.' }, 404);
});

// POST /api/stats/sites/:id/alerts/:alertId/delete
statsRoute.post('/sites/:id/alerts/:alertId/delete', async (c) => {
	const siteId = c.req.param('id');
	const alertId = c.req.param('alertId');
	await c.env.DB.batch([
		c.env.DB.prepare('DELETE FROM site_alerts WHERE id = ? AND site_id = ?').bind(alertId, siteId),
		c.env.DB.prepare('DELETE FROM site_secrets WHERE site_id = ? AND gateway = ?').bind(siteId, `alert:${alertId}`),
	]);
	return c.json({ ok: true });
});

// POST /api/stats/sites/:id/alerts/:alertId/test
statsRoute.post('/sites/:id/alerts/:alertId/test', async (c) => {
	const siteId = c.req.param('id');
	if (await limited(c.env.LOGIN_LIMITER, `alert-test:${siteId}`)) {
		return c.json({ error: 'Too many test alerts. Wait a minute and try again.' }, 429);
	}
	const result = await dispatchTestAlert(c.env, siteId, c.req.param('alertId'));
	return result.ok ? c.json({ ok: true, status: result.status }) : c.json({ error: result.error || 'Alert delivery failed.', status: result.status }, 502);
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

// --- Sprint 3: Ask Grosslytics AI, Anomalies, Live Geo Replay, GSC Keyword Profit ---

const AskBody = v.object({
	...DashParams.entries,
	question: v.pipe(v.string(), v.trim(), v.minLength(2), v.maxLength(500)),
});

// POST /api/stats/ask - Grounded natural-language profit analyst (never executes LLM-written SQL)
statsRoute.post('/ask', async (c) => {
	const parsed = v.safeParse(AskBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Provide a siteId and question (2-500 characters).' }, 400);
	const p = parsed.output;
	const custom = customRange(p);
	if (custom === false) return c.json({ error: 'Invalid custom date range.' }, 400);
	const filters: DashFilter[] = DASH_DIMENSIONS.flatMap((dim) => (p[dim] ? [{ dim, value: p[dim]! }] : []));
	try {
		const res = await askProfitAnalyst(c.env, p.siteId, {
			question: p.question,
			range: p.range,
			custom,
			model: p.model,
			mode: p.mode,
			filters,
		});
		return c.json(res, 200, { 'Cache-Control': 'private, no-store' });
	} catch (err) {
		return c.json({ error: err instanceof Error ? err.message : 'AI Analyst request failed.' }, 502);
	}
});

const AiConfigBody = v.object({
	provider: v.picklist(['', ...AI_PROVIDERS]),
	model: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120))),
	apiKey: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(512))),
	baseUrl: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(512))),
});

// GET /api/stats/sites/:id/ai-config - returns saved AI provider metadata (never apiKey)
statsRoute.get('/sites/:id/ai-config', async (c) => {
	const siteId = c.req.param('id');
	const row = await c.env.DB.prepare("SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = 'ai:config'")
		.bind(siteId)
		.first<{ secret: string }>();
	if (!row) return c.json({ configured: false, workersAiAvailable: Boolean(c.env.AI) }, 200, { 'Cache-Control': 'no-store' });
	try {
		const cfg = JSON.parse(await decryptSiteSecret(c.env, siteId, 'ai:config', row.secret)) as Partial<AiConfig>;
		return c.json({
			configured: Boolean(cfg.provider),
			provider: cfg.provider ?? '',
			model: cfg.model ?? '',
			baseUrl: cfg.baseUrl ?? '',
			hasKey: Boolean(cfg.apiKey),
			workersAiAvailable: Boolean(c.env.AI),
		}, 200, { 'Cache-Control': 'no-store' });
	} catch {
		return c.json({ configured: false, workersAiAvailable: Boolean(c.env.AI) }, 200, { 'Cache-Control': 'no-store' });
	}
});

// POST /api/stats/sites/:id/ai-config - store encrypted BYOK provider settings (empty provider clears)
statsRoute.post('/sites/:id/ai-config', async (c) => {
	const parsed = v.safeParse(AiConfigBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Pick a valid AI provider and optional model/key.' }, 400);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	if (!parsed.output.provider) {
		await c.env.DB.prepare("DELETE FROM site_secrets WHERE site_id = ? AND gateway = 'ai:config'").bind(siteId).run();
		return c.json({ ok: true, configured: false });
	}
	if (!hasSiteSecretsKey(c.env.SITE_SECRETS_KEY)) {
		return c.json({ error: 'The server needs SITE_SECRETS_KEY to store AI credentials.' }, 503);
	}
	const baseUrl = validateAiBaseUrl(parsed.output.baseUrl);
	if (baseUrl === null) return c.json({ error: 'Custom base URL must be a public HTTPS URL without port, query, or fragment.' }, 400);
	if (baseUrl && c.env.ENVIRONMENT === 'production' && !(await resolvesPublicly(new URL(baseUrl).hostname))) {
		return c.json({ error: 'Custom base URL must resolve to a public address.' }, 400);
	}

	// Preserve existing encrypted API key only when provider AND baseUrl are unchanged (prevents write-only key exfiltration via baseUrl swap).
	let apiKey = parsed.output.apiKey || '';
	if (!apiKey && parsed.output.provider !== 'workers-ai') {
		const prevRow = await c.env.DB.prepare("SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = 'ai:config'")
			.bind(siteId)
			.first<{ secret: string }>();
		if (prevRow) {
			const prev = JSON.parse(await decryptSiteSecret(c.env, siteId, 'ai:config', prevRow.secret).catch(() => '{}')) as Partial<AiConfig>;
			if (prev.provider === parsed.output.provider && (prev.baseUrl ?? '') === baseUrl && prev.apiKey) apiKey = prev.apiKey;
		}
		if (!apiKey) return c.json({ error: `Paste an API key for ${parsed.output.provider}.` }, 400);
	}

	const payload: AiConfig = {
		provider: parsed.output.provider,
		model: parsed.output.model || '',
		...(apiKey ? { apiKey } : {}),
		...(baseUrl ? { baseUrl } : {}),
	};
	const encrypted = await encryptSiteSecret(c.env, siteId, 'ai:config', JSON.stringify(payload));
	await c.env.DB.prepare(
		"INSERT INTO site_secrets (site_id, gateway, secret) VALUES (?, 'ai:config', ?) ON CONFLICT (site_id, gateway) DO UPDATE SET secret = excluded.secret",
	).bind(siteId, encrypted).run();
	return c.json({ ok: true, configured: true, provider: payload.provider, model: payload.model, baseUrl: payload.baseUrl ?? '' });
});

// GET /api/stats/anomalies - list recent autonomous Profit Guard incidents
statsRoute.get('/anomalies', async (c) => {
	const siteId = c.req.query('siteId');
	if (!siteId) return c.json({ error: 'siteId required' }, 400);
	const { results } = await c.env.DB.prepare(
		`SELECT id, metric, direction, severity, window_start AS windowStart, window_end AS windowEnd,
		 baseline_value AS baselineValue, observed_value AS observedValue, z_score AS zScore,
		 est_impact_cents AS estImpactCents, diagnosis, status, created_at AS createdAt
		 FROM anomaly_incidents WHERE site_id = ?
		 ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 30`,
	).bind(siteId).all();
	return c.json({ incidents: results }, 200, { 'Cache-Control': 'private, no-store' });
});

const AckAnomalyBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	status: v.optional(v.picklist(['acknowledged', 'resolved']), 'acknowledged'),
});

// POST /api/stats/anomalies/:id/ack - acknowledge or resolve an anomaly incident
statsRoute.post('/anomalies/:id/ack', async (c) => {
	const parsed = v.safeParse(AckAnomalyBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'siteId required.' }, 400);
	const res = await c.env.DB.prepare('UPDATE anomaly_incidents SET status = ? WHERE id = ? AND site_id = ?')
		.bind(parsed.output.status, c.req.param('id'), parsed.output.siteId)
		.run();
	return res.meta.changes ? c.json({ ok: true, status: parsed.output.status }) : c.json({ error: 'Incident not found.' }, 404);
});

// GET /api/stats/live-replay - 8-hour quantized geo replay from SiteLiveHub Durable Object
statsRoute.get('/live-replay', async (c) => {
	const siteId = c.req.query('siteId');
	if (!siteId) return c.json({ error: 'siteId required' }, 400);
	if (!c.env.SITE_LIVE_HUB) return c.json({ buckets: [] });
	const stub = c.env.SITE_LIVE_HUB.get(c.env.SITE_LIVE_HUB.idFromName(siteId));
	const res = await stub.fetch('http://do/internal/replay');
	return c.json(await res.json().catch(() => ({ buckets: [] })), 200, { 'Cache-Control': 'private, no-store' });
});

const GscImportBody = v.object({
	rows: v.pipe(
		v.array(v.object({
			day: v.pipe(v.string(), v.isoDate()),
			query: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
			page: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
			clicks: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000)),
			impressions: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000)),
			position: v.pipe(v.number(), v.minValue(0), v.maxValue(1000)),
		})),
		v.minLength(1),
		v.maxLength(2000),
	),
});

// POST /api/stats/sites/:id/gsc/import - bulk upsert Google Search Console daily query rows
statsRoute.post('/sites/:id/gsc/import', async (c) => {
	const parsed = v.safeParse(GscImportBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Provide 1 to 2,000 GSC rows with day (YYYY-MM-DD), query, page, clicks, impressions and position.' }, 400);
	const siteId = c.req.param('id');
	if (await limited(c.env.LOGIN_LIMITER, `bulk:gsc:${siteId}`)) return c.json({ error: 'Too many bulk imports. Try again shortly.' }, 429);
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const normalizeGscPage = (raw: string) => {
		try {
			if (/^https?:\/\//i.test(raw)) return analyticsPath(new URL(raw).pathname).slice(0, 300);
		} catch {}
		return analyticsPath(raw.startsWith('/') ? raw : `/${raw}`).slice(0, 300);
	};
	const stmt = c.env.DB.prepare(
		'INSERT INTO gsc_daily_queries (site_id, day, query, page, clicks, impressions, position_sum) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (site_id, day, query, page) DO UPDATE SET clicks = excluded.clicks, impressions = excluded.impressions, position_sum = excluded.position_sum',
	);
	const rows = parsed.output.rows;
	for (let i = 0; i < rows.length; i += 200) {
		await c.env.DB.batch(
			rows.slice(i, i + 200).map((r) => stmt.bind(siteId, r.day, r.query, normalizeGscPage(r.page), r.clicks, r.impressions, r.position * Math.max(1, r.impressions))),
		);
	}
	return c.json({ ok: true, saved: rows.length });
});

/** Allocates Organic Search entry-page net revenue proportionally across GSC search queries by click share. */
export async function querySearchKeywords(
	db: D1Database,
	siteId: string,
	range: DashRange,
	custom?: DashCustomRange,
) {
	const [{ start, end }, organic] = await Promise.all([
		siteRange(db, siteId, range, undefined, custom),
		// shortcut: attributes Organic Search entry-page net revenue proportionally by GSC click share; narrow to google.* once prefix filters land.
		queryDashboard(db, siteId, { range, custom, model: 'first', mode: 'net', filters: [{ dim: 'category', value: 'Organic Search' }] }),
	]);
	const { results } = await db.prepare(
		`SELECT query, page, SUM(clicks) AS clicks, SUM(impressions) AS impressions, SUM(position_sum) AS posSum
		 FROM gsc_daily_queries
		 WHERE site_id = ?1 AND day >= date(?2, 'unixepoch') AND day <= date(?3 - 1, 'unixepoch')
		 GROUP BY query, page ORDER BY clicks DESC LIMIT 500`,
	).bind(siteId, start, end).all<{ query: string; page: string; clicks: number; impressions: number; posSum: number }>();

	const pageClicks = new Map<string, number>();
	for (const r of results) pageClicks.set(r.page, (pageClicks.get(r.page) ?? 0) + r.clicks);
	const pageEntry = new Map(organic.entry.map((e) => [e.label, e]));

	const byQuery = new Map<string, { query: string; topPage: string; topClicks: number; clicks: number; impressions: number; posSum: number; estSales: number; estRevenue: number }>();
	for (const r of results) {
		const entry = pageEntry.get(r.page);
		const denom = pageClicks.get(r.page) ?? 0;
		const share = denom > 0 ? r.clicks / denom : 0;
		const row = byQuery.get(r.query) ?? { query: r.query, topPage: r.page, topClicks: -1, clicks: 0, impressions: 0, posSum: 0, estSales: 0, estRevenue: 0 };
		row.clicks += r.clicks;
		row.impressions += r.impressions;
		row.posSum += r.posSum;
		if (r.clicks > row.topClicks) {
			row.topClicks = r.clicks;
			row.topPage = r.page;
		}
		if (entry && share > 0) {
			row.estSales += entry.sales * share;
			row.estRevenue += entry.revenue * share;
		}
		byQuery.set(r.query, row);
	}

	const keywords = [...byQuery.values()]
		.map((r) => ({
			query: r.query,
			page: r.topPage,
			clicks: r.clicks,
			impressions: r.impressions,
			ctr: r.impressions > 0 ? Math.round((r.clicks / r.impressions) * 1000) / 10 : 0,
			position: Math.round((r.posSum / (r.impressions || 1)) * 10) / 10,
			estSales: Math.round(r.estSales * 10) / 10,
			estRevenue: Math.round(r.estRevenue),
		}))
		.sort((a, b) => b.estRevenue - a.estRevenue || b.clicks - a.clicks)
		.slice(0, 100);
	return { currency: organic.currency, estimated: true as const, keywords };
}

// GET /api/stats/search-keywords - GSC keywords paired with estimated Organic Search entry-page net revenue
statsRoute.get('/search-keywords', async (c) => {
	const q = v.safeParse(RangeQuery, c.req.query());
	const custom = q.success ? customRange(q.output) : false;
	if (!q.success || custom === false) return c.json({ error: 'siteId required; custom range needs from and to (YYYY-MM-DD)' }, 400);
	return c.json(await querySearchKeywords(c.env.DB, q.output.siteId, q.output.range, custom), 200, { 'Cache-Control': 'private, no-store' });
});

// --- Sprint 4: External auto-sync & Conversion APIs (GSC, Google Ads, Meta Ads, Meta CAPI, Google CAPI) ---

const IntegrationBody = v.object({
	disconnect: v.optional(v.boolean()),
	enabled: v.optional(v.boolean()),
	accountLabel: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120))),
	config: v.optional(v.object({
		propertyUrl: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(256))),
		customerId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(32))),
		adAccountId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(40))),
		pixelId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(40))),
		conversionAction: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
		sourceLabel: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120))),
		accountCurrency: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z]{3}$/))),
	})),
	secrets: v.optional(v.object({
		clientId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(256))),
		clientSecret: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(256))),
		refreshToken: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1024))),
		accessToken: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1024))),
		developerToken: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(256))),
	})),
});

function parseProvider(raw: string): IntegrationProvider | null {
	return (INTEGRATION_PROVIDERS as readonly string[]).includes(raw) ? (raw as IntegrationProvider) : null;
}

// GET /api/stats/sites/:id/integrations - status & non-secret config for all 5 integrations
statsRoute.get('/sites/:id/integrations', async (c) => {
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	return c.json({ integrations: await listSiteIntegrations(c.env, c.env.DB, siteId) }, 200, { 'Cache-Control': 'private, no-store' });
});

// POST /api/stats/sites/:id/integrations/:provider - configure, toggle, or disconnect an integration
statsRoute.post('/sites/:id/integrations/:provider', async (c) => {
	const provider = parseProvider(c.req.param('provider'));
	if (!provider) return c.json({ error: 'Unknown integration provider.' }, 404);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	const parsed = v.safeParse(IntegrationBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Invalid integration settings.' }, 400);
	const hasSecrets = parsed.output.secrets && Object.values(parsed.output.secrets).some((x) => typeof x === 'string' && x.trim().length > 0);
	if (hasSecrets && !hasSiteSecretsKey(c.env.SITE_SECRETS_KEY)) {
		return c.json({ error: 'The server needs SITE_SECRETS_KEY to store integration credentials.' }, 503);
	}
	await upsertIntegrationConfig(c.env, c.env.DB, siteId, provider, parsed.output);
	return c.json({ ok: true, integrations: await listSiteIntegrations(c.env, c.env.DB, siteId) });
});

// POST /api/stats/sites/:id/integrations/:provider/oauth-start - returns consent redirect URL with HMAC-signed state + bound SameSite=Lax nonce cookie
statsRoute.post('/sites/:id/integrations/:provider/oauth-start', async (c) => {
	const provider = parseProvider(c.req.param('provider'));
	if (!provider) return c.json({ error: 'Unknown integration provider.' }, 404);
	const siteId = c.req.param('id');
	const site = await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id = ?').bind(siteId).first();
	if (!site) return c.json({ error: 'Unknown site.' }, 404);
	try {
		const { url, nonce } = await buildOAuthStartUrl(c.env, c.env.DB, new URL(c.req.url).origin, siteId, provider);
		setCookie(c, OAUTH_NONCE_COOKIE, nonce, {
			path: '/api/integrations/oauth/callback',
			httpOnly: true,
			sameSite: 'Lax',
			secure: new URL(c.req.url).protocol === 'https:',
			maxAge: 600,
		});
		return c.json({ url });
	} catch (err) {
		return c.json({ error: err instanceof Error ? err.message : 'OAuth setup unavailable.' }, 400);
	}
});

// POST /api/stats/sites/:id/integrations/:provider/sync - pull latest 1-90 days from GSC, Google Ads, or Meta Ads
statsRoute.post('/sites/:id/integrations/:provider/sync', async (c) => {
	const provider = parseProvider(c.req.param('provider'));
	if (!provider) return c.json({ error: 'Unknown integration provider.' }, 404);
	const siteId = c.req.param('id');
	const body = (await c.req.json().catch(() => ({}))) as { days?: unknown };
	const days = typeof body.days === 'number' && Number.isFinite(body.days) ? Math.max(1, Math.min(90, Math.round(body.days))) : 7;
	try {
		return c.json({ ok: true, provider, ...(await syncIntegration(c.env, c.env.DB, siteId, provider, days)) });
	} catch (err) {
		return c.json({ error: err instanceof Error ? err.message : 'Sync failed.' }, 502);
	}
});
