import { ingestEvents } from '@grosslytics/db-d1';
import type { EnrichedEvent } from '@grosslytics/shared/types';
import type { Bindings } from './env.js';

/** Queue receipts, raw events and counters commit together in one D1 batch. */
export async function handleQueueBatch(
	batch: Pick<MessageBatch<EnrichedEvent>, 'messages' | 'ackAll'>,
	env: Bindings,
): Promise<void> {
	if (batch.messages.length === 0) return;
	try {
		await ingestEvents(env.DB, batch.messages);
		batch.ackAll();
	} catch (err) {
		console.error('Queue batch ingestion failure:', err);
		for (const msg of batch.messages) {
			msg.retry();
		}
	}
}

/** Queue retries and gateway webhook retries are over within days, so receipts older than this can't stop a duplicate any more. */
export const RECEIPT_DAYS = 14;

export function retentionRounds(env: Bindings, fallback: number): number {
	const rounds = Number(env.RETENTION_PRUNE_ROUNDS);
	return Number.isInteger(rounds) && rounds > 0 && rounds <= 250 ? rounds : fallback;
}

/**
 * Deletes events older than each site's retention setting, 2,000 rows per query, at most `rounds` queries per run.
 * Payments and the visitors table are not touched, so revenue and attribution survive.
 */
export async function pruneEvents(db: D1Database, rounds: number, now = Math.floor(Date.now() / 1000)): Promise<void> {
	const size = 2000;
	const { results } = await db.prepare(`
		SELECT r.site_id FROM site_retention r
		WHERE EXISTS (SELECT 1 FROM events e WHERE e.site_id = r.site_id AND e.created_at < ? - r.days * 86400)
		ORDER BY r.site_id <= COALESCE((SELECT site_id FROM retention_cursor WHERE id = 1), ''), r.site_id
		LIMIT ?
	`).bind(now, rounds).all<{ site_id: string }>();
	const del = db.prepare(`
		DELETE FROM events WHERE id IN (
			SELECT e.id FROM events e JOIN site_retention r USING (site_id)
			WHERE e.site_id = ? AND e.created_at < ? - r.days * 86400
			ORDER BY e.created_at, e.id LIMIT ?
		)
	`);
	const checkpoint = db.prepare('INSERT INTO retention_cursor VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET site_id = excluded.site_id');
	let pending = results.map(({ site_id }) => site_id);
	while (rounds > 0 && pending.length) {
		const next: string[] = [];
		for (const site of pending) {
			if (rounds === 0) break;
			const [removed] = await db.batch([del.bind(site, now, size), checkpoint.bind(site)]);
			rounds--;
			if (removed!.meta.changes >= size) next.push(site);
		}
		pending = next;
	}
	const lag = await db.prepare(`
		SELECT MAX(?1 - r.days * 86400 - (
			SELECT MIN(created_at) FROM events WHERE site_id = r.site_id
		)) AS seconds FROM site_retention r
	`).bind(now).first<{ seconds: number | null }>();
	const oldestExpiredSeconds = lag?.seconds ?? 0;
	if (oldestExpiredSeconds > 86400) console.warn('Analytics retention backlog', { oldestExpiredSeconds });
}

export async function cleanup(db: D1Database, now = Math.floor(Date.now() / 1000), receiptRounds = 50): Promise<void> {
	const cutoff = now - RECEIPT_DAYS * 86400;
	const chunk = 2000;
	const delReceipts = db.prepare(
		'DELETE FROM processed_messages WHERE message_id IN (SELECT message_id FROM processed_messages WHERE processed_at < ? ORDER BY processed_at, message_id LIMIT ?)',
	);
	for (let i = 0; i < receiptRounds; i++) {
		const res = await delReceipts.bind(cutoff, chunk).run();
		if ((res.meta.changes ?? 0) < chunk) break;
	}
	await db.batch([
		db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM account_sessions WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM live_tickets WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM email_proofs WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM site_crawl_keys WHERE site_id NOT IN (SELECT site_id FROM sites)'),
		db.prepare('DELETE FROM alert_deliveries WHERE sent_at < ?').bind(now - 90 * 86400),
		db.prepare(
			'DELETE FROM ai_costs WHERE id IN (SELECT a.id FROM ai_costs a LEFT JOIN site_retention r USING (site_id) WHERE a.created_at < ? - COALESCE(r.days, 365) * 86400 ORDER BY a.created_at, a.id LIMIT 2000)',
		).bind(now),
	]);
}

/** Daily best-effort FX sync into `fx_rates` (falls back to built-in rates if offline). */
export async function refreshFxRates(db: D1Database, fetchImpl: typeof fetch = fetch, now = Math.floor(Date.now() / 1000)): Promise<number> {
	try {
		const res = await fetchImpl('https://api.frankfurter.dev/v1/latest?base=USD', { signal: AbortSignal.timeout(5000) });
		if (!res.ok) return 0;
		const body = (await res.json()) as { rates?: Record<string, unknown> };
		const entries = Object.entries(body.rates ?? {}).filter(([k, v]) => /^[A-Z]{3}$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0);
		if (!entries.length) return 0;
		const stmt = db.prepare('INSERT INTO fx_rates (currency, usd_rate, updated_at) VALUES (?, ?, ?) ON CONFLICT (currency) DO UPDATE SET usd_rate = excluded.usd_rate, updated_at = excluded.updated_at');
		await db.batch([stmt.bind('USD', 1, now), ...entries.map(([k, v]) => stmt.bind(k, v as number, now))]);
		return entries.length;
	} catch {
		return 0;
	}
}
