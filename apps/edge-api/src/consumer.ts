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

export async function cleanup(db: D1Database, now = Math.floor(Date.now() / 1000)): Promise<void> {
	await db.batch([
		db.prepare('DELETE FROM processed_messages WHERE processed_at < ?').bind(now - RECEIPT_DAYS * 86400),
		db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM account_sessions WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM live_tickets WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM email_proofs WHERE expires_at <= ?').bind(now),
		db.prepare('DELETE FROM site_crawl_keys WHERE site_id NOT IN (SELECT site_id FROM sites)'),
	]);
}
