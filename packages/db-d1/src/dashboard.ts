import { convertMinor, minorFxRates, reportingCurrency } from '@grosslytics/shared/money';
import { classifySourceCategory, dateRangeToTimestamps, tzOffsetSec, AI_SOURCES, SEARCH_SOURCES, SOCIAL_SOURCES } from '@grosslytics/shared/attribution';
import type { AttributionModel, ChannelStats } from '@grosslytics/shared/types';
import { allocateAdSpend } from './ad-spend.js';
import { DEFAULT_FUNNEL_STEPS, formatDuration, MAX_FUNNEL_STEPS, sourceIcon } from '@grosslytics/shared/dashboard';
import type { DashboardData, DashCustomRange, DashFilter, DashMode, DashModel, DashRange, DashRow, DashSale, DashSource, FunnelStep, NamedFunnel } from '@grosslytics/shared/dashboard';

export interface DashboardQuery {
	range: DashRange;
	/** Required when range is 'custom' */
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
	filters: DashFilter[];
	/** Optional saved funnel ID from site_funnels_v2 */
	funnelId?: string;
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

const eventCategory = (alias: string) =>
	`COALESCE(CASE WHEN json_valid(${alias}.meta_json) THEN json_extract(${alias}.meta_json, '$._grosslytics.category') END, ${sourceCategory(`${alias}.source`)})`;

const touchCategory = (touch: 'first' | 'last') =>
	`COALESCE((SELECT ${eventCategory('a')} FROM events a WHERE a.site_id = p.site_id AND a.visitor_id = p.visitor_id AND a.source = p.${touch}_touch_source AND a.created_at <= p.created_at ORDER BY a.created_at ${touch === 'first' ? 'ASC' : 'DESC'}, a.id ${touch === 'first' ? 'ASC' : 'DESC'} LIMIT 1), ${sourceCategory(`p.${touch}_touch_source`)})`;

const BASE_PARAM_COUNT = 9; // ?1 site, ?2 start, ?3 end, ?4 wf, ?5 wl, ?6 step, ?7 fxJson, ?8 off, ?9 currency

/** Builds parameterized CTEs for any combination of the 12 dashboard dimensions (with optional `!` negation). */
function buildCte(filters: readonly DashFilter[]): { cte: string; filterParams: string[]; nextIdx: number; hasVisitorFilter: boolean } {
	const visitorClauses: string[] = [];
	const paymentClauses: string[] = [];
	const filterParams: string[] = [];
	let idx = BASE_PARAM_COUNT + 1;

	for (const filter of filters) {
		const neg = filter.value.startsWith('!');
		const val = neg ? filter.value.slice(1) : filter.value;
		if (!val) continue;
		const p = `?${idx++}`;
		filterParams.push(val);
		const inOp = neg ? 'NOT IN' : 'IN';
		const eqOp = neg ? '!=' : '=';

		switch (filter.dim) {
			case 'source':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM events WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND source = ${p})`);
				break;
			case 'page':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM events WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND event_type = 'pageview' AND event_name = ${p})`);
				break;
			case 'category':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM events WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND ${eventCategory('events')} = ${p})`);
				break;
			case 'country':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND country = ${p})`);
				break;
			case 'city':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND city = ${p})`);
				break;
			case 'device':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND lower(device_type) = lower(${p}))`);
				break;
			case 'browser':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND browser = ${p})`);
				break;
			case 'os':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND os = ${p})`);
				break;
			case 'campaign':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND (first_utm_campaign = ${p} OR last_utm_campaign = ${p}))`);
				break;
			case 'medium':
				visitorClauses.push(`visitor_id ${inOp} (SELECT visitor_id FROM visitors WHERE site_id = ?1 AND first_utm_medium = ${p})`);
				break;
			case 'gateway':
				paymentClauses.push(`p.gateway ${eqOp} ${p}`);
				break;
			case 'plan':
				paymentClauses.push(`p.plan_name ${eqOp} ${p}`);
				break;
		}
	}

	const hasVisitorFilter = visitorClauses.length > 0;
	const fvExtra = hasVisitorFilter ? ` AND ${visitorClauses.join(' AND ')}` : '';
	const evScope = hasVisitorFilter ? ' AND visitor_id IN fv' : '';
	const payScope = [hasVisitorFilter ? 'p.visitor_id IN fv' : '', ...paymentClauses].filter(Boolean);
	const payExtra = payScope.length ? ` AND ${payScope.join(' AND ')}` : '';

	const cte = `WITH
w AS (SELECT ?4 AS wf, ?5 AS wl, ?6 AS step, CAST(?8 AS INTEGER) AS off),
fx AS (SELECT key AS cur, CAST(value AS REAL) AS rate FROM json_each(?7)),
fv AS (
	SELECT DISTINCT visitor_id FROM events
	WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND event_type NOT IN ('ai_crawl', 'identify')${fvExtra}
),
ev AS (
	SELECT e.*, ${eventCategory('e')} AS category FROM events e
	WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND event_type NOT IN ('ai_crawl', 'identify')${evScope}
),
vv AS (SELECT * FROM visitors WHERE site_id = ?1 AND visitor_id IN fv),
pay AS (
	SELECT p.*,
		CAST(ROUND(p.reported_gross * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS fx_gross,
		CAST(ROUND(p.reported_fee * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS fx_fee,
		p.reported_status = 'succeeded' AND p.is_renewal = 0 AS is_sale
	FROM reported_payments p
	JOIN fx ON fx.cur = upper(p.currency)
	LEFT JOIN payment_fx_rates pf ON pf.site_id = p.site_id AND pf.gateway = p.gateway AND pf.payment_id = p.payment_id
	WHERE p.site_id = ?1 AND (p.reported_status = 'succeeded' OR (p.reported_status = 'refunded' AND p.reported_fee != 0))
		AND p.created_at >= ?2 AND p.created_at < ?3${payExtra}
)`;

	return { cte, filterParams, nextIdx: idx, hasVisitorFilter };
}

/** Traffic rows and revenue rows for one visitor-level column, merged by key. */
const byVisitorColumn = (cte: string, col: string) => {
	const fallback = col === 'country' ? 'XX' : col === 'device_type' ? 'unknown' : '(not set)';
	const key = (alias: string) => `COALESCE(NULLIF(${alias}.${col}, ''), '${fallback}')`;
	return `${cte}
SELECT k, SUM(v) AS v, SUM(g) AS g, SUM(f) AS f, SUM(s) AS s, MAX(x) AS x FROM (
	SELECT ${key('vv')} AS k, COUNT(*) AS v, 0 AS g, 0 AS f, 0 AS s, MAX(country) AS x FROM vv GROUP BY k
	UNION ALL
	SELECT ${key('v')}, 0, SUM(p.fx_gross), SUM(p.fx_fee), SUM(p.is_sale), MAX(v.country)
	FROM pay p LEFT JOIN visitors v ON v.site_id = p.site_id AND v.visitor_id = p.visitor_id GROUP BY ${key('v')}
) GROUP BY k ORDER BY v DESC LIMIT 50`;
};

function buildQueries(cte: string, model: DashModel, hasVisitorFilter: boolean, behaviourParamIdx: number) {
	const sourceRevenue =
		model === 'last_non_direct'
			? `${cte} SELECT k, cat, SUM(fx_gross) AS g, SUM(fx_fee) AS f, SUM(is_sale) AS s FROM (
				SELECT
					COALESCE(
						(SELECT e.source FROM events e WHERE e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.created_at <= p.created_at AND e.event_type NOT IN ('ai_crawl', 'identify') AND lower(e.source) != 'direct' AND lower(e.source) NOT LIKE 'direct %' ORDER BY e.created_at DESC, e.id DESC LIMIT 1),
						p.last_touch_source
					) AS k,
					COALESCE(
						(SELECT ${eventCategory('e')} FROM events e WHERE e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.created_at <= p.created_at AND e.event_type NOT IN ('ai_crawl', 'identify') AND lower(e.source) != 'direct' AND lower(e.source) NOT LIKE 'direct %' ORDER BY e.created_at DESC, e.id DESC LIMIT 1),
						${touchCategory('last')}
					) AS cat,
					p.fx_gross, p.fx_fee, p.is_sale
				FROM pay p
			) GROUP BY k, cat`
			: model === 'time_decay'
				? `${cte} SELECT p.payment_id, p.created_at AS paid_at, p.fx_gross AS g, p.fx_fee AS f, p.is_sale AS s,
					p.first_touch_source AS fallback_k, ${touchCategory('first')} AS fallback_cat,
					e.source AS touch_k, ${eventCategory('e')} AS touch_cat, MAX(e.created_at) AS touch_at
				FROM pay p
				LEFT JOIN events e ON e.site_id = p.site_id AND e.visitor_id = p.visitor_id AND e.created_at <= p.created_at AND e.event_type NOT IN ('ai_crawl', 'identify')
				GROUP BY p.payment_id, e.source, touch_cat`
				: `${cte} SELECT k, cat, SUM(wt * g) AS g, SUM(wt * f) AS f, SUM(wt * n) AS s FROM (
					SELECT first_touch_source AS k, ${touchCategory('first')} AS cat, (SELECT wf FROM w) AS wt, fx_gross AS g, fx_fee AS f, is_sale AS n FROM pay p
					UNION ALL
					SELECT last_touch_source, ${touchCategory('last')}, (SELECT wl FROM w), fx_gross, fx_fee, is_sale FROM pay p
				) WHERE wt > 0 GROUP BY k, cat`;

	const refundVisitorScope = hasVisitorFilter ? ' AND visitor_id IN fv' : '';

	return {
		totals: `${cte} SELECT (SELECT COUNT(*) FROM fv) AS v, (SELECT COALESCE(SUM(fx_gross), 0) FROM pay) AS g, (SELECT COALESCE(SUM(fx_fee), 0) FROM pay) AS f, (SELECT COUNT(*) FROM pay WHERE is_sale) AS s, (SELECT COUNT(*) FROM pay WHERE fee_source = 'estimated') AS estimated, (SELECT COUNT(*) FROM pay WHERE fee_source = 'unknown') AS unknown`,
		seriesVisitors: `${cte} SELECT CAST((created_at - ?2) / (SELECT step FROM w) AS INTEGER) AS b, COUNT(DISTINCT visitor_id) AS v FROM ev GROUP BY b`,
		seriesRevenue: `${cte} SELECT CAST((created_at - ?2) / (SELECT step FROM w) AS INTEGER) AS b, SUM(fx_gross) AS g, SUM(fx_fee) AS f, SUM(is_sale) AS s FROM pay GROUP BY b`,
		sessions: `${cte} SELECT COUNT(*) AS n, COALESCE(SUM(pv <= 1 AND g = 0), 0) AS b, COALESCE(AVG(t), 0) AS t FROM (
			SELECT SUM(event_type = 'pageview') AS pv, SUM(event_type = 'goal') AS g, SUM(duration_sec) AS t FROM ev GROUP BY visitor_id, session_id)`,
		sourceTraffic: `${cte} SELECT source AS k, COUNT(DISTINCT visitor_id) AS v, COUNT(DISTINCT json_array(visitor_id, session_id)) AS ses,
		 SUM(event_type = 'pageview') AS pv, SUM(duration_sec) AS rd, AVG(CASE WHEN event_type = 'leave' THEN scroll_depth END) AS sc,
		 CASE WHEN COUNT(DISTINCT category) = 1 THEN MIN(category) ELSE 'Mixed' END AS cat FROM ev GROUP BY source`,
		categoryTraffic: `${cte} SELECT category AS k, COUNT(DISTINCT visitor_id) AS v FROM ev GROUP BY category`,
		sourceRevenue,
		pages: `${cte}
		SELECT pv.k, pv.v, COALESCE(r.g, 0) AS g, COALESCE(r.f, 0) AS f, COALESCE(r.s, 0) AS s, rd.x
		FROM (SELECT event_name AS k, COUNT(DISTINCT visitor_id) AS v FROM ev WHERE event_type = 'pageview' GROUP BY event_name) pv
		LEFT JOIN (
			SELECT k, SUM(g) AS g, SUM(f) AS f, SUM(s) AS s FROM (
				SELECT DISTINCT p.payment_id, e.event_name AS k, p.fx_gross AS g, p.fx_fee AS f, p.is_sale AS s
				FROM pay p JOIN events e ON e.site_id = ?1 AND e.visitor_id = p.visitor_id AND e.created_at >= ?2 AND e.created_at < ?3 AND e.event_type = 'pageview'
			) GROUP BY k
		) r ON r.k = pv.k
		LEFT JOIN (SELECT k, AVG(t) AS x FROM (SELECT session_id, event_name AS k, SUM(duration_sec) AS t FROM ev WHERE event_type = 'leave' GROUP BY visitor_id, session_id, event_name) WHERE t > 0 GROUP BY k) rd ON rd.k = pv.k
		ORDER BY pv.v DESC LIMIT 50`,
		entry: `${cte}, entries AS (SELECT visitor_id, k FROM (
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
		exit: `${cte} SELECT k, COUNT(DISTINCT visitor_id) AS v, 0 AS g, 0 AS f, 0 AS s FROM (
			SELECT visitor_id, event_name AS k, ROW_NUMBER() OVER (PARTITION BY visitor_id, session_id ORDER BY created_at DESC, id DESC) AS rn FROM ev WHERE event_type IN ('pageview', 'leave')
		) WHERE rn = 1 GROUP BY k ORDER BY v DESC LIMIT 50`,
		countries: byVisitorColumn(cte, 'country'),
		cities: byVisitorColumn(cte, 'city'),
		devices: byVisitorColumn(cte, 'device_type'),
		browsers: byVisitorColumn(cte, 'browser'),
		oses: byVisitorColumn(cte, 'os'),
		campaignsFirst: byVisitorColumn(cte, 'first_utm_campaign'),
		campaignsLast: byVisitorColumn(cte, 'last_utm_campaign'),
		behaviour: `${cte} SELECT (vv.visitor_id IN (SELECT visitor_id FROM pay WHERE reported_status = 'succeeded')) AS buyer, COUNT(*) AS n,
			AVG(vv.total_active_read_sec) AS rd, AVG(vv.max_scroll_pct) AS sc,
			AVG(COALESCE(a.pv, 0) * 1.0 / MAX(1, COALESCE(a.ses, 1))) AS ppv, AVG(COALESCE(a.pricing, 0)) AS pr
			FROM vv LEFT JOIN (
				SELECT visitor_id, SUM(event_type = 'pageview') AS pv, COUNT(DISTINCT session_id) AS ses,
				MAX(event_type = 'pageview' AND event_name LIKE ?${behaviourParamIdx} ESCAPE '\\') AS pricing FROM ev GROUP BY visitor_id
			) a ON a.visitor_id = vv.visitor_id GROUP BY buyer`,
		heat: `${cte} SELECT (CAST(strftime('%w', created_at + (SELECT off FROM w), 'unixepoch') AS INTEGER) + 6) % 7 AS d, CAST(strftime('%H', created_at + (SELECT off FROM w), 'unixepoch') AS INTEGER) AS h, COUNT(*) AS s FROM pay WHERE is_sale GROUP BY d, h`,
		heatRefunds: `${cte}, refunds AS (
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
			UNION ALL
			SELECT p.visitor_id, pr.refunded_at AS at
			FROM payment_partial_refunds pr JOIN payment_records p ON p.site_id = pr.site_id AND p.gateway = pr.gateway AND p.payment_id = pr.payment_id
			WHERE pr.site_id = ?1 AND upper(p.currency) IN (SELECT cur FROM fx) AND pr.refunded_at >= ?2 AND pr.refunded_at < ?3
		)
		SELECT (CAST(strftime('%w', at + (SELECT off FROM w), 'unixepoch') AS INTEGER) + 6) % 7 AS d, CAST(strftime('%H', at + (SELECT off FROM w), 'unixepoch') AS INTEGER) AS h, COUNT(*) AS s
		FROM refunds WHERE at >= ?2 AND at < ?3${refundVisitorScope} GROUP BY d, h`,
		goals: `${cte} SELECT event_name AS k, COUNT(DISTINCT visitor_id) AS v, COUNT(*) AS n,
			COUNT(DISTINCT CASE WHEN visitor_id IN (SELECT visitor_id FROM pay WHERE reported_status = 'succeeded') THEN visitor_id END) AS b
			FROM ev WHERE event_type = 'goal' GROUP BY event_name ORDER BY v DESC LIMIT 20`,
		timeToConvert: `${cte} SELECT CASE WHEN time_to_convert_hours < 24 THEN 0 WHEN time_to_convert_hours < 96 THEN 1 WHEN time_to_convert_hours < 192 THEN 2 WHEN time_to_convert_hours < 744 THEN 3 ELSE 4 END AS b, COUNT(*) AS s FROM pay WHERE is_sale GROUP BY b`,
		ltv: `${cte} SELECT p.first_touch_source AS k, SUM(CAST(ROUND(p.reported_net * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER)) AS net, COUNT(DISTINCT CASE WHEN p.reported_status = 'succeeded' THEN COALESCE(p.customer_email_hash, p.visitor_id, p.payment_id) END) AS c
			FROM reported_payments p
			JOIN fx ON fx.cur = upper(p.currency)
			LEFT JOIN payment_fx_rates pf ON pf.site_id = p.site_id AND pf.gateway = p.gateway AND pf.payment_id = p.payment_id
			WHERE p.site_id = ?1 AND (p.reported_status = 'succeeded' OR (p.reported_status = 'refunded' AND p.reported_fee != 0)) GROUP BY p.first_touch_source HAVING c > 0 ORDER BY net * 1.0 / c DESC LIMIT 6`,
		sales: `${cte} SELECT p.payment_id, p.customer_email_masked, p.plan_name, upper(p.currency) AS orig_currency, p.gross_amount_cents AS orig_gross,
			CAST(ROUND(p.gross_amount_cents * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS gross_amount_cents,
			CAST(ROUND(p.reported_gross * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS reported_gross,
			CAST(ROUND(p.reported_fee * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS reported_fee,
			CAST(ROUND(p.charged_cents * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS charged_cents,
			CAST(ROUND(p.refunded_cents * COALESCE(CASE WHEN pf.reporting_currency = ?9 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER) AS refunded_cents,
			p.fee_source, p.attribution_reason, p.gateway, p.country, p.city, p.created_at, p.first_touch_source, p.last_touch_source, p.visitor_id, p.time_to_convert_hours, p.is_renewal, p.reported_status AS status
			FROM reported_payments p
			JOIN fx ON fx.cur = upper(p.currency)
			LEFT JOIN payment_fx_rates pf ON pf.site_id = p.site_id AND pf.gateway = p.gateway AND pf.payment_id = p.payment_id
			WHERE p.site_id = ?1 AND p.reported_status IN ('succeeded', 'refunded') AND p.created_at >= ?2 AND p.created_at < ?3${hasVisitorFilter ? ' AND p.visitor_id IN fv' : ''} ORDER BY p.created_at DESC LIMIT 8`,
		adSpend: `${cte} SELECT source AS k, spend_date AS d, SUM(amount_cents) AS a FROM ad_spend WHERE site_id = ?1 AND spend_date >= date(?2 + (SELECT off FROM w), 'unixepoch') AND spend_date <= date(?3 - 1 + (SELECT off FROM w), 'unixepoch') GROUP BY source, spend_date`,
		aiCostsBySource: `${cte} SELECT COALESCE(v.first_source, 'Unattributed') AS k, SUM(c.cost_micro_usd) AS u FROM ai_costs c LEFT JOIN visitors v ON v.site_id = c.site_id AND v.visitor_id = c.visitor_id WHERE c.site_id = ?1 AND c.created_at >= ?2 AND c.created_at < ?3${hasVisitorFilter ? ' AND c.visitor_id IN fv' : ''} GROUP BY k`,
		aiCostsSeries: `${cte} SELECT CAST((c.created_at - ?2) / (SELECT step FROM w) AS INTEGER) AS b, SUM(c.cost_micro_usd) AS u FROM ai_costs c WHERE c.site_id = ?1 AND c.created_at >= ?2 AND c.created_at < ?3${hasVisitorFilter ? ' AND c.visitor_id IN fv' : ''} GROUP BY b`,
		annotations: `${cte} SELECT id, at, label FROM annotations WHERE site_id = ?1 AND at >= ?2 AND at < ?3 ORDER BY at`,
	} as const;
}

type Rec = Record<string, any>;

/** 7-day half-life time-decay aggregation normalized per payment so revenue reconciles to the penny. */
function aggregateTimeDecay(rows: Rec[]): Rec[] {
	const HALF_LIFE_SEC = 7 * 86_400;
	const byPayment = new Map<string, Rec[]>();
	for (const r of rows) {
		const id = String(r.payment_id);
		const list = byPayment.get(id) ?? [];
		list.push(r);
		byPayment.set(id, list);
	}
	const totals = new Map<string, { k: string; cat: string; g: number; f: number; s: number }>();
	const add = (k: string, cat: string, g: number, f: number, s: number) => {
		const key = `${k}\0${cat}`;
		const cur = totals.get(key) ?? { k, cat, g: 0, f: 0, s: 0 };
		cur.g += g;
		cur.f += f;
		cur.s += s;
		totals.set(key, cur);
	};
	for (const group of byPayment.values()) {
		const first = group[0]!;
		const touches = group.filter((r) => r.touch_k != null && r.touch_at != null);
		if (!touches.length) {
			add(String(first.fallback_k), String(first.fallback_cat), Number(first.g), Number(first.f), Number(first.s));
			continue;
		}
		const weighted = touches.map((t) => ({
			k: String(t.touch_k),
			cat: String(t.touch_cat),
			wt: Math.pow(0.5, Math.max(0, Number(first.paid_at) - Number(t.touch_at)) / HALF_LIFE_SEC),
		}));
		const sumWt = weighted.reduce((a, b) => a + b.wt, 0) || 1;
		for (const item of weighted) {
			const ratio = item.wt / sumWt;
			add(item.k, item.cat, Number(first.g) * ratio, Number(first.f) * ratio, Number(first.s) * ratio);
		}
	}
	return [...totals.values()];
}

function buildSources(
	trafficRows: Rec[],
	revenueRows: Rec[],
	adBySource: Map<string, number>,
	mode: DashMode,
	aiCogsBySource: Map<string, number> = new Map(),
): DashSource[] {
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
	return [...new Set([...traffic.keys(), ...revenue.keys(), ...adBySource.keys(), ...aiCogsBySource.keys()])].map((key) => {
		const r = revenue.get(key);
		const gross = r?.gross ?? 0;
		const fee = r?.fee ?? 0;
		const ad = adBySource.get(key) ?? 0;
		const aiCogs = aiCogsBySource.get(key) ?? 0;
		const cat = traffic.get(key)?.cat ?? (r?.categories.size === 1 ? [...r.categories][0]! : r ? 'Mixed' : classifySourceCategory(key));
		return {
			key,
			label: key,
			cat,
			note: cat,
			icon: sourceIcon(key),
			visitors: traffic.get(key)?.v ?? 0,
			sales: r?.sales ?? 0,
			gross,
			fee,
			ad,
			...(aiCogs > 0 ? { aiCogs } : {}),
			revenue: mode === 'gross' ? gross : gross - fee - (mode === 'profit' ? ad + aiCogs : 0),
		};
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
				&& ['visit', 'page', 'goal', 'scroll', 'payment'].includes(s.kind)
				&& (s.match === undefined || typeof s.match === 'string'),
		);
		return valid ? parsed : [...DEFAULT_FUNNEL_STEPS];
	} catch {
		return [...DEFAULT_FUNNEL_STEPS];
	}
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

/** Sequential funnel SQL with per-step counts and attributed revenue, binding extra params starting at `startIdx`. */
function buildFunnelQuery(cte: string, steps: readonly FunnelStep[], startIdx: number): { sql: string; extra: (string | number)[] } {
	const extra: (string | number)[] = [];
	const ctes: string[] = [];
	const cols: string[] = [];
	steps.forEach((step, i) => {
		const prev = i > 0 ? ` JOIN fs${i - 1} p ON p.vid = c.vid AND c.at >= p.at` : '';
		let src: string;
		if (step.kind === 'visit') {
			src = 'SELECT visitor_id AS vid, created_at AS at FROM ev';
		} else if (step.kind === 'page') {
			const idx = startIdx + extra.length;
			extra.push(`${escapeLike(step.match || '/')}%`);
			src = `SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'pageview' AND event_name LIKE ?${idx} ESCAPE '\\'`;
		} else if (step.kind === 'goal') {
			if (step.match) {
				const idx = startIdx + extra.length;
				extra.push(step.match);
				src = `SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'goal' AND event_name = ?${idx}`;
			} else {
				src = "SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'goal'";
			}
		} else if (step.kind === 'scroll') {
			const idx = startIdx + extra.length;
			const pct = Math.max(1, Math.min(100, Math.round(Number(step.match) || 50)));
			extra.push(pct);
			src = `SELECT visitor_id AS vid, created_at AS at FROM ev WHERE event_type = 'leave' AND scroll_depth >= ?${idx}`;
		} else {
			src = i === 0
				? 'SELECT COALESCE(visitor_id, payment_id) AS vid, created_at AS at FROM pay WHERE is_sale'
				: 'SELECT visitor_id AS vid, created_at AS at FROM pay WHERE is_sale AND visitor_id IS NOT NULL';
		}
		ctes.push(`fs${i} AS (SELECT c.vid, MIN(c.at) AS at FROM (${src}) c${prev} GROUP BY c.vid)`);
		cols.push(
			`(SELECT COUNT(*) FROM fs${i}) AS s${i}`,
			`(SELECT COALESCE(SUM(p.fx_gross), 0) FROM pay p WHERE p.visitor_id IN (SELECT vid FROM fs${i})) AS g${i}`,
			`(SELECT COALESCE(SUM(p.fx_fee), 0) FROM pay p WHERE p.visitor_id IN (SELECT vid FROM fs${i})) AS f${i}`,
		);
	});
	return { sql: `${cte}, ${ctes.join(', ')} SELECT ${cols.join(', ')}`, extra };
}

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
	const { cte, nextIdx, hasVisitorFilter } = buildCte([]);
	const sql = buildQueries(cte, model, hasVisitorFilter, nextIdx);
	const params = [siteId, start, end, first, last, 86400, fxJson, off, currency];
	const [traffic, revenueRaw, spend] = await db.batch<Rec>([
		db.prepare(sql.sourceTraffic).bind(...params),
		db.prepare(sql.sourceRevenue).bind(...params),
		db.prepare(sql.adSpend).bind(...params),
	]);
	const revenueRows = model === 'time_decay' ? aggregateTimeDecay(revenueRaw!.results) : revenueRaw!.results;
	const ad = allocateAdSpend(spend!.results as Array<{ k: string; d: string; a: number }>, start, end, 86400, off);
	const trafficBySource = new Map(traffic!.results.map((row) => [row.k, row]));
	return buildSources(traffic!.results, revenueRows, ad.bySource, 'net').map((source) => {
		const t = trafficBySource.get(source.key);
		return {
			source: source.key,
			currency,
			category: source.cat as ChannelStats['category'],
			visitors: source.visitors,
			sessions: t?.ses ?? 0,
			pageviews: t?.pv ?? 0,
			avgReadSec: t?.pv ? Math.round(t.rd / t.pv) : 0,
			avgScrollPct: Math.round(t?.sc ?? 0),
			grossRevenueCents: source.gross,
			feesCents: source.fee,
			netRevenueCents: source.revenue,
			adSpendCents: source.ad,
			trueProfitCents: source.revenue - source.ad,
			conversions: source.sales,
			rpvCents: source.visitors ? Math.round(source.revenue / source.visitors) : 0,
		};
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
	const [site, legacyFunnelRow, namedFunnelRows, usdRates] = await Promise.all([
		db.prepare('SELECT currency, timezone FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string; timezone: string | null }>(),
		db.prepare('SELECT steps_json FROM site_funnels WHERE site_id = ?').bind(siteId).first<{ steps_json: string }>().catch(() => null),
		db.prepare('SELECT id, name, steps_json, is_default FROM site_funnels_v2 WHERE site_id = ? ORDER BY is_default DESC, created_at ASC, id')
			.bind(siteId)
			.all<{ id: string; name: string; steps_json: string; is_default: number }>()
			.catch(() => ({ results: [] })),
		loadUsdRates(db),
	]);
	const currency = reportingCurrency(site?.currency ?? 'USD');
	const fxJson = JSON.stringify(minorFxRates(currency, usdRates));
	const timezone = site?.timezone || 'UTC';

	const funnels: NamedFunnel[] = namedFunnelRows.results.map((r) => ({
		id: r.id,
		name: r.name,
		isDefault: Boolean(r.is_default),
		steps: parseFunnelSteps(r.steps_json),
	}));
	const selectedFunnel = (q.funnelId ? funnels.find((f) => f.id === q.funnelId) : funnels.find((f) => f.isDefault) ?? funnels[0]) ?? null;
	const funnelSteps = selectedFunnel ? selectedFunnel.steps : parseFunnelSteps(legacyFunnelRow?.steps_json);
	const keyPage = funnelSteps.find((s) => s.kind === 'page' && s.match)?.match || '/pricing';

	const { cte, filterParams, nextIdx, hasVisitorFilter } = buildCte(q.filters);
	const sqlMap = buildQueries(cte, q.model, hasVisitorFilter, nextIdx);
	const funnelQ = buildFunnelQuery(cte, funnelSteps, nextIdx);

	const now = q.now ?? Math.floor(Date.now() / 1000);
	const off = tzOffsetSec(timezone, now);
	const { results: excluded } = await db
		.prepare('SELECT DISTINCT upper(currency) AS currency FROM payment_records WHERE site_id = ? AND upper(currency) NOT IN (SELECT key FROM json_each(?)) ORDER BY currency')
		.bind(siteId, fxJson)
		.all<{ currency: string }>();
	const { n, step, start, end } = dateRangeToTimestamps(q.range, now, off, q.custom);
	const prevStart = start - n * step;

	const [wf, wl] = q.model === 'first' ? [1, 0] : q.model === 'last' ? [0, 1] : [0.5, 0.5];
	const params = (s: number, e: number) => [siteId, s, e, wf, wl, step, fxJson, off, currency, ...filterParams];

	// Rollup acceleration for unfiltered UTC single-day buckets (also preserves visitor counts after retention prunes raw events).
	const canUseRollups = !hasVisitorFilter && step === 86_400 && off === 0;
	const todayUtc = Math.floor(now / 86_400) * 86_400;
	const rollupMap = new Map<string, number>();
	if (canUseRollups) {
		const prevStartDay = new Date(prevStart * 1000).toISOString().slice(0, 10);
		const endDay = new Date((end - 1) * 1000).toISOString().slice(0, 10);
		const { results: rollupRows } = await db
			.prepare('SELECT day, visitors_count FROM daily_site_rollups WHERE site_id = ?1 AND day >= ?2 AND day <= ?3')
			.bind(siteId, prevStartDay, endDay)
			.all<{ day: string; visitors_count: number }>()
			.catch(() => ({ results: [] }));
		for (const rr of rollupRows) rollupMap.set(rr.day, Number(rr.visitors_count));
	}
	const dayIsoAt = (bucketStart: number) => new Date(bucketStart * 1000).toISOString().slice(0, 10);
	const allClosedDaysCovered = (rangeStart: number, rangeEnd: number) => {
		if (!canUseRollups || rollupMap.size === 0) return false;
		const limit = Math.min(rangeEnd, todayUtc);
		for (let ts = rangeStart; ts < limit; ts += 86_400) {
			if (!rollupMap.has(dayIsoAt(ts))) return false;
		}
		return rangeStart < limit;
	};
	const curRollupReady = allClosedDaysCovered(start, end);
	const prevRollupReady = allClosedDaysCovered(prevStart, start) && start <= todayUtc;

	type Q = keyof typeof sqlMap;
	const names = Object.keys(sqlMap) as Q[];
	const stmts = names.map((k) => {
		if (k === 'seriesVisitors' && curRollupReady) {
			return db.prepare(sqlMap[k]).bind(...params(Math.max(start, todayUtc), end));
		}
		return db.prepare(sqlMap[k]).bind(...params(start, end), ...(k === 'behaviour' ? [`${escapeLike(keyPage)}%`] : []));
	});
	stmts.push(db.prepare(funnelQ.sql).bind(...params(start, end), ...funnelQ.extra));
	const prevKeys = (['totals', 'seriesVisitors', 'seriesRevenue', 'adSpend', 'sessions', 'aiCostsSeries'] as const).filter(
		(k) => !(k === 'seriesVisitors' && prevRollupReady),
	);
	for (const k of prevKeys) stmts.push(db.prepare(sqlMap[k]).bind(...params(prevStart, start)));
	const results = await db.batch<Rec>(stmts);
	const r = Object.fromEntries(names.map((k, i) => [k, results[i]!.results])) as Record<Q, Rec[]>;
	const fu = results[names.length]!.results[0] ?? {};
	const prevByKey = Object.fromEntries(prevKeys.map((k, i) => [k, results[names.length + 1 + i]!.results])) as Partial<Record<(typeof prevKeys)[number], Rec[]>>;
	const prevTotals = prevByKey.totals;
	const prevVisitors = prevByKey.seriesVisitors;
	const prevRevenue = prevByKey.seriesRevenue;
	const prevAd = prevByKey.adSpend;
	const prevSessions = prevByKey.sessions;
	const prevAiCosts = prevByKey.aiCostsSeries;

	const sourceRevenueRows = q.model === 'time_decay' ? aggregateTimeDecay(r.sourceRevenue) : r.sourceRevenue;
	const microUsdToSite = (micro: number) => {
		const usdCents = Math.round(micro / 10_000);
		return currency === 'USD' ? usdCents : convertMinor(usdCents, 'USD', currency, usdRates);
	};
	const aiCogsBySource = new Map<string, number>();
	let aiCogsTotal = 0;
	for (const rowAi of r.aiCostsBySource) {
		const minor = microUsdToSite(Number(rowAi.u ?? 0));
		if (minor > 0) {
			aiCogsBySource.set(String(rowAi.k), minor);
			aiCogsTotal += minor;
		}
	}
	const aiCogsByBucket = new Array<number>(n).fill(0);
	for (const rowAi of r.aiCostsSeries) {
		if (rowAi.b >= 0 && rowAi.b < n) aiCogsByBucket[rowAi.b] = microUsdToSite(Number(rowAi.u ?? 0));
	}
	const prevAiByBucket = new Array<number>(n).fill(0);
	let prevAiTotal = 0;
	for (const rowAi of prevAiCosts ?? []) {
		const minor = microUsdToSite(Number(rowAi.u ?? 0));
		prevAiTotal += minor;
		if (rowAi.b >= 0 && rowAi.b < n) prevAiByBucket[rowAi.b] = minor;
	}

	// Ad spend: by source and by day. Only a positive source filter can scope it; other filters can't split ad spend.
	const adSpendAvailable = !q.filters.some((filter) => filter.dim !== 'source' || filter.value.startsWith('!'));
	const sourceFilter = q.filters.find((x) => x.dim === 'source' && !x.value.startsWith('!'))?.value ?? null;
	const scopedSpend = (rows: Rec[]) => (adSpendAvailable ? rows.filter((a) => !sourceFilter || a.k === sourceFilter) : []) as Array<{ k: string; d: string; a: number }>;
	const ad = allocateAdSpend(scopedSpend(r.adSpend), start, end, step, off);
	const prevSpend = allocateAdSpend(scopedSpend(prevAd ?? []), prevStart, start, step, off);
	const adTotal = ad.total;
	const prevAdTotal = prevSpend.total;

	const money = (g: number, fee: number, adAmt = 0, aiAmt = 0) => (q.mode === 'gross' ? g : q.mode === 'net' ? g - fee : g - fee - adAmt - aiAmt);
	const row = (x: Rec, extra: Partial<DashRow> = {}): DashRow => ({
		key: String(x.k),
		label: String(x.k),
		visitors: Number(x.v ?? 0),
		revenue: money(Number(x.g ?? 0), Number(x.f ?? 0)),
		sales: Number(x.s ?? 0),
		...extra,
	});

	const sources = buildSources(r.sourceTraffic, sourceRevenueRows, ad.bySource, q.mode, aiCogsBySource);
	const groupMap = new Map<string, DashRow>(r.categoryTraffic.map((x) => [x.k, { key: x.k, label: x.k, visitors: x.v, revenue: 0, sales: 0 }]));
	for (const x of sourceRevenueRows) {
		const g = groupMap.get(x.cat) ?? { key: x.cat, label: x.cat, visitors: 0, revenue: 0, sales: 0 };
		g.revenue += money(x.g, x.f);
		g.sales += x.s;
		groupMap.set(x.cat, g);
	}
	if (q.mode === 'profit' && adTotal) groupMap.set('Ad spend', { key: 'Ad spend', label: 'Ad spend (not split by channel)', visitors: 0, revenue: -adTotal, sales: 0 });
	if (q.mode === 'profit' && aiCogsTotal) groupMap.set('AI COGS', { key: 'AI COGS', label: 'LLM token COGS', visitors: 0, revenue: -aiCogsTotal, sales: 0 });

	const t = r.totals[0] ?? {};
	const pt = prevTotals?.[0] ?? {};
	const visits = (rows: Rec[] | undefined) => {
		const x = rows?.[0] ?? {};
		return { bounce: x.n ? Number(x.b) / Number(x.n) : 0, sessionSec: Math.round(Number(x.t ?? 0)) };
	};
	const totals = {
		visitors: Number(t.v ?? 0),
		gross: Number(t.g ?? 0),
		fee: Number(t.f ?? 0),
		ad: adTotal,
		...(aiCogsTotal > 0 ? { aiCogs: aiCogsTotal } : {}),
		revenue: 0,
		sales: Number(t.s ?? 0),
		...visits(r.sessions),
	};
	totals.revenue = money(totals.gross, totals.fee, adTotal, aiCogsTotal);

	const fill = (rows: Rec[] | undefined, pick: (x: Rec, b: number) => number) => {
		const out = new Array<number>(n).fill(0);
		for (const x of rows ?? []) if (x.b >= 0 && x.b < n) out[x.b] = pick(x, x.b);
		return out;
	};
	const revenueSeries = (rows: Rec[] | undefined, spend: number[], ai: number[]) => {
		const gross = fill(rows, (x) => x.g);
		const fees = fill(rows, (x) => x.f);
		return gross.map((g, b) => money(g, fees[b]!, spend[b], ai[b]));
	};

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

	const visitorsSeries = fill(r.seriesVisitors, (x) => x.v);
	if (curRollupReady) {
		const rawStart = Math.max(start, todayUtc);
		const rawTodayIdx = Math.floor((rawStart - start) / 86_400);
		const todayOnlyVisitors = fill(r.seriesVisitors, (x) => x.v);
		for (let i = 0; i < n; i++) {
			const bucketStart = start + i * 86_400;
			const day = dayIsoAt(bucketStart);
			if (bucketStart < todayUtc && rollupMap.has(day)) visitorsSeries[i] = rollupMap.get(day)!;
			else if (i >= rawTodayIdx) visitorsSeries[i] = todayOnlyVisitors[i - rawTodayIdx] ?? 0;
		}
	} else if (canUseRollups && rollupMap.size > 0) {
		for (let i = 0; i < n; i++) {
			const bucketStart = start + i * 86_400;
			const day = dayIsoAt(bucketStart);
			if (bucketStart < todayUtc && visitorsSeries[i] === 0 && rollupMap.has(day)) {
				visitorsSeries[i] = rollupMap.get(day)!;
			}
		}
	}

	const prevVisitorsSeries = prevRollupReady ? new Array<number>(n).fill(0) : fill(prevVisitors, (x) => x.v);
	if (canUseRollups && rollupMap.size > 0) {
		for (let i = 0; i < n; i++) {
			const bucketStart = prevStart + i * 86_400;
			const day = dayIsoAt(bucketStart);
			if (bucketStart < todayUtc && (prevRollupReady || prevVisitorsSeries[i] === 0) && rollupMap.has(day)) {
				prevVisitorsSeries[i] = rollupMap.get(day)!;
			}
		}
	}

	return {
		live: true,
		currency,
		timezone,
		excludedCurrencies: excluded.map((row) => row.currency),
		adSpendAvailable,
		totals,
		feeCoverage: { estimated: Number(t.estimated ?? 0), unknown: Number(t.unknown ?? 0) },
		prev: { visitors: Number(pt.v ?? 0), revenue: money(Number(pt.g ?? 0), Number(pt.f ?? 0), prevAdTotal, prevAiTotal), sales: Number(pt.s ?? 0), ...visits(prevSessions) },
		series: {
			n,
			start,
			step,
			visitors: visitorsSeries,
			revenue: revenueSeries(r.seriesRevenue, ad.byBucket, aiCogsByBucket),
			sales: fill(r.seriesRevenue, (x) => x.s),
			prevVisitors: prevVisitorsSeries,
			prevRevenue: revenueSeries(prevRevenue, prevSpend.byBucket, prevAiByBucket),
			prevSales: fill(prevRevenue, (x) => x.s),
		},
		sources,
		groups: [...groupMap.values()],
		campaigns: (q.model === 'last' || q.model === 'last_non_direct' ? r.campaignsLast : r.campaignsFirst).map((x) => row(x)),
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
		funnel: funnelSteps.map((s, i) => ({
			label: s.label,
			count: Number(fu[`s${i}`] ?? 0),
			revenue: money(Number(fu[`g${i}`] ?? 0), Number(fu[`f${i}`] ?? 0)),
		})),
		funnelSteps,
		...(selectedFunnel ? { activeFunnelId: selectedFunnel.id } : {}),
		...(funnels.length ? { funnels } : {}),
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
