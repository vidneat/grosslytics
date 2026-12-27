import { eventAttribution } from '@grosslytics/shared/attribution';
import type { EnrichedEvent } from '@grosslytics/shared/types';

const ALLOWED_CLICK_ID_KEYS = new Set(['gclid', 'fbclid', 'ttclid', 'msclkid', 'li_fat_id', 'twclid', 'rdt_cid']);

function parseClickIds(cid?: string): Array<{ network: string; clickId: string }> {
	if (!cid) return [];
	const out: Array<{ network: string; clickId: string }> = [];
	for (const part of cid.split('&')) {
		const eq = part.indexOf('=');
		if (eq <= 0) continue;
		const network = part.slice(0, eq).trim();
		const clickId = part.slice(eq + 1).trim().slice(0, 256);
		if (clickId && ALLOWED_CLICK_ID_KEYS.has(network)) out.push({ network, clickId });
	}
	return out;
}

/** Claim messages and apply every counter in the same transaction. Redeliveries select no rows. */
export async function ingestEvents(
	db: D1Database,
	messages: ReadonlyArray<{ id: string; body: EnrichedEvent }>,
	hosted: boolean | 'shared' = false,
): Promise<Array<{ month: string; events: number }>> {
	if (!messages.length) return [];
	const attempt = crypto.randomUUID();
	const payload = JSON.stringify([
		...new Map(
			messages.map(({ id, body }) => [
				id,
				{
					id: `queue:${id}`,
					...body,
					...eventAttribution(body),
					cids: parseClickIds(body.cid),
				},
			]),
		).values(),
	]);
	const incoming = `WITH incoming AS (
		SELECT j.value AS e FROM json_each(?1) j
		JOIN processed_messages r ON r.message_id = json_extract(j.value, '$.id') AND r.attempt_id = ?2
	)`;
	const statements = [
		`INSERT INTO processed_messages (message_id, attempt_id)
		 SELECT json_extract(value, '$.id'), ?2 FROM json_each(?1) WHERE true ON CONFLICT DO NOTHING`,
		// Upsert visitors before events so cross-subdomain handoffs (empty src) inherit the visitor's real source.
		`${incoming} INSERT INTO visitors (site_id, visitor_id, first_seen_at, first_source, first_category, first_utm_source, first_utm_medium, first_utm_campaign, first_landing_page,
		 last_seen_at, last_source, last_category, last_utm_source, last_utm_campaign, country, city, device_type, os, browser, total_sessions, total_active_read_sec, max_scroll_pct)
		 SELECT e->>'$.sid', e->>'$.vid', e->>'$.createdAt', e->>'$.src', e->>'$.category', e->>'$.us', e->>'$.um', e->>'$.uc', e->>'$.n',
		 e->>'$.createdAt', e->>'$.src', e->>'$.category', e->>'$.us', e->>'$.uc', e->>'$.country', e->>'$.city', e->>'$.deviceType', e->>'$.os', e->>'$.browser', 1, e->>'$.dur', e->>'$.sd'
		 FROM incoming WHERE e->>'$.src' != '' AND e->>'$.t' != 'identify' ORDER BY e->>'$.createdAt'
		 ON CONFLICT (site_id, visitor_id) DO UPDATE SET
		 first_source = CASE WHEN last_seen_at = 0 OR excluded.first_seen_at < first_seen_at THEN excluded.first_source ELSE first_source END,
		 first_category = CASE WHEN last_seen_at = 0 OR excluded.first_seen_at < first_seen_at THEN excluded.first_category ELSE first_category END,
		 first_utm_source = CASE WHEN last_seen_at = 0 OR excluded.first_seen_at < first_seen_at THEN excluded.first_utm_source ELSE first_utm_source END,
		 first_utm_medium = CASE WHEN last_seen_at = 0 OR excluded.first_seen_at < first_seen_at THEN excluded.first_utm_medium ELSE first_utm_medium END,
		 first_utm_campaign = CASE WHEN last_seen_at = 0 OR excluded.first_seen_at < first_seen_at THEN excluded.first_utm_campaign ELSE first_utm_campaign END,
		 first_landing_page = CASE WHEN last_seen_at = 0 OR excluded.first_seen_at < first_seen_at THEN excluded.first_landing_page ELSE first_landing_page END,
		 first_seen_at = CASE WHEN last_seen_at = 0 THEN excluded.first_seen_at ELSE MIN(first_seen_at, excluded.first_seen_at) END,
		 last_source = CASE WHEN excluded.last_seen_at >= last_seen_at THEN excluded.last_source ELSE last_source END,
		 last_category = CASE WHEN excluded.last_seen_at >= last_seen_at THEN excluded.last_category ELSE last_category END,
		 last_utm_source = CASE WHEN excluded.last_seen_at >= last_seen_at THEN excluded.last_utm_source ELSE last_utm_source END,
		 last_utm_campaign = CASE WHEN excluded.last_seen_at >= last_seen_at THEN excluded.last_utm_campaign ELSE last_utm_campaign END,
		 country = CASE WHEN excluded.last_seen_at >= last_seen_at THEN excluded.country ELSE country END,
		 city = CASE WHEN excluded.last_seen_at >= last_seen_at THEN excluded.city ELSE city END,
		 last_seen_at = MAX(last_seen_at, excluded.last_seen_at), total_sessions = total_sessions + 1,
		 total_active_read_sec = total_active_read_sec + excluded.total_active_read_sec, max_scroll_pct = MAX(max_scroll_pct, excluded.max_scroll_pct)`,
		// Placeholder rows from an out-of-order handoff keep last_seen_at = 0 so the real landing touch still wins last_source.
		`${incoming} INSERT INTO visitors (site_id, visitor_id, first_seen_at, first_source, first_category, first_landing_page,
		 last_seen_at, last_source, last_category, country, city, device_type, os, browser, total_sessions, total_active_read_sec, max_scroll_pct)
		 SELECT e->>'$.sid', e->>'$.vid', e->>'$.createdAt', 'Direct (Typed/Bookmark)', 'Direct', e->>'$.n',
		 0, 'Direct (Typed/Bookmark)', 'Direct', e->>'$.country', e->>'$.city', e->>'$.deviceType', e->>'$.os', e->>'$.browser', 1, e->>'$.dur', e->>'$.sd'
		 FROM incoming WHERE e->>'$.src' = '' AND e->>'$.t' != 'identify' ORDER BY e->>'$.createdAt'
		 ON CONFLICT (site_id, visitor_id) DO UPDATE SET
		 last_seen_at = CASE WHEN last_seen_at > 0 THEN MAX(last_seen_at, excluded.first_seen_at) ELSE 0 END, total_sessions = total_sessions + 1,
		 total_active_read_sec = total_active_read_sec + excluded.total_active_read_sec, max_scroll_pct = MAX(max_scroll_pct, excluded.max_scroll_pct)`,
		// Capture ad click IDs + utm_content/utm_term for CAPI and creative-level attribution
		`${incoming} INSERT INTO visitor_click_ids (site_id, visitor_id, network, click_id, utm_content, utm_term, captured_at)
		 SELECT e->>'$.sid', e->>'$.vid', c.value->>'$.network', c.value->>'$.clickId', e->>'$.un', e->>'$.ut', e->>'$.createdAt'
		 FROM incoming, json_each(e, '$.cids') c WHERE true
		 ON CONFLICT (site_id, visitor_id, network) DO UPDATE SET
		 click_id = excluded.click_id,
		 utm_content = COALESCE(excluded.utm_content, visitor_click_ids.utm_content),
		 utm_term = COALESCE(excluded.utm_term, visitor_click_ids.utm_term),
		 captured_at = MAX(visitor_click_ids.captured_at, excluded.captured_at)`,
		// Cross-device identity stitching from edge-hashed grosslytics.identify() calls
		`${incoming} INSERT INTO visitor_identities (site_id, identity_hash, visitor_id, linked_at)
		 SELECT e->>'$.sid', e->>'$.n', e->>'$.vid', e->>'$.createdAt'
		 FROM incoming WHERE e->>'$.t' = 'identify' AND length(e->>'$.n') = 64
		 ON CONFLICT DO NOTHING`,
		`${incoming} UPDATE visitors AS v SET customer_email_hash = COALESCE(v.customer_email_hash, (
		 SELECT e->>'$.n' FROM incoming WHERE e->>'$.t' = 'identify' AND length(e->>'$.n') = 64 AND e->>'$.sid' = v.site_id AND e->>'$.vid' = v.visitor_id LIMIT 1
		 )) WHERE v.customer_email_hash IS NULL AND EXISTS (
		 SELECT 1 FROM incoming WHERE e->>'$.t' = 'identify' AND length(e->>'$.n') = 64 AND e->>'$.sid' = v.site_id AND e->>'$.vid' = v.visitor_id
		 )`,
		`${incoming} INSERT INTO events (site_id, visitor_id, session_id, event_type, event_name, source, referrer, scroll_depth, duration_sec, meta_json, created_at)
		 SELECT e->>'$.sid', e->>'$.vid', e->>'$.ses', e->>'$.t', e->>'$.n',
		 COALESCE(NULLIF(e->>'$.src', ''), (SELECT v.last_source FROM visitors v WHERE v.site_id = e->>'$.sid' AND v.visitor_id = e->>'$.vid'), 'Direct (Typed/Bookmark)'),
		 e->>'$.ref', e->>'$.sd', e->>'$.dur',
		 CASE WHEN e->>'$.src' = '' AND COALESCE(e->>'$.um', '') = '' THEN json_set(e->>'$.meta', '$._grosslytics.category', COALESCE((SELECT v.last_category FROM visitors v WHERE v.site_id = e->>'$.sid' AND v.visitor_id = e->>'$.vid'), 'Direct')) ELSE e->>'$.meta' END,
		 e->>'$.createdAt' FROM incoming WHERE e->>'$.t' != 'identify'`,
		`${incoming} UPDATE visitors AS v SET customer_email_hash = p.customer_email_hash FROM payment_records p
		 WHERE p.site_id = v.site_id AND p.visitor_id = v.visitor_id AND v.customer_email_hash IS NULL AND p.customer_email_hash IS NOT NULL
		 AND EXISTS (SELECT 1 FROM incoming WHERE e->>'$.sid' = v.site_id AND e->>'$.vid' = v.visitor_id)`,
		// A payment may beat the queued visit. Fill only missing attribution, using touches before payment.
		`${incoming} UPDATE payment_records AS p SET
		 first_touch_source = v.first_source, last_touch_source = v.last_source,
		 time_to_convert_hours = ROUND(MAX(0, p.created_at - v.first_seen_at) / 3600.0, 1),
		 buyer_read_sec = v.total_active_read_sec, buyer_scroll_pct = v.max_scroll_pct,
		 country = CASE WHEN p.country = 'XX' THEN v.country ELSE p.country END, city = COALESCE(p.city, v.city)
		 FROM visitors v WHERE p.site_id = v.site_id AND p.visitor_id = v.visitor_id AND p.first_touch_source = 'Unattributed'
		 AND v.last_seen_at > 0 AND v.first_seen_at <= p.created_at AND EXISTS (SELECT 1 FROM incoming WHERE e->>'$.sid' = p.site_id AND e->>'$.vid' = p.visitor_id)`,
	];
	if (hosted === true) statements.push(`${incoming} INSERT INTO hosted_event_usage (month, events)
		SELECT strftime('%Y-%m', e->>'$.createdAt', 'unixepoch'), COUNT(*) FROM incoming GROUP BY 1
		ON CONFLICT (month) DO UPDATE SET events = hosted_event_usage.events + excluded.events`);
	if (hosted === 'shared') statements.push(`${incoming} SELECT strftime('%Y-%m', e->>'$.createdAt', 'unixepoch') AS month, COUNT(*) AS events FROM incoming GROUP BY 1`);
	const results = await db.batch<{ month: string; events: number }>(statements.map((sql) => db.prepare(sql).bind(payload, attempt)));
	if (hosted !== 'shared') return [];
	return (results.at(-1)?.results ?? []).map((row) => ({ month: row.month, events: Number(row.events) }));
}
