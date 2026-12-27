import { queryChannelStats } from './dashboard.js';
import type {
	ChannelStats,
	BuyerJourneyEvent,
	AttributionModel,
} from '@grosslytics/shared/types';

export interface SiteRow {
	siteId: string;
	domain: string;
	name: string;
	timezone: string | null;
	currency: string | null;
	publicShareEnabled: number | null;
	createdAt: number | null;
}

export interface BuyerRow {
	visitorId: string;
	customerEmailHash: string | null;
	firstSeenAt: number;
	firstSource: string;
	lastSource: string;
	country: string | null;
	city: string | null;
	totalActiveReadSec: number | null;
	maxScrollPct: number | null;
}

const BUYER_COLS = `visitor_id AS visitorId, customer_email_hash AS customerEmailHash,
	first_seen_at AS firstSeenAt, first_source AS firstSource, last_source AS lastSource,
	country, city, total_active_read_sec AS totalActiveReadSec, max_scroll_pct AS maxScrollPct`;

/**
 * Typed D1 reads for webhooks, the channel API and MCP. Writes go through ingestEvents and applyPaymentEvent.
 */
export class D1StorageAdapter {
	constructor(private readonly d1: D1Database) {}

	/** Site row (per-site webhook secrets, share flag). */
	async getSite(siteId: string): Promise<SiteRow | undefined> {
		const row = await this.d1.prepare(
			`SELECT site_id AS siteId, domain, name, timezone, currency,
			 public_share_enabled AS publicShareEnabled, created_at AS createdAt
			 FROM sites WHERE site_id = ? LIMIT 1`,
		).bind(siteId).first<SiteRow>();
		return row ?? undefined;
	}

	/**
	 * Finds the buyer's visitor record by visitor ID, falling back to email hash (renewals).
	 * When matched by visitor ID, links the email hash so future renewals attribute too.
	 */
	async findBuyer(siteId: string, visitorId?: string, emailHash?: string, before?: number): Promise<BuyerRow | undefined> {
		const cutoff = before ?? null;
		if (visitorId) {
			const row = await this.d1.prepare(
				`SELECT ${BUYER_COLS} FROM visitors WHERE site_id = ? AND visitor_id = ? AND (? IS NULL OR first_seen_at <= ?) LIMIT 1`,
			).bind(siteId, visitorId, cutoff, cutoff).first<BuyerRow>();
			if (row) {
				if (emailHash && row.customerEmailHash !== emailHash) {
					await this.d1.prepare(
						'UPDATE visitors SET customer_email_hash = ? WHERE site_id = ? AND visitor_id = ?',
					).bind(emailHash, siteId, visitorId).run();
				}
				return row;
			}
		}
		if (!emailHash) return undefined;
		const row = await this.d1.prepare(
			`SELECT ${BUYER_COLS} FROM visitors WHERE site_id = ? AND customer_email_hash = ? AND (? IS NULL OR first_seen_at <= ?) ORDER BY first_seen_at LIMIT 1`,
		).bind(siteId, emailHash, cutoff, cutoff).first<BuyerRow>();
		if (row) return row;
		const stitched = await this.d1.prepare(
			`SELECT ${BUYER_COLS} FROM visitors WHERE site_id = ? AND visitor_id IN (SELECT visitor_id FROM visitor_identities WHERE site_id = ? AND identity_hash = ?) AND (? IS NULL OR first_seen_at <= ?) ORDER BY first_seen_at LIMIT 1`,
		).bind(siteId, siteId, emailHash, cutoff, cutoff).first<BuyerRow>();
		return stitched ?? undefined;
	}

	queryChannelStats(siteId: string, startTime: number, endTime: number, model: AttributionModel): Promise<ChannelStats[]> {
		return queryChannelStats(this.d1, siteId, startTime, endTime, model);
	}

	/**
	 * Get buyer journey for a specific visitor — ordered event timeline.
	 */
	async getBuyerJourney(siteId: string, visitorId: string): Promise<BuyerJourneyEvent[]> {
		// shortcut: the newest 2,000 events only, so one visitor with thousands of click events can't fill the Worker's memory; page it if anyone needs older steps
		const { results } = await this.d1.prepare(
			`SELECT event_type AS eventType, event_name AS eventName, source,
			 created_at AS timestamp, duration_sec AS durationSec, scroll_depth AS scrollDepth
			 FROM events WHERE site_id = ? AND visitor_id = ? ORDER BY created_at DESC LIMIT 2000`,
		).bind(siteId, visitorId).all<{
			eventType: string;
			eventName: string;
			source: string;
			timestamp: number | null;
			durationSec: number | null;
			scrollDepth: number | null;
		}>();

		return results.reverse().map((r) => ({
			eventType: r.eventType as BuyerJourneyEvent['eventType'],
			eventName: r.eventName,
			source: r.source,
			timestamp: r.timestamp ?? 0,
			durationSec: r.durationSec ?? 0,
			scrollDepth: r.scrollDepth ?? 0,
		}));
	}
}

