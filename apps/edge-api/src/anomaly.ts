import { reportingCurrency } from '@grosslytics/shared/money';
import { formatMoney } from '@grosslytics/shared/money';
import { dispatchAnomalyAlert } from './alerts.js';
import type { Bindings } from './env.js';

export type AnomalyMetric = 'net_revenue' | 'conversion_rate' | 'visitors' | 'rage_clicks' | 'ai_cogs';

export interface DetectedAnomaly {
	metric: AnomalyMetric;
	direction: 'drop' | 'spike';
	severity: 'warn' | 'critical';
	baseline: number;
	observed: number;
	zScore: number;
}

function median(values: number[]): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const hi = sorted[mid] ?? 0;
	const lo = sorted[mid - 1] ?? hi;
	return sorted.length % 2 ? hi : (lo + hi) / 2;
}

/** Robust median + MAD anomaly test (immune to launch spikes); returns null when within normal variance. */
export function detectRobustAnomaly(
	metric: AnomalyMetric,
	observed: number,
	baselines: number[],
	opts: { minBaseline: number; onlyDirection?: 'drop' | 'spike' },
): DetectedAnomaly | null {
	if (baselines.length < 3) return null;
	const base = median(baselines);
	if (base < opts.minBaseline) return null;
	const mad = median(baselines.map((v) => Math.abs(v - base)));
	// Floor dispersion at 10% of median so flat baselines don't fire on trivial noise
	const scale = Math.max(mad * 1.4826, base * 0.1, 1e-6);
	const z = (observed - base) / scale;
	const absZ = Math.abs(z);
	if (absZ < 2.8) return null;
	const direction: 'drop' | 'spike' = z < 0 ? 'drop' : 'spike';
	if (opts.onlyDirection && direction !== opts.onlyDirection) return null;
	return {
		metric,
		direction,
		severity: absZ >= 4.5 ? 'critical' : 'warn',
		baseline: base,
		observed,
		zScore: Math.round(z * 100) / 100,
	};
}

/** Evaluates completed UTC day or rolling 24h metrics against 4-week same-weekday rollup baselines (falling back to 4×24h rolling windows). */
export async function evaluateSiteAnomalies(
	env: Bindings,
	db: D1Database,
	siteId: string,
	now = Math.floor(Date.now() / 1000),
	fetchImpl: typeof fetch = fetch,
): Promise<number> {
	const site = await db.prepare('SELECT domain, currency FROM sites WHERE site_id = ?').bind(siteId).first<{ domain: string; currency: string | null }>();
	if (!site) return 0;
	const currency = reportingCurrency(site.currency ?? 'USD');
	const daySec = 86_400;
	const start5d = now - 5 * daySec;
	const start24h = now - daySec;
	const dayBucket = `CAST((${now} - created_at - 1) / ${daySec} AS INTEGER)`; // 0 = last 24h, 1..4 = prior 4 days

	const latestClosedStart = Math.floor(now / daySec) * daySec - daySec;
	const targetDayIso = new Date(latestClosedStart * 1000).toISOString().slice(0, 10);
	const sameWeekdayIsos = [7, 14, 21, 28].map((d) => new Date((latestClosedStart - d * daySec) * 1000).toISOString().slice(0, 10));

	const [rollupRes, moverRes] = await db.batch([
		db.prepare(
			`SELECT day, visitors_count, sales_count, net_cents, rage_clicks_count, ai_cogs_micro_usd
			 FROM daily_site_rollups
			 WHERE site_id = ?1 AND day IN (SELECT value FROM json_each(?2))`,
		).bind(siteId, JSON.stringify([targetDayIso, ...sameWeekdayIsos])),
		db.prepare(
			`SELECT source,
			 COUNT(DISTINCT CASE WHEN created_at >= ?2 THEN visitor_id END) AS cur_v,
			 COUNT(DISTINCT CASE WHEN created_at < ?2 THEN visitor_id END) / 4.0 AS base_v
			 FROM events WHERE site_id = ?1 AND event_type = 'pageview' AND created_at >= ?3 AND created_at < ?4
			 GROUP BY source ORDER BY ABS(cur_v - base_v) DESC LIMIT 3`,
		).bind(siteId, start24h, start5d, now),
	]);

	type RollupRow = { day: string; visitors_count: number; sales_count: number; net_cents: number; rage_clicks_count: number; ai_cogs_micro_usd: number };
	const rollupRows = (rollupRes?.results ?? []) as RollupRow[];
	const rollupByDay = new Map(rollupRows.map((r) => [r.day, r]));
	const targetRollup = rollupByDay.get(targetDayIso);
	const weekdayBaselines = sameWeekdayIsos.map((d) => rollupByDay.get(d)).filter((r): r is RollupRow => !!r);
	const useWeekdayRollups = Boolean(targetRollup && weekdayBaselines.length >= 3);

	let vis: number[];
	let sales: number[];
	let net: number[];
	let rage: number[];
	let aiCogs: number[];
	let windowStart = start24h;
	let windowEnd = now;
	let baselineNote = '';

	if (useWeekdayRollups && targetRollup) {
		vis = [Number(targetRollup.visitors_count), ...weekdayBaselines.map((r) => Number(r.visitors_count))];
		sales = [Number(targetRollup.sales_count), ...weekdayBaselines.map((r) => Number(r.sales_count))];
		net = [Number(targetRollup.net_cents), ...weekdayBaselines.map((r) => Number(r.net_cents))];
		rage = [Number(targetRollup.rage_clicks_count), ...weekdayBaselines.map((r) => Number(r.rage_clicks_count))];
		aiCogs = [Number(targetRollup.ai_cogs_micro_usd), ...weekdayBaselines.map((r) => Number(r.ai_cogs_micro_usd))];
		windowStart = latestClosedStart;
		windowEnd = latestClosedStart + daySec;
		baselineNote = ' (4-week weekday baseline)';
	} else {
		const [visRes, payRes, rageRes, aiRes] = await db.batch([
			db.prepare(`SELECT ${dayBucket} AS d, COUNT(DISTINCT visitor_id) AS v FROM events WHERE site_id = ?1 AND event_type NOT IN ('ai_crawl', 'identify') AND created_at >= ?2 AND created_at < ?3 GROUP BY d`).bind(siteId, start5d, now),
			db.prepare(`SELECT ${dayBucket} AS d, COUNT(*) AS sales, COALESCE(SUM(reported_net), 0) AS net FROM reported_payments WHERE site_id = ?1 AND reported_status = 'succeeded' AND is_renewal = 0 AND created_at >= ?2 AND created_at < ?3 GROUP BY d`).bind(siteId, start5d, now),
			db.prepare(`SELECT ${dayBucket} AS d, COUNT(*) AS rage FROM events WHERE site_id = ?1 AND event_type = 'click' AND json_valid(meta_json) AND json_extract(json_extract(meta_json, '$.custom'), '$.rage') = 1 AND created_at >= ?2 AND created_at < ?3 GROUP BY d`).bind(siteId, start5d, now),
			db.prepare(`SELECT ${dayBucket} AS d, COALESCE(SUM(cost_micro_usd), 0) AS cost FROM ai_costs WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 GROUP BY d`).bind(siteId, start5d, now),
		]);
		const fill5 = (rows: Array<Record<string, unknown>>, col: string) => {
			const arr = [0, 0, 0, 0, 0];
			for (const r of rows) {
				const d = Number(r.d);
				if (d >= 0 && d < 5) arr[d] = Number(r[col] ?? 0);
			}
			return arr;
		};
		vis = fill5((visRes?.results ?? []) as Array<Record<string, unknown>>, 'v');
		sales = fill5((payRes?.results ?? []) as Array<Record<string, unknown>>, 'sales');
		net = fill5((payRes?.results ?? []) as Array<Record<string, unknown>>, 'net');
		rage = fill5((rageRes?.results ?? []) as Array<Record<string, unknown>>, 'rage');
		aiCogs = fill5((aiRes?.results ?? []) as Array<Record<string, unknown>>, 'cost');
	}

	const conv = vis.map((v, i) => (v > 0 ? ((sales[i] ?? 0) / v) * 100 : 0));

	const avgOrderNet = sales.slice(1).reduce((a, b) => a + b, 0) > 0
		? Math.round(net.slice(1).reduce((a, b) => a + b, 0) / sales.slice(1).reduce((a, b) => a + b, 0))
		: 0;

	const curVis = vis[0] ?? 0;
	const candidates = [
		detectRobustAnomaly('visitors', curVis, vis.slice(1), { minBaseline: 50 }),
		detectRobustAnomaly('net_revenue', net[0] ?? 0, net.slice(1), { minBaseline: 5_000, onlyDirection: 'drop' }),
		detectRobustAnomaly('conversion_rate', conv[0] ?? 0, conv.slice(1), { minBaseline: 0.5, onlyDirection: 'drop' }),
		detectRobustAnomaly('rage_clicks', rage[0] ?? 0, rage.slice(1), { minBaseline: 10, onlyDirection: 'spike' }),
		detectRobustAnomaly('ai_cogs', aiCogs[0] ?? 0, aiCogs.slice(1), { minBaseline: 500_000, onlyDirection: 'spike' }),
	].filter((x): x is DetectedAnomaly => x !== null);

	if (!candidates.length) return 0;

	const movers = (moverRes?.results ?? []) as Array<{ source: string; cur_v: number; base_v: number }>;
	const topMover = movers[0];
	const moverNote = topMover
		? ` Biggest channel shift: ${topMover.source} (${Math.round(topMover.cur_v)} vs ${Math.round(topMover.base_v)}/day baseline).`
		: '';
	const dayKey = new Date(now * 1000).toISOString().slice(0, 10);

	let created = 0;
	for (const a of candidates) {
		const id = `anom:${siteId}:${a.metric}:${dayKey}`;
		let estImpact = 0;
		if (a.metric === 'net_revenue') estImpact = Math.round(a.observed - a.baseline);
		else if (a.metric === 'conversion_rate') estImpact = Math.round(((a.observed - a.baseline) / 100) * curVis * avgOrderNet);
		else if (a.metric === 'ai_cogs') estImpact = -Math.round((a.observed - a.baseline) / 10_000);
		const pct = a.baseline > 0 ? Math.round(((a.observed - a.baseline) / a.baseline) * 100) : 0;
		const metricLabel = a.metric.replace('_', ' ');
		const fmtVal = (val: number) =>
			a.metric === 'net_revenue'
				? formatMoney(Math.round(val), currency, 2)
				: a.metric === 'ai_cogs'
					? formatMoney(Math.round(val / 10_000), 'USD', 2)
					: a.metric === 'conversion_rate'
						? `${val.toFixed(2)}%`
						: String(Math.round(val));
		const diagnosis = `24h ${metricLabel} ${a.direction}ped ${Math.abs(pct)}% (${fmtVal(a.observed)} vs ${fmtVal(a.baseline)} baseline${baselineNote}; z=${a.zScore}).${moverNote}`;

		const res = await db.prepare(
			'INSERT INTO anomaly_incidents (id, site_id, metric, direction, severity, window_start, window_end, baseline_value, observed_value, z_score, est_impact_cents, diagnosis, evidence_json, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
		).bind(id, siteId, a.metric, a.direction, a.severity, windowStart, windowEnd, a.baseline, a.observed, a.zScore, estImpact, diagnosis, JSON.stringify({ movers, baselineKind: useWeekdayRollups ? 'weekday_rollup' : 'rolling_24h' }), 'open').run();
		if (res.meta.changes) {
			created++;
			await dispatchAnomalyAlert({ ...env, DB: db }, siteId, {
				id,
				domain: site.domain,
				currency,
				metric: a.metric,
				direction: a.direction,
				severity: a.severity,
				baselineValue: a.baseline,
				observedValue: a.observed,
				estImpactCents: estImpact,
				diagnosis,
			}, fetchImpl).catch(() => {});
		}
	}
	return created;
}

/** Sweeps sites in a database for anomalies (called by scheduled cron), paginating past 100 sites. */
export async function runAnomalySweep(
	env: Bindings,
	db: D1Database = env.DB,
	now = Math.floor(Date.now() / 1000),
	fetchImpl: typeof fetch = fetch,
	allowedSiteIds?: ReadonlySet<string>,
): Promise<number> {
	let total = 0;
	let after = '';
	for (;;) {
		const { results } = await db.prepare('SELECT site_id FROM sites WHERE site_id > ? ORDER BY site_id LIMIT 100')
			.bind(after).all<{ site_id: string }>();
		if (!results.length) break;
		for (const row of results) {
			if (allowedSiteIds && !allowedSiteIds.has(row.site_id)) continue;
			total += await evaluateSiteAnomalies(env, db, row.site_id, now, fetchImpl).catch(() => 0);
		}
		if (results.length < 100) break;
		after = results.at(-1)!.site_id;
	}
	return total;
}
