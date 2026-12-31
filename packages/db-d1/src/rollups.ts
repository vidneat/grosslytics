import { AI_SOURCES, SEARCH_SOURCES, SOCIAL_SOURCES } from '@grosslytics/shared/attribution';
import { minorFxRates, reportingCurrency } from '@grosslytics/shared/money';
import { loadUsdRates } from './dashboard.js';

const matchSourceSql = (source: string, names: readonly string[]) =>
	names.map((name) => `(lower(${source}) = '${name}' OR lower(${source}) LIKE '${name}.%' OR lower(${source}) LIKE '%.${name}.%')`).join(' OR ');

const sourceCategory = (source: string) => `CASE
 WHEN lower(${source}) LIKE '%(ai)%' OR ${matchSourceSql(source, AI_SOURCES)} THEN 'AI Search'
 WHEN lower(${source}) LIKE '%ai_crawl%' THEN 'AI Crawler'
 WHEN lower(${source}) LIKE '%(in-app)%' OR ${matchSourceSql(source, SOCIAL_SOURCES)} THEN 'Social (Organic)'
 WHEN lower(${source}) = 'direct' OR lower(${source}) LIKE 'direct %' THEN 'Direct'
 WHEN ${matchSourceSql(source, SEARCH_SOURCES)} THEN 'Organic Search'
 ELSE 'Referral' END`;

const eventCategory = (alias: string) =>
	`COALESCE(CASE WHEN json_valid(${alias}.meta_json) THEN json_extract(${alias}.meta_json, '$._grosslytics.category') END, ${sourceCategory(`${alias}.source`)})`;

/** Computes and upserts UTC daily site and source rollup rows for one site. */
export async function rollupSiteDays(
	db: D1Database,
	siteId: string,
	opts: { days?: number; includeToday?: boolean; now?: number } = {},
): Promise<number> {
	const site = await db.prepare('SELECT currency FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string | null }>();
	if (!site) return 0;

	const now = opts.now ?? Math.floor(Date.now() / 1000);
	const daySec = 86_400;
	const todayStart = Math.floor(now / daySec) * daySec;
	const days = Math.max(1, Math.min(400, Math.floor(opts.days ?? 3)));
	const startSec = todayStart - days * daySec;
	const endSec = opts.includeToday ? todayStart + daySec : todayStart;

	const currency = reportingCurrency(site.currency ?? 'USD');
	const fxJson = JSON.stringify(minorFxRates(currency, await loadUsdRates(db)));
	const updatedAt = Math.floor(Date.now() / 1000);

	// Build contiguous UTC day spine so quiet days record explicit zeros (needed for complete rollup coverage checks).
	const dayList: string[] = [];
	for (let ts = startSec; ts < endSec; ts += daySec) {
		dayList.push(new Date(ts * 1000).toISOString().slice(0, 10));
	}
	if (!dayList.length) return 0;
	const daySpineJson = JSON.stringify(dayList);

	await db.batch([
		db.prepare(
			`WITH
			 days AS (SELECT value AS day FROM json_each(?4)),
			 ev_day AS (
			   SELECT date(created_at, 'unixepoch') AS day,
			     COUNT(DISTINCT visitor_id) AS visitors_count,
			     SUM(event_type = 'pageview') AS pageviews_count,
			     SUM(event_type = 'goal') AS goals_count,
			     SUM(CASE WHEN event_type = 'click' AND json_valid(meta_json) AND json_extract(json_extract(meta_json, '$.custom'), '$.rage') = 1 THEN 1 ELSE 0 END) AS rage_clicks_count,
			     SUM(duration_sec) AS read_sec_sum
			   FROM events
			   WHERE site_id = ?1 AND event_type NOT IN ('ai_crawl', 'identify') AND created_at >= ?2 AND created_at < ?3
			   GROUP BY day
			 ),
			 ses_day AS (
			   SELECT day, COUNT(*) AS sessions_count, COALESCE(SUM(pv <= 1 AND g = 0), 0) AS bounces_count FROM (
			     SELECT date(created_at, 'unixepoch') AS day, visitor_id, session_id,
			       SUM(event_type = 'pageview') AS pv, SUM(event_type = 'goal') AS g
			     FROM events
			     WHERE site_id = ?1 AND event_type NOT IN ('ai_crawl', 'identify') AND created_at >= ?2 AND created_at < ?3
			     GROUP BY day, visitor_id, session_id
			   ) GROUP BY day
			 ),
			 fx AS (SELECT key AS cur, CAST(value AS REAL) AS rate FROM json_each(?5)),
			 pay_day AS (
			   SELECT date(p.created_at, 'unixepoch') AS day,
			     SUM(CASE WHEN p.reported_status = 'succeeded' AND p.is_renewal = 0 THEN 1 ELSE 0 END) AS sales_count,
			     COALESCE(SUM(CAST(ROUND(p.reported_gross * COALESCE(CASE WHEN pf.reporting_currency = ?6 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER)), 0) AS gross_cents,
			     COALESCE(SUM(CAST(ROUND(p.reported_fee * COALESCE(CASE WHEN pf.reporting_currency = ?6 THEN pf.minor_fx_rate END, fx.rate)) AS INTEGER)), 0) AS fee_cents
			   FROM reported_payments p
			   JOIN fx ON fx.cur = upper(p.currency)
			   LEFT JOIN payment_fx_rates pf ON pf.site_id = p.site_id AND pf.gateway = p.gateway AND pf.payment_id = p.payment_id
			   WHERE p.site_id = ?1 AND (p.reported_status = 'succeeded' OR (p.reported_status = 'refunded' AND p.reported_fee != 0))
			     AND p.created_at >= ?2 AND p.created_at < ?3
			   GROUP BY day
			 ),
			 ai_day AS (
			   SELECT date(created_at, 'unixepoch') AS day, COALESCE(SUM(cost_micro_usd), 0) AS ai_cogs_micro_usd
			   FROM ai_costs
			   WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3
			   GROUP BY day
			 )
			 INSERT INTO daily_site_rollups (
			   site_id, day, visitors_count, sessions_count, bounces_count, pageviews_count, goals_count,
			   rage_clicks_count, read_sec_sum, sales_count, gross_cents, fee_cents, net_cents, ai_cogs_micro_usd, updated_at
			 )
			 SELECT ?1, d.day,
			   COALESCE(e.visitors_count, 0),
			   COALESCE(s.sessions_count, 0),
			   COALESCE(s.bounces_count, 0),
			   COALESCE(e.pageviews_count, 0),
			   COALESCE(e.goals_count, 0),
			   COALESCE(e.rage_clicks_count, 0),
			   COALESCE(e.read_sec_sum, 0),
			   COALESCE(p.sales_count, 0),
			   COALESCE(p.gross_cents, 0),
			   COALESCE(p.fee_cents, 0),
			   COALESCE(p.gross_cents, 0) - COALESCE(p.fee_cents, 0),
			   COALESCE(a.ai_cogs_micro_usd, 0),
			   ?7
			 FROM days d
			 LEFT JOIN ev_day e ON e.day = d.day
			 LEFT JOIN ses_day s ON s.day = d.day
			 LEFT JOIN pay_day p ON p.day = d.day
			 LEFT JOIN ai_day a ON a.day = d.day
			 ON CONFLICT (site_id, day) DO UPDATE SET
			   visitors_count = excluded.visitors_count,
			   sessions_count = excluded.sessions_count,
			   bounces_count = excluded.bounces_count,
			   pageviews_count = excluded.pageviews_count,
			   goals_count = excluded.goals_count,
			   rage_clicks_count = excluded.rage_clicks_count,
			   read_sec_sum = excluded.read_sec_sum,
			   sales_count = excluded.sales_count,
			   gross_cents = excluded.gross_cents,
			   fee_cents = excluded.fee_cents,
			   net_cents = excluded.net_cents,
			   ai_cogs_micro_usd = excluded.ai_cogs_micro_usd,
			   updated_at = excluded.updated_at`,
		).bind(siteId, startSec, endSec, daySpineJson, fxJson, currency, updatedAt),
		db.prepare(
			`INSERT INTO daily_source_rollups (
			   site_id, day, source, category, visitors_count, sessions_count, pageviews_count, read_sec_sum, scroll_pct_sum, updated_at
			 )
			 SELECT ?1, date(created_at, 'unixepoch') AS day, source,
			   CASE WHEN COUNT(DISTINCT ${eventCategory('events')}) = 1 THEN MIN(${eventCategory('events')}) ELSE 'Mixed' END,
			   COUNT(DISTINCT visitor_id),
			   COUNT(DISTINCT json_array(visitor_id, session_id)),
			   SUM(event_type = 'pageview'),
			   SUM(duration_sec),
			   COALESCE(SUM(CASE WHEN event_type = 'leave' THEN scroll_depth ELSE 0 END), 0),
			   ?4
			 FROM events
			 WHERE site_id = ?1 AND event_type NOT IN ('ai_crawl', 'identify') AND created_at >= ?2 AND created_at < ?3
			 GROUP BY day, source
			 ON CONFLICT (site_id, day, source) DO UPDATE SET
			   category = excluded.category,
			   visitors_count = excluded.visitors_count,
			   sessions_count = excluded.sessions_count,
			   pageviews_count = excluded.pageviews_count,
			   read_sec_sum = excluded.read_sec_sum,
			   scroll_pct_sum = excluded.scroll_pct_sum,
			   updated_at = excluded.updated_at`,
		).bind(siteId, startSec, endSec, updatedAt),
	]);

	return dayList.length;
}

/** Daily cron rollup sweep: backfills 35 closed UTC days for new sites and refreshes the last 2 closed days thereafter, oldest-updated first. */
export async function runDailyRollups(
	db: D1Database,
	now = Math.floor(Date.now() / 1000),
	allowedSiteIds?: ReadonlySet<string>,
): Promise<number> {
	let rolledDays = 0;
	let after = '';
	for (;;) {
		const { results } = await db
			.prepare(
				`SELECT s.site_id, EXISTS (SELECT 1 FROM daily_site_rollups r WHERE r.site_id = s.site_id LIMIT 1) AS has_rows
				 FROM sites s WHERE s.site_id > ? ORDER BY s.site_id LIMIT 100`,
			)
			.bind(after)
			.all<{ site_id: string; has_rows: number }>();
		if (!results.length) break;
		for (const row of results) {
			if (allowedSiteIds && !allowedSiteIds.has(row.site_id)) continue;
			rolledDays += await rollupSiteDays(db, row.site_id, { days: row.has_rows ? 2 : 35, now }).catch(() => 0);
		}
		if (results.length < 100) break;
		after = results.at(-1)!.site_id;
	}
	return rolledDays;
}
