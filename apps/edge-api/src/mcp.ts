import { Hono } from 'hono';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { D1StorageAdapter, queryDashboard, siteRange } from '@grosslytics/db-d1';
import {
	DASH_DIMENSIONS,
	MAX_FUNNEL_STEPS,
	type DashFilter,
	type DashMode,
	type DashModel,
	type DashRange,
	type FunnelStepKind,
} from '@grosslytics/shared/dashboard';
import type { Bindings } from './env.js';
import { querySearchKeywords } from './routes/stats.js';
import { INTEGRATION_PROVIDERS, listSiteIntegrations, syncIntegration, type IntegrationProvider } from './integrations.js';

export const mcpRoute = new Hono<{ Bindings: Bindings }>();

const RANGES: readonly DashRange[] = ['24h', '7d', '30d', '90d', '12m', 'custom'];
const MODELS: readonly DashModel[] = ['first', 'last', 'linear', 'last_non_direct', 'time_decay'];
const MODES: readonly DashMode[] = ['gross', 'net', 'profit'];
const FUNNEL_KINDS: readonly FunnelStepKind[] = ['visit', 'page', 'goal', 'scroll', 'payment'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const siteProp = {
	siteId: {
		type: 'string',
		description: 'Optional site ID (required only when your OAuth account has multiple sites; call list_sites to inspect)',
	},
};

const rangeProps = {
	...siteProp,
	range: { type: 'string', enum: [...RANGES], default: '30d' },
	from: { type: 'string', description: 'Start date YYYY-MM-DD (required when range is custom)' },
	to: { type: 'string', description: 'End date YYYY-MM-DD (required when range is custom)' },
};

const filtersProp = {
	filters: {
		type: 'object',
		description: 'Optional dimension filters (prefix any value with "!" to exclude). Supported keys: source, page, country, device, campaign, medium, category, browser, os, city, gateway, plan.',
		properties: Object.fromEntries(DASH_DIMENSIONS.map((d) => [d, { type: 'string' }])),
	},
};

const WRITE_TOOLS = new Set(['create_annotation', 'delete_annotation', 'upsert_ad_spend', 'save_funnel', 'toggle_alert', 'trigger_integration_sync']);

const jsonText = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });

function parseFilters(raw: unknown): DashFilter[] | null {
	if (raw == null) return [];
	if (typeof raw !== 'object' || Array.isArray(raw)) return null;
	const out: DashFilter[] = [];
	for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
		if (val == null || val === '') continue;
		if (!(DASH_DIMENSIONS as readonly string[]).includes(k) || typeof val !== 'string' || val.length > 512) return null;
		out.push({ dim: k as DashFilter['dim'], value: val });
	}
	return out;
}

export function createMcpServer(
	env: Bindings,
	pinnedSiteId: string | null,
	allowedSites?: Array<{ siteId: string; domain: string }>,
	writable = false,
) {
	const server = new Server(
		{ name: 'grosslytics-mcp', version: '0.4.0' },
		{ capabilities: { tools: {} } },
	);

	const adapter = new D1StorageAdapter(env.DB);

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		return {
			tools: [
				{
					name: 'list_sites',
					description: 'List the sites accessible to this MCP connection (returns siteId, domain, and whether write tools are enabled)',
					inputSchema: { type: 'object', properties: {} },
				},
				{
					name: 'get_overview',
					description: 'Get summary totals (visitors, gross, fees, ad spend, net/profit revenue, sales, bounce rate, previous-period comparison) plus top pages, entry/exit pages and countries',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
							mode: { type: 'string', enum: [...MODES], default: 'profit' },
							...filtersProp,
						},
					},
				},
				{
					name: 'query_channel_roas',
					description: 'Query revenue after fees and ad spend, ad spend, RPV, and conversions for all acquisition channels',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
						},
					},
				},
				{
					name: 'inspect_unmasked_direct',
					description: 'Inspect in-app WebView traffic (Instagram, TikTok, LinkedIn, etc.) unmasked from fake Direct',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'get_ai_search_citations',
					description: 'Get visits and revenue originating from AI search engines (ChatGPT, Perplexity, Claude, Gemini, Copilot, Grok, DeepSeek, Mistral, Meta AI, etc.)',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'get_ai_crawls',
					description: 'Get AI crawler requests (GPTBot, ClaudeBot, PerplexityBot, GrokBot, DeepSeekBot, etc.) broken down by bot and top crawled pages',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'get_conversion_funnel',
					description: 'Get sequential conversion funnel counts, per-step attributed revenue, saved funnels list, goal completions with buyer counts, and time-to-convert distribution',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
							mode: { type: 'string', enum: [...MODES], default: 'net' },
							funnelId: { type: 'string', description: 'Optional saved funnel ID (omit for default funnel)' },
							...filtersProp,
						},
					},
				},
				{
					name: 'get_recent_sales',
					description: 'Get recent attributed sales with masked emails, gateway, gross/fee/refund breakdown, first and last touch sources, and visitorId for journey inspection',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
							...filtersProp,
						},
					},
				},
				{
					name: 'get_buyer_journeys',
					description: 'Inspect the full touchpoint timeline and reading behavior of a specific converting visitor',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							visitorId: { type: 'string', description: 'Visitor ID from payment record' },
						},
						required: ['visitorId'],
					},
				},
				{
					name: 'compare_buyer_reading_time',
					description: 'Compare buyers with everyone else in the period: time on site, pages per visit, scroll depth and the share who read the key page',
					inputSchema: { type: 'object', properties: { ...rangeProps, ...filtersProp } },
				},
				{
					name: 'get_click_map',
					description: 'Get top clicked elements, buyer clicks, dead clicks, and rage clicks recorded by c.js (optionally filtered to one page path)',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							page: { type: 'string', description: 'Optional exact page path filter (e.g. /pricing)' },
						},
					},
				},
				{
					name: 'get_campaigns_and_utms',
					description: 'Get UTM campaign revenue rankings plus captured ad click ID networks (gclid, fbclid, ttclid, etc.), utm_content and utm_term counts',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
							mode: { type: 'string', enum: [...MODES], default: 'profit' },
							...filtersProp,
						},
					},
				},
				{
					name: 'get_ltv_by_channel',
					description: 'Get all-time net customer lifetime value (LTV) and unique buyer count grouped by first-touch channel',
					inputSchema: { type: 'object', properties: { ...rangeProps, ...filtersProp } },
				},
				{
					name: 'get_geo_and_devices',
					description: 'Get visitors and attributed revenue broken down by countries, cities, devices, browsers, and operating systems',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							mode: { type: 'string', enum: [...MODES], default: 'net' },
							...filtersProp,
						},
					},
				},
				{
					name: 'list_funnels_and_alerts',
					description: 'List saved named conversion funnels, chart annotations in the period, and configured alert channels (masked destinations only)',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'get_anomalies',
					description: 'Get recent autonomous Profit Guard anomaly incidents (revenue drops, conversion drops, traffic swings, rage-click spikes) with root-cause channel shifts',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							status: { type: 'string', enum: ['open', 'acknowledged', 'resolved', 'all'], default: 'all' },
						},
					},
				},
				{
					name: 'get_ai_cogs_margins',
					description: 'Get LLM token COGS breakdown by model and feature alongside true net profit margins per acquisition channel (Gross - Fees - Ads - AI COGS)',
					inputSchema: { type: 'object', properties: { ...rangeProps, ...filtersProp } },
				},
				{
					name: 'get_search_keywords',
					description: 'Get Google Search Console keywords paired with clicks, impressions, rank, and proportionally estimated Organic Search entry-page net revenue',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'create_annotation',
					description: '[Requires mcp:write] Pin a dated chart note (e.g. "Deployed v2 pricing" or "Product Hunt launch") on the dashboard timeline',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							label: { type: 'string', description: 'Short label (1-120 chars)' },
							date: { type: 'string', description: 'Optional YYYY-MM-DD date (defaults to now)' },
							at: { type: 'number', description: 'Optional Unix timestamp in seconds (overrides date)' },
						},
						required: ['label'],
					},
				},
				{
					name: 'delete_annotation',
					description: '[Requires mcp:write] Delete a chart annotation by its numeric annotationId',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							annotationId: { type: 'number', description: 'Numeric annotation ID from list_funnels_and_alerts' },
						},
						required: ['annotationId'],
					},
				},
				{
					name: 'upsert_ad_spend',
					description: '[Requires mcp:write] Record or update daily ad spend rows per source (sets exact daily spend; idempotent on re-run)',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							rows: {
								type: 'array',
								description: '1 to 100 daily spend rows',
								items: {
									type: 'object',
									properties: {
										date: { type: 'string', description: 'YYYY-MM-DD' },
										source: { type: 'string', description: 'Source name matching Sources panel (e.g. x.com, google.com)' },
										amountCents: { type: 'number', description: 'Non-negative integer spend in site currency minor units' },
									},
									required: ['date', 'source', 'amountCents'],
								},
							},
						},
						required: ['rows'],
					},
				},
				{
					name: 'save_funnel',
					description: '[Requires mcp:write] Create or update a named conversion funnel with 2-8 sequential steps (visit, page, goal, scroll, payment)',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							id: { type: 'string', description: 'Optional existing funnel ID to update' },
							name: { type: 'string', description: 'Funnel name (1-80 chars)' },
							isDefault: { type: 'boolean', description: 'Whether to make this the default dashboard funnel' },
							steps: {
								type: 'array',
								items: {
									type: 'object',
									properties: {
										label: { type: 'string' },
										kind: { type: 'string', enum: [...FUNNEL_KINDS] },
										match: { type: 'string', description: 'Path prefix for page, goal name for goal, or minimum scroll % (1-100) for scroll' },
									},
									required: ['label', 'kind'],
								},
							},
						},
						required: ['name', 'steps'],
					},
				},
				{
					name: 'toggle_alert',
					description: '[Requires mcp:write] Enable or disable an existing configured alert channel by alertId',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							alertId: { type: 'string', description: 'Alert ID from list_funnels_and_alerts' },
							enabled: { type: 'boolean', description: 'True to enable, false to pause' },
						},
						required: ['alertId', 'enabled'],
					},
				},
				{
					name: 'get_integrations_status',
					description: 'List configured external integrations (Google Search Console, Google Ads, Meta Ads, Meta CAPI, Google Ads Offline Conversions) with sync status and timestamps',
					inputSchema: { type: 'object', properties: siteProp },
				},
				{
					name: 'trigger_integration_sync',
					description: '[Requires mcp:write] Trigger an immediate sync for gsc, google_ads, or meta_ads (pulls last 1-90 days)',
					inputSchema: {
						type: 'object',
						properties: {
							...siteProp,
							provider: { type: 'string', enum: ['gsc', 'google_ads', 'meta_ads'] },
							days: { type: 'number', description: 'Days to sync (1-90, default 7)' },
						},
						required: ['provider'],
					},
				},
			],
		};
	});

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const { name, arguments: args = {} } = request.params;
		// A tool-level error the assistant can read and correct, rather than a protocol failure
		const invalid = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

		if (name === 'list_sites') {
			if (allowedSites) return jsonText({ writable, sites: allowedSites });
			if (pinnedSiteId) {
				const site = await adapter.getSite(pinnedSiteId);
				return jsonText({
					writable,
					sites: site ? [{ siteId: site.siteId, domain: site.domain, currency: site.currency, timezone: site.timezone }] : [],
				});
			}
			return jsonText({ writable, sites: [] });
		}

		if (WRITE_TOOLS.has(name) && !writable) {
			return invalid('Write access required (mcp:write scope or owner token). Read-only tokens cannot mutate site data.');
		}

		// Resolve which site this tool call targets
		let siteId = pinnedSiteId;
		const requested = typeof args.siteId === 'string' && args.siteId.trim() ? args.siteId.trim() : null;
		if (pinnedSiteId) {
			if (requested && requested !== pinnedSiteId) return invalid(`This connection is scoped to site ${pinnedSiteId}.`);
		} else if (allowedSites) {
			if (requested) {
				if (!allowedSites.some((s) => s.siteId === requested)) {
					return invalid('Unknown or unauthorized siteId. Call list_sites to see available sites.');
				}
				siteId = requested;
			} else if (allowedSites.length === 1) {
				siteId = allowedSites[0]?.siteId ?? null;
			} else if (allowedSites.length === 0) {
				return invalid('No active sites found in this organization. Add a site in Grosslytics first.');
			} else {
				return invalid(`Multiple sites available; pass siteId: ${allowedSites.map((s) => `${s.siteId} (${s.domain})`).join(', ')}`);
			}
		}
		if (!siteId) return invalid('siteId is required.');

		// Non-range write tools & journey inspection
		if (name === 'get_buyer_journeys') {
			if (typeof args.visitorId !== 'string' || !args.visitorId.trim()) return invalid('visitorId must be a non-empty string');
			return jsonText(await adapter.getBuyerJourney(siteId, args.visitorId));
		}

		if (name === 'get_anomalies') {
			const st = typeof args.status === 'string' ? args.status : 'all';
			if (!['open', 'acknowledged', 'resolved', 'all'].includes(st)) return invalid('status must be open, acknowledged, resolved or all');
			const where = st === 'all' ? 'site_id = ?' : 'site_id = ? AND status = ?';
			const stmt = env.DB.prepare(
				`SELECT id, metric, direction, severity, window_start AS windowStart, window_end AS windowEnd,
				 baseline_value AS baselineValue, observed_value AS observedValue, z_score AS zScore,
				 est_impact_cents AS estImpactCents, diagnosis, status, created_at AS createdAt
				 FROM anomaly_incidents WHERE ${where} ORDER BY created_at DESC LIMIT 30`,
			);
			const { results } = await (st === 'all' ? stmt.bind(siteId) : stmt.bind(siteId, st)).all();
			return jsonText({ incidents: results });
		}

		if (name === 'create_annotation') {
			const label = typeof args.label === 'string' ? args.label.trim() : '';
			if (!label || label.length > 120) return invalid('label must be 1 to 120 characters');
			let at = Math.floor(Date.now() / 1000);
			if (typeof args.at === 'number' && Number.isInteger(args.at) && args.at >= 0) {
				at = args.at;
			} else if (typeof args.date === 'string') {
				if (!DATE_RE.test(args.date)) return invalid('date must be YYYY-MM-DD');
				at = Math.floor(Date.parse(`${args.date}T12:00:00Z`) / 1000);
			}
			const inserted = await env.DB.prepare('INSERT INTO annotations (site_id, at, label) VALUES (?, ?, ?) RETURNING id')
				.bind(siteId, at, label).first<{ id: number }>();
			return jsonText({ ok: true, id: inserted?.id, siteId, at, label });
		}

		if (name === 'delete_annotation') {
			if (typeof args.annotationId !== 'number' || !Number.isInteger(args.annotationId)) return invalid('annotationId must be an integer');
			const res = await env.DB.prepare('DELETE FROM annotations WHERE id = ? AND site_id = ?').bind(args.annotationId, siteId).run();
			return res.meta.changes ? jsonText({ ok: true, deletedId: args.annotationId }) : invalid('Annotation not found for this site.');
		}

		if (name === 'upsert_ad_spend') {
			if (!Array.isArray(args.rows) || args.rows.length < 1 || args.rows.length > 100) {
				return invalid('rows must be an array of 1 to 100 { date, source, amountCents } entries');
			}
			const clean: Array<{ date: string; source: string; amountCents: number }> = [];
			for (const r of args.rows) {
				if (!r || typeof r !== 'object') return invalid('Each row must be an object');
				const row = r as Record<string, unknown>;
				if (typeof row.date !== 'string' || !DATE_RE.test(row.date)) return invalid('Each row date must be YYYY-MM-DD');
				if (typeof row.source !== 'string' || !row.source.trim() || row.source.length > 512) return invalid('Each row source must be 1-512 chars');
				if (typeof row.amountCents !== 'number' || !Number.isInteger(row.amountCents) || row.amountCents < 0) return invalid('amountCents must be a non-negative integer');
				clean.push({ date: row.date, source: row.source.trim(), amountCents: row.amountCents });
			}
			const stmt = env.DB.prepare(
				'INSERT INTO ad_spend (site_id, source, spend_date, amount_cents) VALUES (?, ?, ?, ?) ON CONFLICT (site_id, source, spend_date) DO UPDATE SET amount_cents = excluded.amount_cents',
			);
			await env.DB.batch(clean.map((r) => stmt.bind(siteId, r.source, r.date, r.amountCents)));
			return jsonText({ ok: true, saved: clean.length });
		}

		if (name === 'save_funnel') {
			const funnelName = typeof args.name === 'string' ? args.name.trim() : '';
			if (!funnelName || funnelName.length > 80) return invalid('name must be 1 to 80 characters');
			if (!Array.isArray(args.steps) || args.steps.length < 2 || args.steps.length > MAX_FUNNEL_STEPS) {
				return invalid(`steps must contain between 2 and ${MAX_FUNNEL_STEPS} steps`);
			}
			const steps = [];
			for (const raw of args.steps) {
				if (!raw || typeof raw !== 'object') return invalid('Each funnel step must be an object');
				const s = raw as Record<string, unknown>;
				const label = typeof s.label === 'string' ? s.label.trim() : '';
				const kind = s.kind as FunnelStepKind;
				if (!label || label.length > 60 || !FUNNEL_KINDS.includes(kind)) return invalid('Invalid step label or kind');
				const matchRaw = typeof s.match === 'string' ? s.match.trim().slice(0, 200) : undefined;
				steps.push({
					label,
					kind,
					...(kind === 'page'
						? { match: matchRaw ? (matchRaw.startsWith('/') ? matchRaw : `/${matchRaw}`) : '/' }
						: kind === 'scroll'
							? { match: String(Math.max(1, Math.min(100, Math.round(Number(matchRaw) || 50)))) }
							: kind === 'goal' && matchRaw
								? { match: matchRaw }
								: {}),
				});
			}
			const requestedId = typeof args.id === 'string' && args.id.trim() ? args.id.trim().slice(0, 64) : null;
			const isDefault = Boolean(args.isDefault);
			if (requestedId) {
				const existing = await env.DB.prepare('SELECT 1 FROM site_funnels_v2 WHERE id = ? AND site_id = ?')
					.bind(requestedId, siteId).first();
				if (!existing) return invalid('Funnel not found for this site.');
				await env.DB.batch([
					...(isDefault ? [env.DB.prepare('UPDATE site_funnels_v2 SET is_default = 0 WHERE site_id = ?').bind(siteId)] : []),
					env.DB.prepare('UPDATE site_funnels_v2 SET name = ?, steps_json = ?, is_default = ? WHERE id = ? AND site_id = ?')
						.bind(funnelName, JSON.stringify(steps), Number(isDefault), requestedId, siteId),
				]);
				return jsonText({ ok: true, id: requestedId, name: funnelName, isDefault, steps });
			}
			const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM site_funnels_v2 WHERE site_id = ?').bind(siteId).first<{ n: number }>();
			if ((count?.n ?? 0) >= 12) return invalid('Maximum of 12 funnels per site reached.');
			const id = crypto.randomUUID();
			await env.DB.batch([
				...(isDefault ? [env.DB.prepare('UPDATE site_funnels_v2 SET is_default = 0 WHERE site_id = ?').bind(siteId)] : []),
				env.DB.prepare('INSERT INTO site_funnels_v2 (id, site_id, name, steps_json, is_default) VALUES (?, ?, ?, ?, ?)')
					.bind(id, siteId, funnelName, JSON.stringify(steps), Number(isDefault)),
			]);
			return jsonText({ ok: true, id, name: funnelName, isDefault, steps });
		}

		if (name === 'toggle_alert') {
			const alertId = typeof args.alertId === 'string' ? args.alertId.trim() : '';
			if (!alertId || typeof args.enabled !== 'boolean') return invalid('alertId (string) and enabled (boolean) are required');
			const res = await env.DB.prepare('UPDATE site_alerts SET enabled = ? WHERE id = ? AND site_id = ?')
				.bind(Number(args.enabled), alertId, siteId).run();
			return res.meta.changes ? jsonText({ ok: true, alertId, enabled: args.enabled }) : invalid('Alert not found for this site.');
		}

		if (name === 'get_integrations_status') {
			return jsonText({ integrations: await listSiteIntegrations(env, env.DB, siteId) });
		}

		if (name === 'trigger_integration_sync') {
			const provider = typeof args.provider === 'string' ? args.provider : '';
			if (!['gsc', 'google_ads', 'meta_ads'].includes(provider) || !(INTEGRATION_PROVIDERS as readonly string[]).includes(provider)) {
				return invalid('provider must be gsc, google_ads, or meta_ads');
			}
			const days = typeof args.days === 'number' && Number.isFinite(args.days) ? Math.max(1, Math.min(90, Math.round(args.days))) : 7;
			try {
				const res = await syncIntegration(env, env.DB, siteId, provider as IntegrationProvider, days);
				return jsonText({ ok: true, provider, days, ...res });
			} catch (err) {
				return invalid(err instanceof Error ? err.message : 'Integration sync failed.');
			}
		}

		// Range-based read tools
		const range = (args.range ?? '30d') as DashRange;
		if (!RANGES.includes(range)) return invalid(`range must be one of ${RANGES.join(', ')}`);
		let custom: { from: string; to: string } | undefined;
		if (range === 'custom') {
			if (typeof args.from !== 'string' || typeof args.to !== 'string' || !DATE_RE.test(args.from) || !DATE_RE.test(args.to) || args.from > args.to) {
				return invalid('custom range requires from and to in YYYY-MM-DD with from <= to');
			}
			custom = { from: args.from, to: args.to };
		}
		const model = (args.model ?? 'first') as DashModel;
		if (!MODELS.includes(model)) return invalid('model must be first, last, linear, last_non_direct or time_decay');
		const mode = (args.mode ?? 'profit') as DashMode;
		if (!MODES.includes(mode)) return invalid('mode must be gross, net or profit');
		const filters = parseFilters(args.filters);
		if (filters === null) return invalid(`filters keys must be among: ${DASH_DIMENSIONS.join(', ')}`);

		const { start, end } = await siteRange(env.DB, siteId, range, undefined, custom);

		if (name === 'get_overview') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model, mode, filters });
			return jsonText({
				currency: d.currency,
				timezone: d.timezone,
				adSpendAvailable: d.adSpendAvailable,
				feeCoverage: d.feeCoverage,
				totals: d.totals,
				prev: d.prev,
				topPages: d.pages.slice(0, 10),
				entryPages: d.entry.slice(0, 10),
				exitPages: d.exit.slice(0, 10),
				countries: d.countries.slice(0, 10),
			});
		}

		if (name === 'query_channel_roas') {
			return jsonText(await adapter.queryChannelStats(siteId, start, end, model));
		}

		if (name === 'inspect_unmasked_direct') {
			const stats = await adapter.queryChannelStats(siteId, start, end, 'first');
			return jsonText(stats.filter((s) => s.source.includes('(in-app)') || /^direct/i.test(s.source)));
		}

		if (name === 'get_ai_search_citations') {
			const stats = await adapter.queryChannelStats(siteId, start, end, 'first');
			return jsonText(stats.filter((s) => s.category === 'AI Search' || s.source.includes('(AI)')));
		}

		if (name === 'get_ai_crawls') {
			const where = "FROM ai_crawls WHERE site_id = ?1 AND day >= date(?2, 'unixepoch') AND day <= date(?3 - 1, 'unixepoch')";
			const [bots, pages] = await env.DB.batch<{ k: string; hits: number }>([
				env.DB.prepare(`SELECT bot AS k, SUM(hits) AS hits ${where} GROUP BY bot ORDER BY hits DESC LIMIT 20`).bind(siteId, start, end),
				env.DB.prepare(`SELECT path AS k, SUM(hits) AS hits ${where} GROUP BY path ORDER BY hits DESC LIMIT 20`).bind(siteId, start, end),
			]);
			return jsonText({ bots: bots?.results ?? [], pages: pages?.results ?? [] });
		}

		if (name === 'get_conversion_funnel') {
			const funnelId = typeof args.funnelId === 'string' && args.funnelId.trim() ? args.funnelId.trim() : undefined;
			const d = await queryDashboard(env.DB, siteId, { range, custom, model, mode, filters, funnelId });
			return jsonText({
				currency: d.currency,
				activeFunnelId: d.activeFunnelId ?? null,
				funnels: d.funnels ?? [],
				funnel: d.funnel,
				goals: d.goals,
				timeToConvert: d.timeToConvert,
			});
		}

		if (name === 'get_recent_sales') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model, mode: 'net', filters });
			return jsonText({ currency: d.currency, sales: d.sales });
		}

		if (name === 'compare_buyer_reading_time') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model: 'first', mode: 'net', filters });
			return jsonText(d.behaviour);
		}

		if (name === 'get_click_map') {
			const pageFilter = typeof args.page === 'string' && args.page.trim() ? args.page.trim() : null;
			const { results } = await env.DB.prepare(
				`WITH click_events AS (
				 SELECT event_name, visitor_id, CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.custom') END AS custom
				 FROM events WHERE site_id = ?1 AND event_type = 'click' AND created_at >= ?2 AND created_at < ?3 AND (?4 IS NULL OR event_name = ?4)
				), safe_clicks AS (
				 SELECT event_name, visitor_id, CASE WHEN json_valid(custom) THEN custom END AS meta FROM click_events
				)
				SELECT event_name AS page, json_extract(meta, '$.el') AS el, COUNT(*) AS clicks, COUNT(DISTINCT visitor_id) AS visitors,
				 COUNT(CASE WHEN json_extract(meta, '$.dead') = 1 THEN 1 END) AS dead,
				 COUNT(CASE WHEN json_extract(meta, '$.rage') = 1 THEN 1 END) AS rage,
				 COUNT(DISTINCT CASE WHEN visitor_id IN (SELECT visitor_id FROM reported_payments WHERE site_id = ?1 AND reported_status = 'succeeded' AND visitor_id IS NOT NULL) THEN visitor_id END) AS buyers
				 FROM safe_clicks WHERE json_type(meta, '$.el') = 'text'
				 GROUP BY page, el ORDER BY clicks DESC LIMIT 50`,
			).bind(siteId, start, end, pageFilter).all();
			return jsonText({ clicks: results });
		}

		if (name === 'get_campaigns_and_utms') {
			const [d, clickIds] = await Promise.all([
				queryDashboard(env.DB, siteId, { range, custom, model, mode, filters }),
				env.DB.batch([
					env.DB.prepare(
						'SELECT network, COUNT(DISTINCT visitor_id) AS visitors FROM visitor_click_ids WHERE site_id = ?1 AND captured_at >= ?2 AND captured_at < ?3 GROUP BY network ORDER BY visitors DESC LIMIT 20',
					).bind(siteId, start, end),
					env.DB.prepare(
						"SELECT COALESCE(NULLIF(utm_content, ''), '(none)') AS utmContent, COALESCE(NULLIF(utm_term, ''), '(none)') AS utmTerm, COUNT(DISTINCT visitor_id) AS visitors FROM visitor_click_ids WHERE site_id = ?1 AND captured_at >= ?2 AND captured_at < ?3 AND (utm_content IS NOT NULL OR utm_term IS NOT NULL) GROUP BY utmContent, utmTerm ORDER BY visitors DESC LIMIT 20",
					).bind(siteId, start, end),
				]),
			]);
			return jsonText({
				currency: d.currency,
				campaigns: d.campaigns,
				clickIdNetworks: clickIds[0]?.results ?? [],
				creativesAndTerms: clickIds[1]?.results ?? [],
			});
		}

		if (name === 'get_ltv_by_channel') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model: 'first', mode: 'net', filters });
			return jsonText({ currency: d.currency, ltv: d.ltv });
		}

		if (name === 'get_geo_and_devices') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model: 'first', mode, filters });
			return jsonText({
				currency: d.currency,
				countries: d.countries.slice(0, 20),
				cities: d.cities.slice(0, 20),
				devices: d.devices,
				browsers: d.browsers.slice(0, 10),
				oses: d.oses.slice(0, 10),
			});
		}

		if (name === 'list_funnels_and_alerts') {
			const [funnelsRes, annotationsRes, alertsRes] = await env.DB.batch([
				env.DB.prepare('SELECT id, name, steps_json AS stepsJson, is_default AS isDefault FROM site_funnels_v2 WHERE site_id = ? ORDER BY is_default DESC, created_at ASC').bind(siteId),
				env.DB.prepare('SELECT id, at, label FROM annotations WHERE site_id = ?1 AND at >= ?2 AND at < ?3 ORDER BY at DESC LIMIT 50').bind(siteId, start, end),
				env.DB.prepare('SELECT id, channel, name, target_masked AS targetMasked, events_csv AS eventsCsv, min_amount_cents AS minAmountCents, enabled FROM site_alerts WHERE site_id = ? ORDER BY created_at DESC').bind(siteId),
			]);
			return jsonText({
				funnels: ((funnelsRes?.results ?? []) as Array<{ id: string; name: string; stepsJson: string; isDefault: number }>).map((f) => ({
					id: f.id,
					name: f.name,
					isDefault: Boolean(f.isDefault),
					steps: JSON.parse(f.stepsJson),
				})),
				annotations: annotationsRes?.results ?? [],
				alerts: alertsRes?.results ?? [],
			});
		}

		if (name === 'get_ai_cogs_margins') {
			const [d, costBatches] = await Promise.all([
				queryDashboard(env.DB, siteId, { range, custom, model: 'first', mode: 'profit', filters }),
				env.DB.batch([
					env.DB.prepare(
						'SELECT provider, model, COUNT(*) AS calls, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens, SUM(cost_micro_usd) AS costMicroUsd FROM ai_costs WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 GROUP BY provider, model ORDER BY costMicroUsd DESC LIMIT 20',
					).bind(siteId, start, end),
					env.DB.prepare(
						"SELECT COALESCE(NULLIF(feature, ''), '(untagged)') AS feature, COUNT(*) AS calls, SUM(cost_micro_usd) AS costMicroUsd FROM ai_costs WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 GROUP BY feature ORDER BY costMicroUsd DESC LIMIT 20",
					).bind(siteId, start, end),
				]),
			]);
			return jsonText({
				currency: d.currency,
				totals: { gross: d.totals.gross, fee: d.totals.fee, ad: d.totals.ad, aiCogs: d.totals.aiCogs ?? 0, profit: d.totals.revenue },
				byModel: costBatches[0]?.results ?? [],
				byFeature: costBatches[1]?.results ?? [],
				channels: d.sources
					.filter((s) => (s.aiCogs ?? 0) > 0 || s.revenue !== 0)
					.map((s) => ({ source: s.label, gross: s.gross, fee: s.fee, ad: s.ad, aiCogs: s.aiCogs ?? 0, profit: s.revenue }))
					.slice(0, 20),
			});
		}

		if (name === 'get_search_keywords') {
			return jsonText(await querySearchKeywords(env.DB, siteId, range, custom));
		}

		throw new Error(`Tool not found: ${name}`);
	});

	return server;
}

// Streamable HTTP endpoint (stateless, JSON responses) — a fresh server+transport per request
mcpRoute.all('/', async (c) => {
	const siteId = c.req.query('site') ?? null;
	const oauthSites = c.get('oauthSites');
	if (!siteId && !oauthSites) return c.text('site required', 400);
	const server = createMcpServer(c.env, siteId, oauthSites, Boolean(c.get('mcpWritable')));
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	await server.connect(transport);
	return transport.handleRequest(c.req.raw);
});
