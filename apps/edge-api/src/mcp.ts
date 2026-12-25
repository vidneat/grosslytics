import { Hono } from 'hono';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { D1StorageAdapter, queryDashboard, siteRange } from '@grosslytics/db-d1';
import type { DashMode, DashModel, DashRange } from '@grosslytics/shared/dashboard';
import type { Bindings } from './env.js';

export const mcpRoute = new Hono<{ Bindings: Bindings }>();

const RANGES: readonly DashRange[] = ['24h', '7d', '30d', '90d', '12m', 'custom'];
const MODELS: readonly DashModel[] = ['first', 'last', 'linear'];
const MODES: readonly DashMode[] = ['gross', 'net', 'profit'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const siteProp = {
	siteId: { type: 'string', description: 'Optional site ID (required only when your OAuth account has multiple sites; call list_sites to inspect)' },
};

const rangeProps = {
	...siteProp,
	range: { type: 'string', enum: [...RANGES], default: '30d' },
	from: { type: 'string', description: 'Start date YYYY-MM-DD (required when range is custom)' },
	to: { type: 'string', description: 'End date YYYY-MM-DD (required when range is custom)' },
};

const jsonText = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });

export function createMcpServer(
	env: Bindings,
	pinnedSiteId: string | null,
	allowedSites?: Array<{ siteId: string; domain: string }>,
) {
	const server = new Server(
		{ name: 'grosslytics-mcp', version: '0.3.0' },
		{ capabilities: { tools: {} } },
	);

	const adapter = new D1StorageAdapter(env.DB);

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		return {
			tools: [
				{
					name: 'list_sites',
					description: 'List the sites accessible to this MCP connection (returns siteId and domain for passing to other tools)',
					inputSchema: { type: 'object', properties: {} },
				},
				{
					name: 'get_overview',
					description: 'Get summary totals (visitors, gross, fees, ad spend, net/profit revenue, sales, bounce rate, previous-period comparison) plus top pages, entry pages and countries',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
							mode: { type: 'string', enum: [...MODES], default: 'profit' },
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
					description: 'Get visits and revenue originating from AI search engines (ChatGPT, Perplexity, Claude, Gemini, Copilot)',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'get_ai_crawls',
					description: 'Get AI crawler requests (GPTBot, ClaudeBot, PerplexityBot, etc.) broken down by bot and top crawled pages',
					inputSchema: { type: 'object', properties: rangeProps },
				},
				{
					name: 'get_conversion_funnel',
					description: 'Get sequential conversion funnel counts, goal completions with buyer counts, and time-to-convert distribution',
					inputSchema: {
						type: 'object',
						properties: {
							...rangeProps,
							model: { type: 'string', enum: [...MODELS], default: 'first' },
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
					inputSchema: { type: 'object', properties: rangeProps },
				},
			],
		};
	});

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const { name, arguments: args = {} } = request.params;
		// A tool-level error the assistant can read and correct, rather than a protocol failure
		const invalid = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

		if (name === 'list_sites') {
			if (allowedSites) return jsonText({ sites: allowedSites });
			if (pinnedSiteId) {
				const site = await adapter.getSite(pinnedSiteId);
				return jsonText({ sites: site ? [{ siteId: site.siteId, domain: site.domain, currency: site.currency, timezone: site.timezone }] : [] });
			}
			return jsonText({ sites: [] });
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
				siteId = allowedSites[0]!.siteId;
			} else if (allowedSites.length === 0) {
				return invalid('No active sites found in this organization. Add a site in Grosslytics first.');
			} else {
				return invalid(`Multiple sites available; pass siteId: ${allowedSites.map((s) => `${s.siteId} (${s.domain})`).join(', ')}`);
			}
		}
		if (!siteId) return invalid('siteId is required.');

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
		if (!MODELS.includes(model)) return invalid('model must be first, last or linear');
		const mode = (args.mode ?? 'profit') as DashMode;
		if (!MODES.includes(mode)) return invalid('mode must be gross, net or profit');

		if (name === 'get_buyer_journeys') {
			if (typeof args.visitorId !== 'string' || !args.visitorId.trim()) return invalid('visitorId must be a non-empty string');
			return jsonText(await adapter.getBuyerJourney(siteId, args.visitorId));
		}

		const { start, end } = await siteRange(env.DB, siteId, range, undefined, custom);

		if (name === 'get_overview') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model, mode, filters: [] });
			return jsonText({
				currency: d.currency,
				timezone: d.timezone,
				adSpendAvailable: d.adSpendAvailable,
				feeCoverage: d.feeCoverage,
				totals: d.totals,
				prev: d.prev,
				topPages: d.pages.slice(0, 10),
				entryPages: d.entry.slice(0, 10),
				countries: d.countries.slice(0, 10),
			});
		}

		if (name === 'query_channel_roas') {
			return jsonText(await adapter.queryChannelStats(siteId, start, end, model));
		}

		if (name === 'inspect_unmasked_direct') {
			const stats = await adapter.queryChannelStats(siteId, start, end, 'first');
			return jsonText(stats.filter((s) => s.source.includes('(in-app)')));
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
			return jsonText({ bots: bots!.results, pages: pages!.results });
		}

		if (name === 'get_conversion_funnel') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model, mode: 'net', filters: [] });
			return jsonText({ funnel: d.funnel, goals: d.goals, timeToConvert: d.timeToConvert });
		}

		if (name === 'get_recent_sales') {
			const d = await queryDashboard(env.DB, siteId, { range, custom, model, mode: 'net', filters: [] });
			return jsonText({ currency: d.currency, sales: d.sales });
		}

		if (name === 'compare_buyer_reading_time') {
			// The same buyers-vs-everyone-else rows as the dashboard panel
			const d = await queryDashboard(env.DB, siteId, { range, custom, model: 'first', mode: 'net', filters: [] });
			return jsonText(d.behaviour);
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
	const server = createMcpServer(c.env, siteId, oauthSites);
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	await server.connect(transport);
	return transport.handleRequest(c.req.raw);
});
