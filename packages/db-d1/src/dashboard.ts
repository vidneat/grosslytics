import { minorFxRates, reportingCurrency } from '@grosslytics/shared/money';
import { classifySourceCategory, dateRangeToTimestamps, tzOffsetSec, AI_SOURCES, SEARCH_SOURCES, SOCIAL_SOURCES } from '@grosslytics/shared/attribution';
import type { AttributionModel, ChannelStats } from '@grosslytics/shared/types';
import { allocateAdSpend } from './ad-spend.js';
import { DEFAULT_FUNNEL_STEPS, formatDuration, MAX_FUNNEL_STEPS, sourceIcon } from '@grosslytics/shared/dashboard';
import type { DashboardData, DashCustomRange, DashFilter, DashMode, DashModel, DashRange, DashRow, DashSale, DashSource, FunnelStep } from '@grosslytics/shared/dashboard';

export interface DashboardQuery {
	range: DashRange;
	/** Required when range is 'custom' */
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
	filters: DashFilter[];
	/** Unix seconds; defaults to now (tests pin it) */
	now?: number;
}

const matchSourceSql = (source: string, names: readonly string[]) =>
	names.map((name) => `(lower(${source}) = '${name}' OR lower(${source}) LIKE '${name}.%' OR lower(${source}) LIKE '%.${name}.%')`).join(' OR ');
// Historical events without stored dimensions use the same source-only fallback as ingestion.
const sourceCategory = (source: string) => `CASE
 WHEN lower(${source}) LIKE '%(ai)%' OR ${matchSourceSql(source, AI_SOURCES)} THEN 'AI Search'
 WHEN lower(${source}) LIKE '%ai_crawl%' THEN 'AI Crawler'
 WHEN lower(${source}) LIKE '%(in-app)%' OR ${matchSourceSql(source, SOCIAL_SOURCES)} THEN 'Social (Organic)'
 WHEN lower(${source}) = 'direct' OR lower(${source}) LIKE 'direct %' THEN 'Direct'
 WHEN ${matchSourceSql(source, SEARCH_SOURCES)} THEN 'Organic Search'
 ELSE 'Referral' END`;
const eventCategory = (alias: string) => `COALESCE(CASE WHEN json_valid(${alias}.meta_json) THEN json_extract(${alias}.meta_json, '$._grosslytics.category') END, ${sourceCategory(`${alias}.source`)})`;
const touchCategory = (touch: 'first' | 'last') => `COALESCE((SELECT ${eventCategory('a')} FROM events a WHERE a.site_id = p.site_id AND a.visitor_id = p.visitor_id AND a.source = p.${touch}_touch_source AND a.created_at <= p.created_at ORDER BY a.created_at ${touch === 'first' ? 'ASC' : 'DESC'}, a.id ${touch === 'first' ? 'ASC' : 'DESC'} LIMIT 1), ${sourceCategory(`p.${touch}_touch_source`)})`;

/**
 * `sales` counts first purchases only (renewals are revenue, not new customers).
 * Every statement starts with these CTEs and binds the same 12 parameters:
 * ?1 site, ?2 start, ?3 end (exclusive), ?4-?7 source/page/country/device filters (NULL = off),
 * ?8/?9 first/last-touch weights, ?10 bucket step, ?11 FX minor-unit multipliers JSON, ?12 site UTC offset in seconds.
 * A filter narrows the visitor set (fv); payments count when their buyer is in that set.
 */
// shortcut: query-time FX uses latest stored/default rates instead of purchase-date rates; store per-payment fx_rate if audit-grade historical FX is needed.
const CTE = `WITH
w AS (SELECT ?8 AS wf, ?9 AS wl, ?10 AS step, CAST(?12 AS INTEGER) AS off), -- D1 binds JS numbers as REAL: cast bucket math back to integers
fx AS (SELECT key AS cur, CAST(value AS REAL) AS rate FROM json_each(?11)),
fv AS (
	SELECT DISTINCT visitor_id FROM events
	WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND event_type != 'ai_crawl'
	AND (?4 IS NULL OR visitor_id IN (SELECT visitor_id FROM events WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND source = ?4))
	AND (?5 IS NULL OR visitor_id IN (SELECT visitor_id FROM events WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND event_type = 'pageview' AND event_name = ?5))
	AND (?6 IS NULL OR visitor_id IN (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND country = ?6))
	AND (?7 IS NULL OR visitor_id IN (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND lower(device_type) = lower(?7)))
),
ev AS (SELECT e.*, ${eventCategory('e')} AS category FROM events e WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND event_type != 'ai_crawl'
	AND ((?4 IS NULL AND ?5 IS NULL AND ?6 IS NULL AND ?7 IS NULL) OR visitor_id IN fv)), -- unfiltered, every event's visitor is in fv already: skip building it
vv AS (SELECT * FROM visitors WHERE site_id = ?1 AND visitor_id IN fv),
pay AS (
	SELECT p.*,
		CAST(ROUND(p.reported_gross * fx.rate) AS INTEGER) AS fx_gross,
		CAST(ROUND(p.reported_fee * fx.rate) AS INTEGER) AS fx_fee,
		p.reported_status = 'succeeded' AND p.is_renewal = 0 AS is_sale
	FROM reported_payments p JOIN fx ON fx.cur = upper(p.currency)
	WHERE p.site_id = ?1 AND (p.reported_status = 'succeeded' OR (p.reported_status = 'refunded' AND p.reported_fee != 0))
		AND p.created_at >= ?2 AND p.created_at < ?3
		AND ((?4 IS NULL AND ?5 IS NULL AND ?6 IS NULL AND ?7 IS NULL) OR p.visitor_id IN fv)
)
`;

/** Traffic rows and revenue rows for one visitor-level column, merged by key. */
const byVisitorColumn = (col: string) => {
	const fallback = col === 'country' ? 'XX' : col === 'device_type' ? 'unknown' : '(not set)';
	const key = (alias: string) => `COALESCE(NULLIF(${alias}.${col}, ''), '${fallback}')`;
	return `${CTE}
SELECT k, SUM(v) AS v, SUM(g) AS g, SUM(f) AS f, SUM(s) AS s, MAX(x) AS x FROM (
	SELECT ${key('vv')} AS k, COUNT(*) AS v, 0 AS g, 0 AS f, 0 AS s, MAX(country) AS x FROM vv GROUP BY k
	UNION ALL
	SELECT ${key('v')}, 0, SUM(p.fx_gross), SUM(p.fx_fee), SUM(p.is_sale), MAX(v.country)
	FROM pay p LEFT JOIN visitors v ON v.site_id = p.site_id AND v.visitor_id = p.visitor_id GROUP BY ${key('v')}
) GROUP BY k ORDER BY v DESC LIMIT 50`;
};

const SQL = {
	totals: `${CTE} SELECT (SELECT COUNT(*) FROM fv) AS v, (SELECT COALESCE(SUM(fx_gross), 0) FROM pay) AS g, (SELECT COALESCE(SUM(fx_fee), 0) FROM pay) AS f, (SELECT COUNT(*) FROM pay WHERE is_sale) AS s, (SELECT COUNT(*) FROM pay WHERE fee_source = 'estimated') AS estimated, (SELECT COUNT(*) FROM pay WHERE fee_source = 'unknown') AS unknown`,
	seriesVisitors: `${CTE} SELECT CAST((created_at - ?2) / (SELECT step FROM w) AS INTEGER) AS b, COUNT(DISTINCT visitor_id) AS v FROM ev GROUP BY b`,
	seriesRevenue: `${CTE} SELECT CAST((created_at - ?2) / (SELECT step FROM w) AS INTEGER) AS b, SUM(fx_gross) AS g, SUM(fx_fee) AS f, SUM(is_sale) AS s FROM pay GROUP BY b`,
	// One row per visit: a bounce saw a single page and reached no goal; time is active reading time (the tracker's leave events)
	sessions: `${CTE} SELECT COUNT(*) AS n, COALESCE(SUM(pv <= 1 AND g = 0), 0) AS b, COALESCE(AVG(t), 0) AS t FROM (
		SELECT SUM(event_type = 'pageview') AS pv, SUM(event_type = 'goal') AS g, SUM(duration_sec) AS t FROM ev GROUP BY visitor_id, session_id)`,
	sourceTraffic: `${CTE} SELECT source AS k, COUNT(DISTINCT visitor_id) AS v, COUNT(DISTINCT json_array(visitor_id, session_id)) AS ses,
	 SUM(event_type = 'pageview') AS pv, SUM(duration_sec) AS rd, AVG(CASE WHEN event_type = 'leave' THEN scroll_depth END) AS sc,
	 CASE WHEN COUNT(DISTINCT category) = 1 THEN MIN(category) ELSE 'Mixed' END AS cat FROM ev GROUP BY source`,
	categoryTraffic: `${CTE} SELECT category AS k, COUNT(DISTINCT visitor_id) AS v FROM ev GROUP BY category`,
	// Keep category credit separate when the same source has both paid and organic visits.
	sourceRevenue: `${CTE} SELECT k, cat, SUM(wt * g) AS g, SUM(wt * f) AS f, SUM(wt * n) AS s FROM (
		SELECT first_touch_source AS k, ${touchCategory('first')} AS cat, (SELECT wf FROM w) AS wt, fx_gross AS g, fx_fee AS f, is_sale AS n FROM pay p
		UNION ALL
		SELECT last_touch_source, ${touchCategory('last')}, (SELECT wl FROM w), fx_gross, fx_fee, is_sale FROM pay p
	) WHERE wt > 0 GROUP BY k, cat`,
	// Page revenue = money from buyers who viewed the page (pages overlap, so rows don't sum to the total)
	pages: `${CTE}
	SELECT pv.k, pv.v, COALESCE(r.g, 0) AS g, COALESCE(r.f, 0) AS f, COALESCE(r.s, 0) AS s, rd.x
	FROM (SELECT event_name AS k, COUNT(DISTINCT visitor_id) AS v FROM ev WHERE event_type = 'pageview' GROUP BY event_name) pv
	LEFT JOIN (
		-- each payment once per page its buyer viewed; walks idx_events_visitor_journey from the (few) buyers
		SELECT k, SUM(g) AS g, SUM(f) AS f, SUM(s) AS s FROM (
			SELECT DISTINCT p.payment_id, e.event_name AS k, p.fx_gross AS g, p.fx_fee AS f, p.is_sale AS s
			FROM pay p JOIN events e ON e.site_id = ?1 AND e.visitor_id = p.visitor_id AND e.created_at >= ?2 AND e.created_at < ?3 AND e.event_type = 'pageview'
		) GROUP BY k
	) r ON r.k = pv.k
	LEFT JOIN (SELECT k, AVG(t) AS x FROM (SELECT session_id, event_name AS k, SUM(duration_sec) AS t FROM ev WHERE event_type = 'leave' GROUP BY visitor_id, session_id, event_name) WHERE t > 0 GROUP BY k) rd ON rd.k = pv.k
	ORDER BY pv.v DESC LIMIT 50`,
	// One entry per visitor in the period; untracked buyers remain visible so money reconciles.
	// No join against `entries`: SQLite scans an unindexed CTE once per row, which made this query quadratic (26s of a 27s year view).
	// Traffic is counted straight off it, and each buyer's entry page is looked up through idx_events_visitor_journey.
	entry: `${CTE}, entries AS (SELECT visitor_id, k FROM (
		SELECT visitor_id, event_name AS k, ROW_NUMBER() OVER (PARTITION BY visitor_id ORDER BY created_at, id) AS rn FROM ev WHERE event_type = 'pageview'
	) WHERE rn = 1)
	SELECT k, SUM(v) AS v, SUM(g) AS g, SUM(f) AS f, SUM(s) AS s FROM (
		SELECT k, COUNT(*) AS v, 0 AS g, 0 AS f, 0 AS s FROM entries GROUP BY k
		UNION ALL
		SELECT '(not tracked)', (SELECT COUNT(*) FROM fv) - (SELECT COUNT(*) FROM entries), 0, 0, 0 WHERE (SELECT COUNT(*) FROM fv) > (SELECT COUNT(*) FROM entries)
		UNION ALL
		SELECT COALESCE(k, '(not tracked)'), 0, SUM(g), SUM(f), SUM(s) FROM (
			SELECT (SELECT e.event_name FROM events e WHERE e.site_id = ?1 AND e.visitor_id = p.visitor_id AND e.created_at >= ?2 AND e.created_at < ?3 AND e.event_type = 'pageview' ORDER BY e.created_at, e.id LIMIT 1) AS k,
			p.fx_gross AS g, p.fx_fee AS f, p.is_sale AS s FROM pay p
		) GROUP BY 1
	) GROUP BY k ORDER BY v DESC LIMIT 50`,
	exit: `${CTE} SELECT k, COUNT(DISTINCT visitor_id) AS v, 0 AS g, 0 AS f, 0 AS s FROM (
		SELECT visitor_id, event_name AS k, ROW_NUMBER() OVER (PARTITION BY visitor_id, session_id ORDER BY created_at DESC, id DESC) AS rn FROM ev WHERE event_type IN ('pageview', 'leave')
	) WHERE rn = 1 GROUP BY k ORDER BY v DESC LIMIT 50`,
	countries: byVisitorColumn('country'),
	cities: byVisitorColumn('city'),
	devices: byVisitorColumn('device_type'),
	browsers: byVisitorColumn('browser'),
	oses: byVisitorColumn('os'),
	campaignsFirst: byVisitorColumn('first_utm_campaign'),
	campaignsLast: byVisitorColumn('last_utm_campaign'),
	behaviour: `${CTE} SELECT (vv.visitor_id IN (SELECT visitor_id FROM pay WHERE reported_status = 'succeeded')) AS buyer, COUNT(*) AS n,
		AVG(vv.total_active_read_sec) AS rd, AVG(vv.max_scroll_pct) AS sc,
		AVG(COALESCE(a.pv, 0) * 1.0 / MAX(1, COALESCE(a.ses, 1))) AS ppv, AVG(COALESCE(a.pricing, 0)) AS pr
		FROM vv LEFT JOIN (
			SELECT visitor_id, SUM(event_type = 'pageview') AS pv, COUNT(DISTINCT session_id) AS ses,
			MAX(event_type = 'pageview' AND event_name LIKE ?13 ESCAPE '\\') AS pricing FROM ev GROUP BY visitor_id
		) a ON a.visitor_id = vv.visitor_id GROUP BY buyer`,
	heat: `${CTE} SELECT (CAST(strftime('%w', created_at + (SELECT off FROM w), 'unixepoch') AS INTEGER) + 6) % 7 AS d, CAST(strftime('%H', created_at + (SELECT off FROM w), 'unixepoch') AS INTEGER) AS h, COUNT(*) AS s FROM pay WHERE is_sale GROUP BY d, h`,
	heatRefunds: `${CTE}, refunds AS (
		SELECT p.visitor_id, r.refunded_at AS at
		FROM payment_refunds r JOIN payment_records p ON p.site_id = r.site_id AND p.gateway = r.gateway AND p.payment_id = r.payment_id
		WHERE r.site_id = ?1 AND upper(p.currency) IN (SELECT cur FROM fx) AND json_extract((SELECT details FROM reported_payments WHERE site_id = r.site_id AND gateway = r.gateway AND payment_id = r.payment_id), '$.refunds') IS NULL
		UNION ALL
		SELECT p.visitor_id, x.created_at FROM stripe_activity x
		LEFT JOIN payment_references r ON r.site_id = x.site_id AND r.gateway = 'stripe' AND r.reference_id = x.reference_id
		LEFT JOIN payment_references cr ON cr.site_id = x.site_id AND cr.gateway = 'stripe' AND cr.reference_id = x.charge_id
		JOIN payment_records p ON p.site_id = x.site_id AND p.gateway = 'stripe' AND p.payment_id = COALESCE(r.payment_id, cr.payment_id, x.reference_id)
		WHERE x.site_id = ?1 AND upper(x.currency) IN (SELECT cur FROM fx) AND x.amount_cents > 0 AND x.created_at >= ?2 AND x.created_at < ?3
		AND (x.kind = 'refund' OR (x.kind = 'snapshot' AND NOT EXISTS (
			SELECT 1 FROM stripe_activity y WHERE y.site_id = x.site_id AND y.currency = x.currency AND y.charge_id = x.charge_id AND y.kind = 'refund'
		)))
	)
	SELECT (CAST(strftime('%w', at + (SELECT off FROM w), 'unixepoch') AS INTEGER) + 6) % 7 AS d, CAST(strftime('%H', at + (SELECT off FROM w), 'unixepoch') AS INTEGER) AS h, COUNT(*) AS s
	FROM refunds WHERE at >= ?2 AND at < ?3 AND ((?4 IS NULL AND ?5 IS NULL AND ?6 IS NULL AND ?7 IS NULL) OR visitor_id IN fv) GROUP BY d, h`,
	goals: `${CTE} SELECT event_name AS k, COUNT(DISTINCT visitor_id) AS v, COUNT(*) AS n,
		COUNT(DISTINCT CASE WHEN visitor_id IN (SELECT visitor_id FROM pay WHERE reported_status = 'succeeded') THEN visitor_id END) AS b
		FROM ev WHERE event_type = 'goal' GROUP BY event_name ORDER BY v DESC LIMIT 20`,
	timeToConvert: `${CTE} SELECT CASE WHEN time_to_convert_hours < 24 THEN 0 WHEN time_to_convert_hours < 96 THEN 1 WHEN time_to_convert_hours < 192 THEN 2 WHEN time_to_convert_hours < 744 THEN 3 ELSE 4 END AS b, COUNT(*) AS s FROM pay WHERE is_sale GROUP BY b`,
	// Lifetime value is all-time by design: a range would cut renewals off
	ltv: `${CTE} SELECT p.first_touch_source AS k, SUM(CAST(ROUND(p.reported_net * fx.rate) AS INTEGER)) AS net, COUNT(DISTINCT CASE WHEN p.reported_status = 'succeeded' THEN COALESCE(p.customer_email_hash, p.visitor_id, p.payment_id) END) AS c
		FROM reported_payments p JOIN fx ON fx.cur = upper(p.currency) WHERE p.site_id = ?1 AND (p.reported_status = 'succeeded' OR (p.reported_status = 'refunded' AND p.reported_fee != 0)) GROUP BY p.first_touch_source HAVING c > 0 ORDER BY net * 1.0 / c DESC LIMIT 6`,
	// Keep the original payment amount in the sale details alongside the refund and effective fee.
	sales: `${CTE} SELECT p.payment_id, p.customer_email_masked, p.plan_name, upper(p.currency) AS orig_currency, p.gross_amount_cents AS orig_gross,
		CAST(ROUND(p.gross_amount_cents * fx.rate) AS INTEGER) AS gross_amount_cents,
		CAST(ROUND(p.reported_gross * fx.rate) AS INTEGER) AS reported_gross,
		CAST(ROUND(p.reported_fee * fx.rate) AS INTEGER) AS reported_fee,
		CAST(ROUND(p.charged_cents * fx.rate) AS INTEGER) AS charged_cents,
		CAST(ROUND(p.refunded_cents * fx.rate) AS INTEGER) AS refunded_cents,
		p.fee_source, p.attribution_reason, p.gateway, p.country, p.city, p.created_at, p.first_touch_source, p.last_touch_source, p.visitor_id, p.time_to_convert_hours, p.is_renewal, p.reported_status AS status
		FROM reported_payments p JOIN fx ON fx.cur = upper(p.currency) WHERE p.site_id = ?1 AND p.reported_status IN ('succeeded', 'refunded') AND p.created_at >= ?2 AND p.created_at < ?3
		AND ((?4 IS NULL AND ?5 IS NULL AND ?6 IS NULL AND ?7 IS NULL) OR p.visitor_id IN fv) ORDER BY p.created_at DESC LIMIT 8`,
	adSpend: `${CTE} SELECT source AS k, spend_date AS d, SUM(amount_cents) AS a FROM ad_spend WHERE site_id = ?1 AND spend_date >= date(?2 + (SELECT off FROM w), 'unixepoch') AND spend_date <= date(?3 - 1 + (SELECT off FROM w), 'unixepoch') GROUP BY source, spend_date`,
	annotations: `${CTE} SELECT id, at, label FROM annotations WHERE site_id = ?1 AND at >= ?2 AND at < ?3 ORDER BY at`,
} as const;

type Q = keyof typeof SQL;
type Rec = Record<string, any>;

function buildSources(trafficRows: Rec[], revenueRows: Rec[], adBySource: Map<string, number>, mode: DashMode): DashSource[] {
	const traffic = new Map(trafficRows.map((x) => [String(x.k), x]));
	const revenue = new Map<string, { gross: number; fee: number; sales: number; categories: Set<string> }>();
	for (const x of revenueRows) {
		const value = revenue.get(x.k) ?? { gross: 0, fee: 0, sales: 0, categories: new Set<string>() };
		value.gross += x.g;
		value.fee += x.f;
		value.sales += x.s;
		value.categories.add(x.cat);
		revenue.set(x.k, value);
	}
	return [...new Set([...traffic.keys(), ...revenue.keys(), ...adBySource.keys()])].map((key) => {
		const r = revenue.get(key);
		const gross = r?.gross ?? 0;
		const fee = r?.fee ?? 0;
		const ad = adBySource.get(key) ?? 0;
		const cat = traffic.get(key)?.cat ?? (r?.categories.size === 1 ? [...r.categories][0]! : r ? 'Mixed' : classifySourceCategory(key));
		return { key, label: key, cat, note: cat, icon: sourceIcon(key), visitors: traffic.get(key)?.v ?? 0, sales: r?.sales ?? 0,
			gross, fee, ad, revenue: mode === 'gross' ? gross : gross - fee - (mode === 'profit' ? ad : 0) };
	});
}

/** Stored USD exchange-rate overrides from `fx_rates` (empty if none synced yet). */
export async function loadUsdRates(db: D1Database): Promise<Record<string, number>> {
	const { results } = await db.prepare('SELECT currency, usd_rate FROM fx_rates').all<{ currency: string; usd_rate: number }>().catch(() => ({ results: [] }));
	return Object.fromEntries(results.map((r) => [r.currency.toUpperCase(), r.usd_rate]));
}

export function parseFunnelSteps(raw: string | null | undefined): FunnelStep[] {
	if (!raw) return [...DEFAULT_FUNNEL_STEPS];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed) || parsed.length < 2 || parsed.length > MAX_FUNNEL_STEPS) return [...DEFAULT_FUNNEL_STEPS];
		const valid = parsed.every(
			(s) => s && typeof s.label === 'string' && s.label.trim().length > 0
				&& ['visit', 'page', 'goal', 'payment'].includes(s.kind)
				&& (s.match === undefined || typeof s.match === 'string'),
		);
		return valid ? parsed : [...DEFAULT_FUNNEL_STEPS];
	} catch {
		return [...DEFAULT_FUNNEL_STEPS];
	}
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

/** Sequential funnel SQL appended to `CTE`, binding step match params starting at ?13. */
function buildFunnelQuery(steps: readonly FunnelStep[]): { sql: string; extra: string[] } {
	const extra: string[] = [];
	const ctes: string[] = [];
	const cols: string[] = [];
	steps.forEach((step, i) => {
		const prev = i > 0 ? ` JOIN fs${i - 1} p ON p.vid = c.vid AND c.at >= p.at` : '';
		let src: string;
		if (step.kind === 'visit') {
			src = 'SELECT visitor_id AS vid, created_at AS at FROM ev';
		} else if (step.kind === 'page') {
			const idx = 13 + extra.length;
			extra.push(`${escapeLike(step.match || '/')}%`);
			src = `SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'pageview' AND event_name LIKE ?${idx} ESCAPE '\\'`;
		} else if (step.kind === 'goal') {
			if (step.match) {
				const idx = 13 + extra.length;
				extra.push(step.match);
				src = `SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'goal' AND event_name = ?${idx}`;
			} else {
				src = "SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'goal'";
			}
		} else {
			src = i === 0
				? 'SELECT COALESCE(visitor_id, payment_id) AS vid, created_at AS at FROM pay WHERE is_sale'
				: 'SELECT visitor_id AS vid, created_at AS at FROM pay WHERE is_sale AND visitor_id IS NOT NULL';
		}
		ctes.push(`fs${i} AS (SELECT c.vid, MIN(c.at) AS at FROM (${src}) c${prev} GROUP BY c.vid)`);
		cols.push(`(SELECT COUNT(*) FROM fs${i}) AS s${i}`);
	});
	return { sql: `${CTE}, ${ctes.join(', ')} SELECT ${cols.join(', ')}`, extra };
}

/** Channel API/MCP share dashboard math.
 * ponytail: raw distinct counts until mergeable unique rollups are justified by measured query cost.
 */
/** A preset range on the site's local calendar, for the channel API and MCP. */
export async function siteRange(db: D1Database, siteId: string, range: DashRange, now = Math.floor(Date.now() / 1000), custom?: DashCustomRange) {
	const site = await db.prepare('SELECT timezone FROM sites WHERE site_id = ?').bind(siteId).first<{ timezone: string | null }>();
	return dateRangeToTimestamps(range, now, tzOffsetSec(site?.timezone || 'UTC', now), custom);
}

export async function queryChannelStats(db: D1Database, siteId: string, start: number, end: number, model: AttributionModel): Promise<ChannelStats[]> {
	const [site, usdRates] = await Promise.all([
		db.prepare('SELECT currency, timezone FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string; timezone: string | null }>(),
		loadUsdRates(db),
	]);
	const currency = reportingCurrency(site?.currency ?? 'USD');
	const fxJson = JSON.stringify(minorFxRates(currency, usdRates));
	const off = tzOffsetSec(site?.timezone || 'UTC', end);
	const [first, last] = model === 'first' ? [1, 0] : model === 'last' ? [0, 1] : [0.5, 0.5];
	const params = [siteId, start, end, null, null, null, null, first, last, 86400, fxJson, off];
	const [traffic, revenue, spend] = await db.batch<Rec>(['sourceTraffic', 'sourceRevenue', 'adSpend'].map((name) => db.prepare(SQL[name as Q]).bind(...params)));
	const ad = allocateAdSpend(spend!.results as Array<{ k: string; d: string; a: number }>, start, end, 86400, off);
	const trafficBySource = new Map(traffic!.results.map((row) => [row.k, row]));
	return buildSources(traffic!.results, revenue!.results, ad.bySource, 'net').map((source) => {
		const t = trafficBySource.get(source.key);
		return { source: source.key, currency, category: source.cat as ChannelStats['category'], visitors: source.visitors,
			sessions: t?.ses ?? 0, pageviews: t?.pv ?? 0, avgReadSec: t?.pv ? Math.round(t.rd / t.pv) : 0, avgScrollPct: Math.round(t?.sc ?? 0),
			grossRevenueCents: source.gross, feesCents: source.fee, netRevenueCents: source.revenue, adSpendCents: source.ad,
			trueProfitCents: source.revenue - source.ad, conversions: source.sales,
			rpvCents: source.visitors ? Math.round(source.revenue / source.visitors) : 0 };
	});
}

const COUNTRY_NAMES = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;
const countryName = (cc: string) => {
	if (!/^[A-Z]{2}$/.test(cc) || cc === 'XX') return 'Unknown';
	try {
		return COUNTRY_NAMES?.of(cc) ?? cc;
	} catch {
		return cc;
	}
};
export const flagOf = (cc: string) =>
	/^[A-Z]{2}$/.test(cc) && cc !== 'XX' ? cc.replace(/./g, (c) => String.fromCodePoint(0x1f1a5 + c.charCodeAt(0))) : '';
const BROWSER_ICON: Record<string, string> = { Chrome: 'google.com', Safari: 'apple.com', Firefox: 'mozilla.org', Edge: 'microsoft.com', Opera: 'opera.com', Arc: 'arc.net' };
const OS_ICON: Record<string, string> = { macOS: 'apple.com', iOS: 'apple.com', Windows: 'microsoft.com', Android: 'android.com', Linux: 'kernel.org' };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Builds dashboard panels in one D1 batch, after reading site currency and funnel settings. */
export async function queryDashboard(db: D1Database, siteId: string, q: DashboardQuery): Promise<DashboardData> {
	const [site, funnelRow, usdRates] = await Promise.all([
		db.prepare('SELECT currency, timezone FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string; timezone: string | null }>(),
		db.prepare('SELECT steps_json FROM site_funnels WHERE site_id = ?').bind(siteId).first<{ steps_json: string }>().catch(() => null),
		loadUsdRates(db),
	]);
	const currency = reportingCurrency(site?.currency ?? 'USD');
	const fxJson = JSON.stringify(minorFxRates(currency, usdRates));
	const timezone = site?.timezone || 'UTC';
	const funnelSteps = parseFunnelSteps(funnelRow?.steps_json);
	const keyPage = funnelSteps.find((s) => s.kind === 'page' && s.match)?.match || '/pricing';
	const funnelQ = buildFunnelQuery(funnelSteps);
	const now = q.now ?? Math.floor(Date.now() / 1000);
	const off = tzOffsetSec(timezone, now);
	const { results: excluded } = await db
		.prepare('SELECT DISTINCT upper(currency) AS currency FROM payment_records WHERE site_id = ? AND upper(currency) NOT IN (SELECT key FROM json_each(?)) ORDER BY currency')
		.bind(siteId, fxJson)
		.all<{ currency: string }>();
	const { n, step, start, end } = dateRangeToTimestamps(q.range, now, off, q.custom);
	const prevStart = start - n * step;

	const f = (dim: DashFilter['dim']) => q.filters.find((x) => x.dim === dim)?.value ?? null;
	const [wf, wl] = q.model === 'first' ? [1, 0] : q.model === 'last' ? [0, 1] : [0.5, 0.5];
	const params = (s: number, e: number) => [siteId, s, e, f('source'), f('page'), f('country'), f('device'), wf, wl, step, fxJson, off];

	const names = Object.keys(SQL) as Q[];
	const stmts = names.map((k) => db.prepare(SQL[k]).bind(...params(start, end), ...(k === 'behaviour' ? [`${escapeLike(keyPage)}%`] : [])));
	stmts.push(db.prepare(funnelQ.sql).bind(...params(start, end), ...funnelQ.extra));
	for (const k of ['totals', 'seriesVisitors', 'seriesRevenue', 'adSpend', 'sessions'] as const) stmts.push(db.prepare(SQL[k]).bind(...params(prevStart, start)));
	const results = await db.batch<Rec>(stmts);
	const r = Object.fromEntries(names.map((k, i) => [k, results[i]!.results])) as Record<Q, Rec[]>;
	const fu = results[names.length]!.results[0] ?? {};
	const [prevTotals, prevVisitors, prevRevenue, prevAd, prevSessions] = results.slice(names.length + 1).map((x) => x.results);

	// Ad spend: by source and by day. Only a source filter can scope it; other filters can't split ad spend.
	const adSpendAvailable = !q.filters.some((filter) => filter.dim !== 'source');
	const sourceFilter = f('source');
	const scopedSpend = (rows: Rec[]) => (adSpendAvailable ? rows.filter((a) => !sourceFilter || a.k === sourceFilter) : []) as Array<{ k: string; d: string; a: number }>;
	const ad = allocateAdSpend(scopedSpend(r.adSpend), start, end, step, off);
	const prevSpend = allocateAdSpend(scopedSpend(prevAd ?? []), prevStart, start, step, off);
	const adTotal = ad.total;
	const prevAdTotal = prevSpend.total;

	const money = (g: number, fee: number, ad = 0) => (q.mode === 'gross' ? g : q.mode === 'net' ? g - fee : g - fee - ad);
	const row = (x: Rec, extra: Partial<DashRow> = {}): DashRow => ({
		key: String(x.k),
		label: String(x.k),
		visitors: Number(x.v ?? 0),
		revenue: money(Number(x.g ?? 0), Number(x.f ?? 0)),
		sales: Number(x.s ?? 0),
		...extra,
	});

	const sources = buildSources(r.sourceTraffic, r.sourceRevenue, ad.bySource, q.mode);
	const groupMap = new Map<string, DashRow>(r.categoryTraffic.map((x) => [x.k, { key: x.k, label: x.k, visitors: x.v, revenue: 0, sales: 0 }]));
	for (const x of r.sourceRevenue) {
		const g = groupMap.get(x.cat) ?? { key: x.cat, label: x.cat, visitors: 0, revenue: 0, sales: 0 };
		g.revenue += money(x.g, x.f);
		g.sales += x.s;
		groupMap.set(x.cat, g);
	}
	// Spend is entered by source, not category; don't guess how a mixed source's costs split.
	if (q.mode === 'profit' && adTotal) groupMap.set('Ad spend', { key: 'Ad spend', label: 'Ad spend (not split by channel)', visitors: 0, revenue: -adTotal, sales: 0 });

	const t = r.totals[0] ?? {};
	const pt = prevTotals?.[0] ?? {};
	const visits = (rows: Rec[] | undefined) => {
		const x = rows?.[0] ?? {};
		return { bounce: x.n ? Number(x.b) / Number(x.n) : 0, sessionSec: Math.round(Number(x.t ?? 0)) };
	};
	const totals = { visitors: Number(t.v ?? 0), gross: Number(t.g ?? 0), fee: Number(t.f ?? 0), ad: adTotal, revenue: 0, sales: Number(t.s ?? 0), ...visits(r.sessions) };
	totals.revenue = money(totals.gross, totals.fee, adTotal);

	const fill = (rows: Rec[] | undefined, pick: (x: Rec, b: number) => number) => {
		const out = new Array<number>(n).fill(0);
		for (const x of rows ?? []) if (x.b >= 0 && x.b < n) out[x.b] = pick(x, x.b);
		return out;
	};
	const revenueSeries = (rows: Rec[] | undefined, spend: number[]) => {
		const gross = fill(rows, (x) => x.g);
		const fees = fill(rows, (x) => x.f);
		return gross.map((g, b) => money(g, fees[b]!, spend[b]));
	};

	// Readable Direct: what other tools lump into "Direct"
	const directish = sources.filter((s) => /\(in-app\)$/.test(s.key) || /^direct/i.test(s.key));
	const directTotal = directish.reduce((a, s) => a + s.visitors, 0) || 1;

	const beh = new Map(r.behaviour.map((x) => [Number(x.buyer), x]));
	const b1 = beh.get(1);
	const b0 = beh.get(0);
	const pct = (x?: number) => (x == null ? '–' : `${Math.round(x)}%`);
	const fmt = (x: Rec | undefined, fn: (x: Rec) => string) => (x ? fn(x) : '–');

	const ttc = new Array<number>(5).fill(0);
	for (const x of r.timeToConvert) ttc[x.b] = x.s;
	const ttcSum = ttc.reduce((a, b) => a + b, 0) || 1;

	const grid = (rows: Rec[]) => {
		const g = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
		for (const x of rows) g[x.d]![x.h] = x.s;
		return g;
	};
	const heat = grid(r.heat);
	const heatRefunds = grid(r.heatRefunds);

	const geo = (x: Rec) => row(x, { label: countryName(String(x.k)), icon: flagOf(String(x.k)) });

	return {
		live: true,
		currency,
		timezone,
		excludedCurrencies: excluded.map((row) => row.currency),
		adSpendAvailable,
		totals,
		feeCoverage: { estimated: Number(t.estimated ?? 0), unknown: Number(t.unknown ?? 0) },
		prev: { visitors: Number(pt.v ?? 0), revenue: money(Number(pt.g ?? 0), Number(pt.f ?? 0), prevAdTotal), sales: Number(pt.s ?? 0), ...visits(prevSessions) },
		series: {
			n,
			start,
			step,
			visitors: fill(r.seriesVisitors, (x) => x.v),
			revenue: revenueSeries(r.seriesRevenue, ad.byBucket),
			sales: fill(r.seriesRevenue, (x) => x.s),
			prevVisitors: fill(prevVisitors, (x) => x.v),
			prevRevenue: revenueSeries(prevRevenue, prevSpend.byBucket),
			prevSales: fill(prevRevenue, (x) => x.s),
		},
		sources,
		groups: [...groupMap.values()],
		campaigns: (q.model === 'last' ? r.campaignsLast : r.campaignsFirst).map((x) => row(x)),
		pages: r.pages.map((x) => row(x, x.x ? { note: `${formatDuration(x.x)} read` } : {})),
		entry: r.entry.map((x) => row(x)),
		exit: r.exit.map((x) => row(x)),
		countries: r.countries.map(geo),
		cities: r.cities.map((x) => row(x, { icon: flagOf(String(x.x ?? '')) })),
		devices: r.devices.map((x) => row(x, { label: cap(String(x.k)), key: cap(String(x.k)), icon: `@${String(x.k).toLowerCase()}` })),
		browsers: r.browsers.map((x) => row(x, { icon: BROWSER_ICON[x.k] })),
		oses: r.oses.map((x) => row(x, { icon: OS_ICON[x.k] })),
		behaviour: [
			{ label: 'Time on site', buyers: fmt(b1, (x) => formatDuration(x.rd)), others: fmt(b0, (x) => formatDuration(x.rd)) },
			{ label: 'Pages per visit', buyers: fmt(b1, (x) => x.ppv.toFixed(1)), others: fmt(b0, (x) => x.ppv.toFixed(1)) },
			{ label: 'Scroll depth', buyers: pct(b1?.sc), others: pct(b0?.sc) },
			{ label: `Read ${keyPage}`, buyers: pct(b1 && b1.pr * 100), others: pct(b0 && b0.pr * 100) },
		],
		heat,
		heatRefunds,
		funnel: funnelSteps.map((s, i) => ({ label: s.label, count: Number(fu[`s${i}`] ?? 0) })),
		funnelSteps,
		goals: r.goals.map((x) => ({ key: String(x.k), visitors: Number(x.v), completions: Number(x.n), buyers: Number(x.b) })),
		timeToConvert: ['Same day', '1–3 days', '4–7 days', '8–30 days', '30+ days'].map((label, i) => ({ label, share: ttc[i]! / ttcSum })),
		ltv: r.ltv.map((x) => ({ key: String(x.k), icon: sourceIcon(String(x.k)), ltv: Math.round(x.net / x.c), customers: Number(x.c) })),
		direct: directish
			.sort((a, b) => b.visitors - a.visitors)
			.slice(0, 6)
			.map((s) => ({ key: s.key, icon: s.icon ?? '', share: s.visitors / directTotal })),
		sales: r.sales.map(
			(x): DashSale => ({
				id: String(x.payment_id),
				currency,
				...(x.orig_currency && String(x.orig_currency) !== currency ? { originalCurrency: String(x.orig_currency), originalGross: Number(x.orig_gross) } : {}),
				email: x.customer_email_masked || 'customer',
				plan: x.plan_name || '',
				gross: Number(x.gross_amount_cents),
				fee: Number(x.reported_fee),
				charged: Number(x.charged_cents),
				refund: Number(x.refunded_cents),
				revenueAfterRefunds: Number(x.reported_gross),
				feeSource: x.fee_source,
				attributionReason: x.attribution_reason ?? undefined,
				gateway: String(x.gateway),
				country: String(x.country ?? ''),
				city: String(x.city ?? ''),
				at: Number(x.created_at),
				first: String(x.first_touch_source),
				last: String(x.last_touch_source),
				visitorId: x.visitor_id ?? undefined,
				hours: Number(x.time_to_convert_hours ?? 0),
				renewal: !!x.is_renewal,
				refunded: x.status === 'refunded',
			}),
		),
		annotations: r.annotations.map((x) => ({ id: Number(x.id), at: Number(x.at), label: String(x.label) })),
	};
}
