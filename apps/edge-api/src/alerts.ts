import { queryDashboard } from '@grosslytics/db-d1';
import { formatMoney } from '@grosslytics/shared/money';
import { tzOffsetSec } from '@grosslytics/shared/attribution';
import type { Bindings } from './env.js';
import { sendTransactionalEmail } from './email-proof.js';
import { isPublicHostname, resolvesPublicly } from './domains.js';
import { decryptSiteSecret } from './site-secrets.js';

export const ALERT_CHANNELS = ['slack', 'telegram', 'discord', 'email', 'webhook'] as const;
export type AlertChannel = (typeof ALERT_CHANNELS)[number];
export const ALERT_EVENTS = ['sale', 'refund', 'digest', 'anomaly'] as const;
export type AlertEventKind = (typeof ALERT_EVENTS)[number];

export interface AlertRow {
	id: string;
	site_id: string;
	channel: AlertChannel;
	name: string;
	target_masked: string;
	events_csv: string;
	min_amount_cents: number;
	digest_weekday: number;
	enabled: number;
	created_at: number;
}

export interface SaleAlertPayload {
	kind: 'sale' | 'refund';
	paymentId: string;
	domain: string;
	gateway: string;
	grossCents: number;
	feeCents: number;
	netCents: number;
	currency: string;
	planName: string;
	firstTouch: string;
	lastTouch: string;
	country: string;
	isRenewal: boolean;
	hoursToConvert: number;
	customerEmailMasked?: string;
	/** Refunds: what this refund gave back, out of what the customer paid (tax included). */
	refundedCents?: number;
	chargedCents?: number;
	/** Set for a refund by amount, so each one on a sale is alerted. */
	refundId?: string;
}

const enc = new TextEncoder();

async function hmacHex(secret: string, body: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
	return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeDiscord(text: string): string {
	return text.replace(/[\\*_~`|<>[\]]/g, '\\$&');
}

/** Validates destination URL/token format per channel and rejects non-HTTPS or non-public targets. */
export function validateAlertTarget(channel: AlertChannel, raw: string): { ok: true; normalized: string; masked: string } | { ok: false; error: string } {
	const value = raw.trim();
	if (!value || value.length > 1024) return { ok: false, error: 'Enter a valid destination.' };

	if (channel === 'slack') {
		try {
			const u = new URL(value);
			if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^hooks\.slack(?:-gov)?\.com$/.test(u.hostname) || !u.pathname.startsWith('/services/')) {
				return { ok: false, error: 'Use a Slack Incoming Webhook URL (https://hooks.slack.com/services/…).' };
			}
			return { ok: true, normalized: u.href, masked: `${u.hostname}/…/${value.slice(-4)}` };
		} catch {
			return { ok: false, error: 'Invalid Slack webhook URL.' };
		}
	}

	if (channel === 'discord') {
		try {
			const u = new URL(value);
			if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^(?:canary\.|ptb\.)?discord(?:app)?\.com$/.test(u.hostname) || !u.pathname.startsWith('/api/webhooks/')) {
				return { ok: false, error: 'Use a Discord webhook URL (https://discord.com/api/webhooks/…).' };
			}
			return { ok: true, normalized: u.href, masked: `${u.hostname}/…/${value.slice(-4)}` };
		} catch {
			return { ok: false, error: 'Invalid Discord webhook URL.' };
		}
	}

	if (channel === 'telegram') {
		// Format: <botToken>|<chatId> (bot token itself contains a colon)
		const sep = value.indexOf('|');
		const botToken = sep === -1 ? '' : value.slice(0, sep).trim();
		const chatId = sep === -1 ? '' : value.slice(sep + 1).trim();
		if (!/^\d{6,15}:[A-Za-z0-9_-]{20,80}$/.test(botToken) || !/^-?\d{4,20}$/.test(chatId)) {
			return { ok: false, error: 'Use botToken|chatId (e.g. 123456:ABC-DEF…|-1001234567890).' };
		}
		return { ok: true, normalized: `${botToken}|${chatId}`, masked: `Telegram chat …${chatId.slice(-4)}` };
	}

	if (channel === 'email') {
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value) || value.length > 254) {
			return { ok: false, error: 'Enter a valid email address.' };
		}
		const [local, host] = value.split('@');
		return { ok: true, normalized: value.toLowerCase(), masked: `${local?.[0] ?? '*'}***@${host}` };
	}

	// Generic outbound webhook: https://url or https://url|signingSecret
	const pipe = value.indexOf('|');
	const rawUrl = pipe === -1 ? value : value.slice(0, pipe).trim();
	const secret = pipe === -1 ? '' : value.slice(pipe + 1).trim();
	try {
		if (rawUrl.includes('#')) return { ok: false, error: 'Webhook URL must be a public https:// endpoint.' };
		const u = new URL(rawUrl);
		if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash || !isPublicHostname(u.hostname)) {
			return { ok: false, error: 'Webhook URL must be a public https:// endpoint.' };
		}
		if (secret && secret.length < 8) {
			return { ok: false, error: 'Webhook signing secret must be at least 8 characters.' };
		}
		return {
			ok: true,
			normalized: secret ? `${u.href}|${secret}` : u.href,
			masked: `${u.hostname}${u.pathname.slice(0, 18)}${u.pathname.length > 18 ? '…' : ''}`,
		};
	} catch {
		return { ok: false, error: 'Invalid webhook URL.' };
	}
}

async function deliverToChannel(
	env: Bindings,
	channel: AlertChannel,
	target: string,
	content: {
		event: string;
		title: string;
		summary: string;
		fields: Array<[string, string]>;
		json: Record<string, unknown>;
	},
	fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
	if (channel === 'email') {
		const rows = content.fields.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#666">${escapeHtml(k)}</td><td style="padding:4px 0;font-weight:600">${escapeHtml(v)}</td></tr>`).join('');
		return sendTransactionalEmail(
			env,
			{
				to: target,
				subject: content.title,
				html: `<h2 style="margin:0 0 8px">${escapeHtml(content.title)}</h2><p style="margin:0 0 12px;color:#333">${escapeHtml(content.summary)}</p><table>${rows}</table>`,
			},
			fetchImpl,
		);
	}

	if (channel === 'slack') {
		const res = await fetchImpl(target, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				text: `${escapeHtml(content.title)} — ${escapeHtml(content.summary)}`,
				blocks: [
					{ type: 'header', text: { type: 'plain_text', text: content.title.slice(0, 150) } },
					{ type: 'section', text: { type: 'mrkdwn', text: escapeHtml(content.summary) } },
					{
						type: 'section',
						fields: content.fields.slice(0, 10).map(([k, v]) => ({ type: 'mrkdwn', text: `*${escapeHtml(k)}*\n${escapeHtml(v)}` })),
					},
				],
			}),
		});
		const status = res.status;
		await res.body?.cancel();
		return res.ok ? { ok: true, status } : { ok: false, status, error: `Slack HTTP ${status}` };
	}

	if (channel === 'discord') {
		const res = await fetchImpl(target, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				content: escapeDiscord(content.title),
				allowed_mentions: { parse: [] },
				embeds: [{
					title: escapeDiscord(content.title).slice(0, 256),
					description: escapeDiscord(content.summary),
					color: content.event === 'refund' ? 0xd94848 : 0x16a34a,
					fields: content.fields.slice(0, 10).map(([name, value]) => ({ name: escapeDiscord(name), value: escapeDiscord(value), inline: true })),
					timestamp: new Date().toISOString(),
				}],
			}),
		});
		const status = res.status;
		await res.body?.cancel();
		return res.ok ? { ok: true, status } : { ok: false, status, error: `Discord HTTP ${status}` };
	}

	if (channel === 'telegram') {
		const sep = target.indexOf('|');
		const botToken = target.slice(0, sep);
		const chatId = target.slice(sep + 1);
		const lines = [
			`<b>${escapeHtml(content.title)}</b>`,
			escapeHtml(content.summary),
			'',
			...content.fields.map(([k, v]) => `• <b>${escapeHtml(k)}:</b> ${escapeHtml(v)}`),
		];
		const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ chat_id: chatId, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true }),
		});
		const status = res.status;
		await res.body?.cancel();
		return res.ok ? { ok: true, status } : { ok: false, status, error: `Telegram HTTP ${status}` };
	}

	// Outbound signed webhook
	const pipe = target.indexOf('|');
	const url = pipe === -1 ? target : target.slice(0, pipe);
	const secret = pipe === -1 ? '' : target.slice(pipe + 1);
	if (env.ENVIRONMENT === 'production' && !(await resolvesPublicly(new URL(url).hostname))) {
		return { ok: false, error: 'Webhook host must resolve publicly.' };
	}
	const payload = JSON.stringify({ event: content.event, timestamp: Math.floor(Date.now() / 1000), data: content.json });
	const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Grosslytics-Alerts/1.0' };
	if (secret) {
		const ts = Math.floor(Date.now() / 1000);
		headers['x-grosslytics-signature'] = `t=${ts},v1=${await hmacHex(secret, `${ts}.${payload}`)}`;
	}
	const res = await fetchImpl(url, {
		method: 'POST',
		redirect: 'manual',
		signal: AbortSignal.timeout(5000),
		headers,
		body: payload,
	});
	const status = res.status;
	await res.body?.cancel();
	return res.ok ? { ok: true, status } : { ok: false, status, error: `Webhook HTTP ${status}` };
}

function formatSaleContent(sale: SaleAlertPayload) {
	const cur = sale.currency.toUpperCase();
	const gross = formatMoney(sale.grossCents, cur, 2);
	const fee = formatMoney(sale.feeCents, cur, 2);
	const net = formatMoney(sale.netCents, cur, 2);
	const isRefund = sale.kind === 'refund';
	const refunded = formatMoney(sale.refundedCents ?? sale.grossCents, cur, 2);
	const charged = formatMoney(sale.chargedCents ?? sale.grossCents, cur, 2);
	const title = isRefund
		? `Refund on ${sale.domain}: -${refunded}`
		: `${sale.isRenewal ? 'Renewal' : 'New sale'} on ${sale.domain}: ${net} net`;
	const summary = isRefund
		? `${refunded} of ${charged} was refunded on ${sale.planName} (${sale.gateway}).`
		: `${gross} gross − ${fee} fees = ${net} kept via ${sale.gateway} (${sale.planName}).`;
	const fields: Array<[string, string]> = [
		...(isRefund ? [['Refunded', `${refunded} of ${charged}`]] : [['Net kept', net], ['Gross / Fees', `${gross} / ${fee}`]]) as Array<[string, string]>,
		['First touch', sale.firstTouch],
		['Last touch', sale.lastTouch],
		['Gateway', sale.gateway],
		['Plan', sale.planName],
	];
	if (sale.hoursToConvert > 0) fields.push(['Time to convert', `${sale.hoursToConvert}h`]);
	if (sale.country && sale.country !== 'XX') fields.push(['Country', sale.country]);
	if (sale.customerEmailMasked) fields.push(['Buyer', sale.customerEmailMasked]);
	return { event: isRefund ? 'refund' : 'sale', title, summary, fields, json: sale as unknown as Record<string, unknown> };
}

/** Dispatches real-time sale or refund alerts for a site with per-alert idempotency. */
export async function dispatchSaleAlert(
	env: Bindings,
	siteId: string,
	sale: SaleAlertPayload,
	fetchImpl: typeof fetch = fetch,
): Promise<number> {
	const { results: alerts } = await env.DB.prepare(
		'SELECT * FROM site_alerts WHERE site_id = ? AND enabled = 1',
	).bind(siteId).all<AlertRow>();
	if (!alerts.length) return 0;

	const content = formatSaleContent(sale);
	let sent = 0;
	for (const alert of alerts) {
		const subscribed = alert.events_csv.split(',').map((s) => s.trim());
		if (!subscribed.includes(sale.kind)) continue;
		if (sale.kind === 'sale' && sale.grossCents < alert.min_amount_cents) continue;

		const dedupKey = `${sale.kind}:${alert.id}:${sale.paymentId}${sale.refundId ? `:${sale.refundId}` : ''}`;
		const claimed = await env.DB.prepare(
			"INSERT INTO alert_deliveries (dedup_key, site_id, alert_id, status, http_status) VALUES (?, ?, ?, 'failed', 0) ON CONFLICT DO NOTHING",
		).bind(dedupKey, siteId, alert.id).run();
		if (!claimed.meta.changes) continue;

		try {
			const secretRow = await env.DB.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?')
				.bind(siteId, `alert:${alert.id}`).first<{ secret: string }>();
			if (!secretRow) continue;
			const target = await decryptSiteSecret(env, siteId, `alert:${alert.id}`, secretRow.secret);
			const res = await deliverToChannel(env, alert.channel, target, content, fetchImpl);
			await env.DB.prepare('UPDATE alert_deliveries SET status = ?, http_status = ? WHERE dedup_key = ? AND site_id = ?')
				.bind(res.ok ? 'sent' : 'failed', res.status ?? 0, dedupKey, siteId).run();
			if (res.ok) sent++;
		} catch {
			// Best-effort delivery; delivery row remains marked failed
		}
	}
	return sent;
}

/** Looks up a refunded payment by gateway reference and dispatches refund alerts best-effort. Without `refund`, the whole payment was refunded. */
export async function dispatchRefundAlert(
	env: Bindings,
	siteId: string,
	gateway: string,
	referenceId: string,
	refund?: { id: string; amountCents: number },
): Promise<number> {
	const row = await env.DB.prepare(
		`SELECT p.payment_id, p.gross_amount_cents, p.fee_amount_cents, p.net_amount_cents, p.currency, p.plan_name,
		 p.first_touch_source, p.last_touch_source, p.country, p.is_renewal, p.time_to_convert_hours, p.customer_email_masked, s.domain,
		 COALESCE(a.charged_cents, p.gross_amount_cents) AS charged_cents,
		 COALESCE((SELECT SUM(amount_cents) FROM payment_partial_refunds pr WHERE pr.site_id = p.site_id AND pr.gateway = p.gateway AND pr.payment_id = p.payment_id), 0) AS ledger_cents
		 FROM payment_records p JOIN sites s ON s.site_id = p.site_id
		 LEFT JOIN payment_audit a ON a.site_id = p.site_id AND a.gateway = p.gateway AND a.payment_id = p.payment_id
		 LEFT JOIN payment_references r ON r.site_id = p.site_id AND r.gateway = p.gateway AND r.payment_id = p.payment_id
		 WHERE p.site_id = ? AND p.gateway = ? AND (p.payment_id = ? OR r.reference_id = ?) LIMIT 1`,
	).bind(siteId, gateway, referenceId, referenceId).first<{
		payment_id: string; gross_amount_cents: number; fee_amount_cents: number; net_amount_cents: number; currency: string;
		plan_name: string | null; first_touch_source: string; last_touch_source: string; country: string | null;
		is_renewal: number; time_to_convert_hours: number; customer_email_masked: string | null; domain: string; charged_cents: number; ledger_cents: number;
	}>();
	if (!row) return 0;
	// A full refund or dispute after a partial refund only takes back what was left. The ledger already holds this refund, except for Stripe.
	const left = row.charged_cents - Math.max(0, row.ledger_cents - (refund?.amountCents ?? 0));
	const refundedCents = Math.min(refund?.amountCents ?? left, left);
	if (refundedCents <= 0) return 0;
	return dispatchSaleAlert(env, siteId, {
		kind: 'refund',
		paymentId: row.payment_id,
		domain: row.domain,
		gateway,
		grossCents: row.gross_amount_cents,
		feeCents: row.fee_amount_cents,
		netCents: row.net_amount_cents,
		currency: row.currency,
		planName: row.plan_name || 'Payment',
		firstTouch: row.first_touch_source,
		lastTouch: row.last_touch_source,
		country: row.country || 'XX',
		isRenewal: Boolean(row.is_renewal),
		hoursToConvert: row.time_to_convert_hours,
		customerEmailMasked: row.customer_email_masked ?? undefined,
		refundedCents,
		chargedCents: row.charged_cents,
		refundId: refund?.id,
	});
}

/** Dispatches an Autonomous Profit Guard anomaly alert to all enabled channels subscribed to `anomaly`. */
export async function dispatchAnomalyAlert(
	env: Bindings,
	siteId: string,
	incident: {
		id: string;
		domain: string;
		currency: string;
		metric: string;
		direction: 'drop' | 'spike';
		severity: 'info' | 'warn' | 'critical';
		baselineValue: number;
		observedValue: number;
		estImpactCents: number;
		diagnosis: string;
	},
	fetchImpl: typeof fetch = fetch,
): Promise<number> {
	const { results: alerts } = await env.DB.prepare(
		"SELECT * FROM site_alerts WHERE site_id = ? AND enabled = 1 AND events_csv LIKE '%anomaly%'",
	).bind(siteId).all<AlertRow>();
	if (!alerts.length) return 0;

	const title = `[${incident.severity.toUpperCase()}] ${incident.metric.replace('_', ' ')} ${incident.direction} on ${incident.domain}`;
	const fields: Array<[string, string]> = [
		['Metric', `${incident.metric} (${incident.direction})`],
		['Observed vs baseline', `${incident.observedValue.toFixed(2)} vs ${incident.baselineValue.toFixed(2)}`],
		['Est. profit impact', incident.estImpactCents ? formatMoney(incident.estImpactCents, incident.currency, 2) : '—'],
	];
	let sent = 0;
	for (const alert of alerts) {
		const dedupKey = `anomaly:${alert.id}:${incident.id}`;
		const claimed = await env.DB.prepare(
			"INSERT INTO alert_deliveries (dedup_key, site_id, alert_id, status, http_status) VALUES (?, ?, ?, 'failed', 0) ON CONFLICT DO NOTHING",
		).bind(dedupKey, siteId, alert.id).run();
		if (!claimed.meta.changes) continue;
		try {
			const secretRow = await env.DB.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?')
				.bind(siteId, `alert:${alert.id}`).first<{ secret: string }>();
			if (!secretRow) continue;
			const target = await decryptSiteSecret(env, siteId, `alert:${alert.id}`, secretRow.secret);
			const res = await deliverToChannel(env, alert.channel, target, {
				event: 'anomaly',
				title,
				summary: incident.diagnosis,
				fields,
				json: incident as unknown as Record<string, unknown>,
			}, fetchImpl);
			await env.DB.prepare('UPDATE alert_deliveries SET status = ?, http_status = ? WHERE dedup_key = ? AND site_id = ?')
				.bind(res.ok ? 'sent' : 'failed', res.status ?? 0, dedupKey, siteId).run();
			if (res.ok) sent++;
		} catch {}
	}
	return sent;
}

/** Sends a test sale alert immediately through the configured channel. */
export async function dispatchTestAlert(
	env: Bindings,
	siteId: string,
	alertId: string,
	fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
	const alert = await env.DB.prepare('SELECT * FROM site_alerts WHERE id = ? AND site_id = ?')
		.bind(alertId, siteId).first<AlertRow>();
	if (!alert) return { ok: false, error: 'Alert not found.' };
	const site = await env.DB.prepare('SELECT domain, currency FROM sites WHERE site_id = ?')
		.bind(siteId).first<{ domain: string; currency: string | null }>();
	const secretRow = await env.DB.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?')
		.bind(siteId, `alert:${alert.id}`).first<{ secret: string }>();
	if (!secretRow) return { ok: false, error: 'Alert destination secret missing.' };
	const target = await decryptSiteSecret(env, siteId, `alert:${alert.id}`, secretRow.secret);
	const sample: SaleAlertPayload = {
		kind: 'sale',
		paymentId: `test_${Date.now()}`,
		domain: site?.domain || siteId,
		gateway: 'stripe',
		grossCents: 4900,
		feeCents: 172,
		netCents: 4728,
		currency: (site?.currency || 'USD').toLowerCase(),
		planName: 'Test Alert (Pro)',
		firstTouch: 'chatgpt.com (AI)',
		lastTouch: 'Direct (Typed/Bookmark)',
		country: 'US',
		isRenewal: false,
		hoursToConvert: 4.2,
		customerEmailMasked: 't***@example.com',
	};
	return deliverToChannel(env, alert.channel, target, formatSaleContent(sample), fetchImpl);
}

/** Sends weekly 7-day profit digests for enabled alerts matching today's site-local weekday. */
export async function runWeeklyDigests(
	env: Bindings,
	db: D1Database = env.DB,
	now = Math.floor(Date.now() / 1000),
	fetchImpl: typeof fetch = fetch,
	allowedSiteIds?: ReadonlySet<string>,
): Promise<number> {
	const { results: rows } = await db.prepare(
		"SELECT a.*, s.domain, COALESCE(s.timezone, 'UTC') AS timezone FROM site_alerts a JOIN sites s ON s.site_id = a.site_id WHERE a.enabled = 1 AND a.events_csv LIKE '%digest%' ORDER BY a.created_at, a.id",
	).all<AlertRow & { domain: string; timezone: string }>();
	if (!rows.length) return 0;

	// shortcut: caps one cron run at 40 outbound digest requests to stay inside Workers Free's 50-subrequest limit; fan out via queue at scale.
	const MAX_DIGESTS_PER_RUN = 40;
	let sent = 0;
	let attempted = 0;
	const siteDashCache = new Map<string, Awaited<ReturnType<typeof queryDashboard>>>();
	for (const row of rows) {
		if (allowedSiteIds && !allowedSiteIds.has(row.site_id)) continue;
		if (attempted >= MAX_DIGESTS_PER_RUN) break;
		const localSec = now + tzOffsetSec(row.timezone, now);
		const localDate = new Date(localSec * 1000);
		const weekday = localDate.getUTCDay(); // 0=Sun, 1=Mon...6=Sat
		if (weekday !== row.digest_weekday) continue;
		const weekKey = `${localDate.getUTCFullYear()}-${String(localDate.getUTCMonth() + 1).padStart(2, '0')}-${String(localDate.getUTCDate()).padStart(2, '0')}`;
		const dedupKey = `digest:${row.id}:${weekKey}`;
		const claimed = await db.prepare(
			"INSERT INTO alert_deliveries (dedup_key, site_id, alert_id, status, http_status) VALUES (?, ?, ?, 'failed', 0) ON CONFLICT DO NOTHING",
		).bind(dedupKey, row.site_id, row.id).run();
		if (!claimed.meta.changes) continue;
		attempted++;

		try {
			let d = siteDashCache.get(row.site_id);
			if (!d) {
				d = await queryDashboard(db, row.site_id, { range: '7d', model: 'first', mode: 'profit', filters: [], now });
				siteDashCache.set(row.site_id, d);
			}
			const topSource = [...d.sources].sort((a, b) => b.revenue - a.revenue)[0];
			const aiRev = d.sources.filter((s) => s.cat === 'AI Search').reduce((sum, s) => sum + s.revenue, 0);
			const pct = d.prev.revenue > 0 ? `${Math.round(((d.totals.revenue - d.prev.revenue) / d.prev.revenue) * 100)}%` : '—';
			const secretRow = await db.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?')
				.bind(row.site_id, `alert:${row.id}`).first<{ secret: string }>();
			if (!secretRow) continue;
			const target = await decryptSiteSecret(env, row.site_id, `alert:${row.id}`, secretRow.secret);
			const res = await deliverToChannel(
				env,
				row.channel,
				target,
				{
					event: 'digest',
					title: `Weekly profit digest for ${row.domain}: ${formatMoney(d.totals.revenue, d.currency)}`,
					summary: `Last 7 days: ${d.totals.sales} sales, ${d.totals.visitors.toLocaleString('en-US')} visitors (${pct} vs prior 7d).`,
					fields: [
						['Net profit', formatMoney(d.totals.revenue, d.currency)],
						['Gross / Fees', `${formatMoney(d.totals.gross, d.currency)} / ${formatMoney(d.totals.fee, d.currency)}`],
						['Sales / Visitors', `${d.totals.sales} / ${d.totals.visitors.toLocaleString('en-US')}`],
						['Top channel', topSource ? `${topSource.label} (${formatMoney(topSource.revenue, d.currency)})` : '—'],
						['AI Search profit', formatMoney(aiRev, d.currency)],
						['Ad spend', formatMoney(d.totals.ad, d.currency)],
					],
					json: { domain: row.domain, currency: d.currency, totals: d.totals, prev: d.prev },
				},
				fetchImpl,
			);
			await db.prepare('UPDATE alert_deliveries SET status = ?, http_status = ? WHERE dedup_key = ? AND site_id = ?')
				.bind(res.ok ? 'sent' : 'failed', res.status ?? 0, dedupKey, row.site_id).run();
			if (res.ok) sent++;
		} catch {
			// Best-effort digest delivery
		}
	}
	return sent;
}
