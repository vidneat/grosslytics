import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import pc from 'picocolors';
import type { DashboardData, DashMode, DashModel, DashRange } from '@grosslytics/shared/dashboard';
import { formatMoney } from '@grosslytics/shared/money';
import { secureOrigin } from './install.js';

export interface CliConfig {
	url: string;
	siteId?: string;
	token: string;
}

export function configFilePath(): string {
	const base = process.env.GROSSLYTICS_CONFIG_DIR
		|| (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'grosslytics') : join(homedir(), '.config', 'grosslytics'));
	return join(base, 'config.json');
}

export function loadCliConfig(): Partial<CliConfig> {
	const file = configFilePath();
	if (!existsSync(file)) return {};
	try {
		return JSON.parse(readFileSync(file, 'utf8')) as Partial<CliConfig>;
	} catch {
		return {};
	}
}

export function saveCliConfig(cfg: CliConfig): string {
	const file = configFilePath();
	const dir = join(file, '..');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(file, 0o600);
	} catch {}
	return file;
}

export function resolveConnection(opts: { url?: string; site?: string; token?: string }): { url: string; siteId: string; token: string } {
	const saved = loadCliConfig();
	const rawUrl = opts.url || process.env.GROSSLYTICS_URL || saved.url || 'https://grosslytics.com';
	const token = opts.token || process.env.GROSSLYTICS_API_TOKEN || saved.token || '';
	const siteId = opts.site || process.env.GROSSLYTICS_SITE_ID || saved.siteId || '';
	if (!token) throw new Error('No API token configured. Run `grosslytics login` or set GROSSLYTICS_API_TOKEN.');
	if (!siteId) throw new Error('No site ID configured. Pass --site <siteId>, run `grosslytics login`, or set GROSSLYTICS_SITE_ID.');
	return { url: secureOrigin(rawUrl, true), siteId, token };
}

export async function fetchDashboard(
	conn: { url: string; siteId: string; token: string },
	opts: { range?: DashRange; from?: string; to?: string; model?: DashModel; mode?: DashMode; source?: string; page?: string; country?: string; device?: string },
	fetchImpl: typeof fetch = fetch,
): Promise<DashboardData> {
	const params = new URLSearchParams({
		siteId: conn.siteId,
		range: opts.range ?? '30d',
		model: opts.model ?? 'first',
		mode: opts.mode ?? 'profit',
	});
	if (opts.range === 'custom' && opts.from && opts.to) {
		params.set('from', opts.from);
		params.set('to', opts.to);
	}
	for (const k of ['source', 'page', 'country', 'device'] as const) {
		const val = opts[k];
		if (val) params.set(k, val);
	}
	const res = await fetchImpl(`${conn.url}/api/stats/dashboard?${params}`, {
		redirect: 'error',
		headers: { authorization: `Bearer ${conn.token}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!res.ok) {
		const text = await res.text().catch(() => '');
		throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
	}
	return (await res.json()) as DashboardData;
}

/** Strips ANSI/OSC terminal escape sequences and C0/C1 control characters from untrusted remote strings. */
export function stripTerminalControl(s: string): string {
	return s
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\u001b[@-Z\\-_]/g, '')
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

const pad = (s: string, w: number, right = false) => {
	const safe = stripTerminalControl(s);
	const clean = safe.length > w ? `${safe.slice(0, Math.max(1, w - 1))}…` : safe;
	return right ? clean.padStart(w) : clean.padEnd(w);
};

function deltaText(cur: number, prev: number): string {
	if (prev <= 0) return cur > 0 ? pc.green('new') : pc.dim('—');
	const pct = Math.round(((cur - prev) / prev) * 100);
	if (pct > 0) return pc.green(`+${pct}%`);
	if (pct < 0) return pc.red(`${pct}%`);
	return pc.dim('0%');
}

export function formatStatsReport(data: DashboardData, meta: { range: string; model: string; mode: string }): string {
	const c = data.currency;
	const t = data.totals;
	const conv = t.visitors > 0 ? `${((t.sales / t.visitors) * 100).toFixed(2)}%` : '0.00%';
	const lines: string[] = [
		`${pc.bold('Grosslytics')}  ${pc.dim(`${meta.range} · ${meta.mode} · ${meta.model} · ${c}`)}`,
		'',
		`  Visitors   ${pc.bold(t.visitors.toLocaleString('en-US'))} (${deltaText(t.visitors, data.prev.visitors)})`,
		`  Sales      ${pc.bold(t.sales.toLocaleString('en-US'))} (${deltaText(t.sales, data.prev.sales)}) · Conv ${conv}`,
		`  Gross      ${formatMoney(t.gross, c, 2)}   Fees -${formatMoney(t.fee, c, 2)}   Ad spend -${formatMoney(t.ad, c, 2)}`,
		`  Kept       ${pc.bold(pc.green(formatMoney(t.revenue, c, 2)))} (${deltaText(t.revenue, data.prev.revenue)})`,
		'',
	];

	const topSources = [...data.sources].sort((a, b) => b.revenue - a.revenue || b.visitors - a.visitors).slice(0, 8);
	if (topSources.length) {
		lines.push(pc.bold('Top channels'));
		lines.push(pc.dim(`  ${pad('Source', 26)} ${pad('Visitors', 9, true)} ${pad('Sales', 6, true)} ${pad('Kept', 12, true)} ${pad('RPV', 9, true)}`));
		for (const s of topSources) {
			const rpv = s.visitors > 0 ? formatMoney(s.revenue / s.visitors, c, 2) : '—';
			lines.push(`  ${pad(s.label, 26)} ${pad(s.visitors.toLocaleString('en-US'), 9, true)} ${pad(String(Math.round(s.sales)), 6, true)} ${pad(formatMoney(s.revenue, c, 2), 12, true)} ${pad(rpv, 9, true)}`);
		}
		lines.push('');
	}

	const aiSources = data.sources.filter((s) => s.cat === 'AI Search');
	if (aiSources.length) {
		const aiRev = aiSources.reduce((sum, s) => sum + s.revenue, 0);
		const aiVis = aiSources.reduce((sum, s) => sum + s.visitors, 0);
		lines.push(`${pc.cyan('AI Search:')} ${aiVis.toLocaleString('en-US')} visitors · ${pc.bold(formatMoney(aiRev, c, 2))} kept (${aiSources.map((s) => stripTerminalControl(s.label)).slice(0, 4).join(', ')})`);
		lines.push('');
	}

	return lines.join('\n');
}

export function formatSalesReport(data: DashboardData, limit = 10): string {
	const rows = data.sales.slice(0, limit);
	if (!rows.length) return pc.dim('No sales recorded in this period.');
	const lines: string[] = [
		pc.bold(`Recent sales (${rows.length})`),
		pc.dim(`  ${pad('Date', 16)} ${pad('Buyer', 22)} ${pad('Gateway', 12)} ${pad('Net', 11, true)}  First -> Last`),
	];
	for (const s of rows) {
		const dt = new Date(s.at * 1000).toISOString().slice(0, 16).replace('T', ' ');
		const cur = s.currency ?? data.currency;
		const netRaw = s.refunded ? 'REFUNDED' : formatMoney(Math.max(0, (s.revenueAfterRefunds ?? s.gross) - s.fee), cur, 2);
		const net = s.refunded ? pc.red(pad(netRaw, 11, true)) : pc.green(pad(netRaw, 11, true));
		lines.push(`  ${pad(dt, 16)} ${pad(s.email, 22)} ${pad(s.gateway, 12)} ${net}  ${stripTerminalControl(s.first)} -> ${stripTerminalControl(s.last)}`);
	}
	return lines.join('\n');
}

export async function streamLive(conn: { url: string; siteId: string; token: string }): Promise<void> {
	const site = encodeURIComponent(conn.siteId);
	const res = await fetch(`${conn.url}/api/stats/live-ticket?siteId=${site}`, {
		redirect: 'error',
		headers: { authorization: `Bearer ${conn.token}` },
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`Could not obtain live ticket (HTTP ${res.status}).`);
	const { ticket } = (await res.json()) as { ticket: string };
	const wsUrl = `${conn.url.replace(/^http/, 'ws')}/api/stats/live?siteId=${site}`;
	const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
	if (!WS) throw new Error('Node.js 22+ WebSocket support is required for `grosslytics live`.');

	console.log(pc.dim(`Connecting live stream for ${conn.siteId}… (Ctrl+C to stop)`));
	await new Promise<void>((resolve, reject) => {
		const ws = new WS(wsUrl, ['grosslytics-live', ticket]);
		const stop = () => {
			try { ws.close(); } catch {}
			resolve();
		};
		process.once('SIGINT', stop);
		process.once('SIGTERM', stop);
		ws.addEventListener('open', () => console.log(pc.green('Connected. Waiting for visitors and sales…')));
		ws.addEventListener('message', (ev) => {
			try {
				const msg = JSON.parse(String(ev.data)) as Record<string, any>;
				const ts = new Date().toTimeString().slice(0, 8);
				if (msg.type === 'presence') {
					const top = msg.recentVisitors?.[0];
					const tail = top ? ` · latest: ${stripTerminalControl(String(top.page ?? ''))} (${stripTerminalControl(String(top.source || 'Direct'))}, ${stripTerminalControl(String(top.country || 'XX'))})` : '';
					console.log(`${pc.dim(ts)}  ${pc.cyan(`${msg.onlineVisitors} online`)}${tail}`);
				} else if (msg.type === 'sale') {
					const net = formatMoney(msg.netAmountCents ?? 0, (msg.currency || 'USD').toUpperCase(), 2);
					console.log(`${pc.dim(ts)}  ${pc.bgGreen(pc.black(' SALE '))} ${pc.bold(net)} net via ${stripTerminalControl(String(msg.gateway ?? ''))} (${stripTerminalControl(String(msg.firstTouchSource ?? ''))} -> ${stripTerminalControl(String(msg.lastTouchSource ?? ''))})`);
				}
			} catch {}
		});
		ws.addEventListener('error', () => reject(new Error('Live WebSocket connection failed.')));
		ws.addEventListener('close', () => {
			process.removeListener('SIGINT', stop);
			process.removeListener('SIGTERM', stop);
			resolve();
		});
	});
}
