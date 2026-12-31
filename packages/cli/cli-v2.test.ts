import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DashboardData } from '@grosslytics/shared/dashboard';
import { formatSalesReport, formatStatsReport, loadCliConfig, resolveConnection, saveCliConfig } from './src/analytics.js';
import { formatDoctorReport, runDoctor } from './src/doctor.js';

test('CLI v2 config saves with 0600 permissions and resolves flags > env > config', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gl-cli-test-'));
	const prevDir = process.env.GROSSLYTICS_CONFIG_DIR;
	const prevToken = process.env.GROSSLYTICS_API_TOKEN;
	const prevSite = process.env.GROSSLYTICS_SITE_ID;
	const prevUrl = process.env.GROSSLYTICS_URL;
	try {
		process.env.GROSSLYTICS_CONFIG_DIR = dir;
		delete process.env.GROSSLYTICS_API_TOKEN;
		delete process.env.GROSSLYTICS_SITE_ID;
		delete process.env.GROSSLYTICS_URL;

		const file = saveCliConfig({ url: 'https://analytics.acme.io', siteId: 'gl_1234567890ab', token: 'gl_pat_abc' });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(loadCliConfig()).toEqual({ url: 'https://analytics.acme.io', siteId: 'gl_1234567890ab', token: 'gl_pat_abc' });

		expect(resolveConnection({})).toEqual({ url: 'https://analytics.acme.io', siteId: 'gl_1234567890ab', token: 'gl_pat_abc' });
		expect(resolveConnection({ site: 'gl_override', url: 'https://grosslytics.com' })).toEqual({
			url: 'https://grosslytics.com',
			siteId: 'gl_override',
			token: 'gl_pat_abc',
		});
		expect(() => resolveConnection({ url: 'http://insecure.example.com' })).toThrow();
	} finally {
		if (prevDir === undefined) delete process.env.GROSSLYTICS_CONFIG_DIR; else process.env.GROSSLYTICS_CONFIG_DIR = prevDir;
		if (prevToken === undefined) delete process.env.GROSSLYTICS_API_TOKEN; else process.env.GROSSLYTICS_API_TOKEN = prevToken;
		if (prevSite === undefined) delete process.env.GROSSLYTICS_SITE_ID; else process.env.GROSSLYTICS_SITE_ID = prevSite;
		if (prevUrl === undefined) delete process.env.GROSSLYTICS_URL; else process.env.GROSSLYTICS_URL = prevUrl;
		rmSync(dir, { recursive: true, force: true });
	}
});

test('CLI v2 stats and sales formatters produce crisp terminal tables', () => {
	const sample: DashboardData = {
		live: true,
		currency: 'USD',
		timezone: 'UTC',
		excludedCurrencies: [],
		adSpendAvailable: true,
		totals: { visitors: 1200, gross: 50000, fee: 1800, ad: 5000, revenue: 43200, sales: 10, bounce: 0.3, sessionSec: 95 },
		prev: { visitors: 1000, revenue: 36000, sales: 8, bounce: 0.35, sessionSec: 80 },
		series: { n: 1, start: 0, step: 86400, visitors: [1200], revenue: [43200], sales: [10], prevVisitors: [1000], prevRevenue: [36000], prevSales: [8] },
		sources: [
			{ key: 'chatgpt.com', label: 'chatgpt.com', cat: 'AI Search', gross: 30000, fee: 1000, ad: 0, revenue: 29000, visitors: 400, sales: 6 },
			{ key: 'x.com', label: 'x.com', cat: 'Social (Organic)', gross: 20000, fee: 800, ad: 5000, revenue: 14200, visitors: 800, sales: 4 },
		],
		groups: [],
		campaigns: [],
		pages: [],
		entry: [],
		exit: [],
		countries: [],
		cities: [],
		devices: [],
		browsers: [],
		oses: [],
		behaviour: [],
		heat: [],
		heatRefunds: [],
		funnel: [],
		goals: [],
		timeToConvert: [],
		ltv: [],
		direct: [],
		sales: [
			{ id: 'p1', email: 'a***@acme.io', plan: 'Pro', gross: 5000, fee: 175, gateway: 'stripe', country: 'US', city: 'NYC', at: 1766000000, first: 'chatgpt.com', last: 'Direct (Typed/Bookmark)', hours: 2, renewal: false },
		],
		annotations: [],
	};

	const statsOut = formatStatsReport(sample, { range: '30d', model: 'first', mode: 'profit' });
	expect(statsOut).toContain('1,200');
	expect(statsOut).toContain('$432.00');
	expect(statsOut).toContain('chatgpt.com');
	expect(statsOut).toContain('AI Search:');

	const salesOut = formatSalesReport(sample, 5);
	expect(salesOut).toContain('a***@acme.io');
	expect(salesOut).toContain('stripe');
	expect(salesOut).toContain('chatgpt.com -> Direct (Typed/Bookmark)');

	// Strips ANSI/OSC escape sequences from untrusted remote strings
	const dirty: DashboardData = {
		...sample,
		sources: [{ ...sample.sources[0]!, label: '\u001b]52;c;ZWF2aWw=\u0007\u001b[31mchatgpt.com' }],
		sales: [{ ...sample.sales[0]!, email: 'x\u001b[2J@acme.io', first: '\u001b]8;;https://evil.test\u0007click\u001b]8;;\u0007' }],
	};
	expect(formatStatsReport(dirty, { range: '30d', model: 'first', mode: 'profit' })).not.toContain('\u001b]52;');
	expect(formatSalesReport(dirty, 5)).not.toContain('\u001b]8;;');
	expect(formatSalesReport(dirty, 5)).not.toContain('\u001b[2J');
	expect(formatDoctorReport({ ok: true, domain: 'acme.io\u001b[31m', checks: [{ id: 'x', status: 'pass', title: 'T', detail: '\u001b]52;c;abc\u0007ok' }] })).not.toContain('\u001b]52;');
});

test('CLI v2 doctor diagnoses healthy first-party installs and reports broken/missing snippets', async () => {
	const healthyFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const u = String(url);
		if (u === 'https://acme.io/') {
			return new Response('<html><head><script defer src="https://analytics.acme.io/g.js" data-site-id="gl_111122223333"></script></head></html>', { status: 200 });
		}
		if (u === 'https://analytics.acme.io/g.js') {
			return new Response('x'.repeat(2500), { status: 200 });
		}
		if (u === 'https://analytics.acme.io/api/event' && init?.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*' } });
		}
		if (u === 'https://analytics.acme.io/api/stats/sites') {
			expect(init?.redirect).toBe('error');
			return Response.json({ sites: [{ id: 'gl_111122223333', payments: ['stripe', 'lemonsqueezy'], locked: false }] });
		}
		return new Response('Not found', { status: 404 });
	}) as typeof fetch;

	const healthy = await runDoctor({ domain: 'https://acme.io/pricing', api: 'https://analytics.acme.io', token: 'master' }, healthyFetch);
	expect(healthy.ok).toBe(true);
	expect(healthy.checks.map((c) => [c.id, c.status])).toEqual([
		['tracker_tag', 'pass'],
		['tracker_script', 'pass'],
		['first_party', 'pass'],
		['cors', 'pass'],
		['webhooks', 'pass'],
	]);
	expect(formatDoctorReport(healthy)).toContain('All critical checks passed.');

	// Never send Bearer tokens to untrusted webpage-derived origins or cleartext HTTP
	const authTargets: string[] = [];
	const spyFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const u = String(url);
		if (new Headers(init?.headers).get('authorization')) authTargets.push(u);
		if (u === 'https://evil.example/') {
			return new Response('<script src="https://evil.example/g.js" data-site-id="gl_1" data-api="https://attacker.invalid/api/event"></script>', { status: 200 });
		}
		return new Response('x'.repeat(300), { status: 200, headers: { 'access-control-allow-origin': '*' } });
	}) as typeof fetch;
	const noApi = await runDoctor({ domain: 'evil.example', token: 'secret-master' }, spyFetch);
	expect(authTargets).toEqual([]);
	expect(noApi.checks.find((c) => c.id === 'api_auth')?.status).toBe('warn');
	const httpApi = await runDoctor({ domain: 'evil.example', api: 'http://insecure.example', token: 'secret-master' }, spyFetch);
	expect(authTargets).toEqual([]);
	expect(httpApi.ok).toBe(false);
	expect(httpApi.checks.find((c) => c.id === 'api_auth')?.status).toBe('fail');

	// Missing snippet fails cleanly with actionable fix
	const brokenFetch = (async () => new Response('<html><body>No tracker</body></html>', { status: 200 })) as typeof fetch;
	const broken = await runDoctor({ domain: 'missing.io' }, brokenFetch);
	expect(broken.ok).toBe(false);
	expect(broken.checks[0]?.status).toBe('fail');
	expect(broken.checks[0]?.fix).toContain('data-site-id');
});
