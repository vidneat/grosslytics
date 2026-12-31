import { DurableObject } from 'cloudflare:workers';
import { PRESENCE_TTL_MS } from '@grosslytics/shared/constants';
import type { IntentTier, LivePresenceUpdate, LiveSaleUpdate, LiveUpdate } from '@grosslytics/shared/types';
import type { Bindings } from './env.js';
import { liveAuthorized, type LiveGrant } from './live-auth.js';

const MAX_VISITORS = 5_000;
const AUTH_CACHE_MS = 30_000;
const PRESENCE_BROADCAST_MS = 1_000;
const LEAVE_GRACE_MS = 15_000;
const REPLAY_BUCKET_MS = 15 * 60_000;
const REPLAY_MAX_BUCKETS = 32; // 8 hours
const PRICING_PATH = /\/(pricing|plans|checkout|upgrade|billing|buy|subscribe|demo)/i;

interface VisitorPresence {
	visitorId: string;
	page: string;
	source: string;
	country: string;
	city: string;
	timestamp: number;
	leftAt?: number;
	lat?: number;
	lon?: number;
	pagesViewed?: number;
	viewedPricing?: boolean;
	maxScrollPct?: number;
	readSec?: number;
	goalCount?: number;
	intentScore?: number;
	intentTier?: IntentTier;
}

type PresencePing = VisitorPresence & { eventType?: 'pageview' | 'leave' | 'goal'; sd?: number; dur?: number };

export function computeVisitorIntent(v: Pick<VisitorPresence, 'viewedPricing' | 'goalCount' | 'readSec' | 'maxScrollPct' | 'pagesViewed'>): { score: number; tier: IntentTier } {
	const raw =
		(v.viewedPricing ? 35 : 0) +
		Math.min(25, (v.goalCount ?? 0) * 20) +
		Math.min(20, Math.round((v.readSec ?? 0) / 6)) +
		Math.min(10, Math.round((v.maxScrollPct ?? 0) / 10)) +
		((v.pagesViewed ?? 1) > 1 ? 10 : 0);
	const score = Math.max(0, Math.min(100, raw));
	return { score, tier: score >= 65 ? 'hot' : score >= 35 ? 'warm' : 'cold' };
}

export class SiteLiveHub extends DurableObject<Bindings> {
	private visitors = new Map<string, VisitorPresence>();
	private replay = new Map<number, Map<string, number>>();
	private authCache = new Map<string, number>();
	private lastPresenceSentAt = 0;
	private presenceTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(ctx: DurableObjectState, env: Bindings) {
		super(ctx, env);
		this.ctx.blockConcurrencyWhile(async () => {
			// Memory is wiped whenever the hub hibernates, so presence lives in storage
			const stored = Array.from((await this.ctx.storage.list<VisitorPresence>({ prefix: 'v:' })).values())
				.sort((a, b) => a.timestamp - b.timestamp);
			const overflow = stored.length > MAX_VISITORS ? stored.splice(0, stored.length - MAX_VISITORS) : [];
			let earliest: number | undefined;
			for (const v of stored) {
				this.visitors.set(v.visitorId, v);
				if (v.leftAt != null) earliest = earliest == null ? v.leftAt + LEAVE_GRACE_MS : Math.min(earliest, v.leftAt + LEAVE_GRACE_MS);
			}
			if (overflow.length) await this.deleteKeys(overflow.map((v) => `v:${v.visitorId}`));
			const replayEntries = await this.ctx.storage.list<Record<string, number>>({ prefix: 'r:' });
			const cutoff = Date.now() - REPLAY_MAX_BUCKETS * REPLAY_BUCKET_MS;
			const oldBuckets: string[] = [];
			for (const [k, pts] of replayEntries) {
				const at = Number(k.slice(2));
				if (!Number.isFinite(at) || at < cutoff) oldBuckets.push(k);
				else this.replay.set(at, new Map(Object.entries(pts)));
			}
			if (oldBuckets.length) await this.deleteKeys(oldBuckets);
			if (this.visitors.size) await this.armAlarm(earliest);
		});
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		// 1. WebSocket upgrade for founder dashboard islands
		if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
			const raw = request.headers.get('x-grosslytics-live-grant');
			if (!raw) return new Response('Unauthorized', { status: 401 });
			const grant = JSON.parse(raw) as LiveGrant;
			if (!(await liveAuthorized(this.env, grant))) return new Response('Unauthorized', { status: 401 });
			if (this.ctx.getWebSockets().length >= 50) return new Response('Too many live connections', { status: 429 });
			this.authCache.set(JSON.stringify(grant), Date.now() + AUTH_CACHE_MS);
			const pair = new WebSocketPair();
			const [client, server] = [pair[0], pair[1]];

			// Cloudflare WebSocket Hibernation API: zero idle billing
			this.ctx.acceptWebSocket(server);
			server.serializeAttachment(grant);
			await this.armAlarm();

			// Send immediate initial presence snapshot
			server.send(JSON.stringify(this.buildPresenceMessage()));

			return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': 'grosslytics-live' } });
		}

		// 2. Internal presence ping from POST /api/event
		if (url.pathname === '/internal/presence' && request.method === 'POST') {
			const data = (await request.json()) as PresencePing;
			const now = Date.now();
			const rawPrev = this.visitors.get(data.visitorId);
			const prev = rawPrev && !this.isExpired(rawPrev, now) ? rawPrev : undefined;
			const eventType = data.eventType ?? 'pageview';
			// Never resurrect an already-evicted or expired visitor when a stale tab finally closes.
			if (eventType === 'leave' && !prev) return new Response('OK', { status: 200 });
			const isLeave = eventType === 'leave';
			// A delayed leave from an older page or reload must not overwrite a newer page or mark it departed.
			const leavesCurrentPage = isLeave && (!data.page || data.page === prev!.page) && data.timestamp >= prev!.timestamp;
			const page = isLeave ? prev!.page : data.page || prev?.page || '/';
			const lat = typeof data.lat === 'number' && Number.isFinite(data.lat) ? data.lat : prev?.lat;
			const lon = typeof data.lon === 'number' && Number.isFinite(data.lon) ? data.lon : prev?.lon;
			const next: VisitorPresence = {
				visitorId: data.visitorId,
				page,
				source: data.source || prev?.source || 'Direct',
				country: data.country || prev?.country || 'XX',
				city: data.city || prev?.city || '',
				timestamp: isLeave ? prev!.timestamp : data.timestamp,
				...(leavesCurrentPage ? { leftAt: data.timestamp } : !isLeave ? {} : prev?.leftAt != null ? { leftAt: prev.leftAt } : {}),
				...(lat != null && lon != null ? { lat, lon } : {}),
				pagesViewed: (prev?.pagesViewed ?? 0) + (eventType === 'pageview' ? 1 : prev ? 0 : 1),
				viewedPricing: Boolean(prev?.viewedPricing || PRICING_PATH.test(page)),
				maxScrollPct: Math.max(prev?.maxScrollPct ?? 0, typeof data.sd === 'number' ? Math.min(100, Math.max(0, data.sd)) : 0),
				readSec: (prev?.readSec ?? 0) + (isLeave && typeof data.dur === 'number' ? Math.min(3600, Math.max(0, Math.round(data.dur))) : 0),
				goalCount: (prev?.goalCount ?? 0) + (eventType === 'goal' ? 1 : 0),
			};
			const intent = computeVisitorIntent(next);
			next.intentScore = intent.score;
			next.intentTier = intent.tier;

			this.visitors.delete(next.visitorId);
			this.visitors.set(next.visitorId, next);
			const evicted: string[] = [];
			while (this.visitors.size > MAX_VISITORS) {
				const oldest = this.visitors.keys().next().value;
				if (oldest === undefined) break;
				this.visitors.delete(oldest);
				evicted.push(`v:${oldest}`);
			}
			await this.ctx.storage.put(`v:${next.visitorId}`, next);
			if (evicted.length) await this.deleteKeys(evicted);

			// Record 0.5-degree quantized coordinates into rolling 15m replay buckets only when geo is present
			if (eventType === 'pageview' && lat != null && lon != null) {
				const bucket = Math.floor(next.timestamp / REPLAY_BUCKET_MS) * REPLAY_BUCKET_MS;
				let cells = this.replay.get(bucket);
				if (!cells) {
					cells = new Map();
					this.replay.set(bucket, cells);
				}
				const key = `${Math.round(lat * 2) / 2},${Math.round(lon * 2) / 2}`;
				if (cells.has(key) || cells.size < 200) {
					cells.set(key, (cells.get(key) ?? 0) + 1);
					await this.ctx.storage.put(`r:${bucket}`, Object.fromEntries(cells));
				}
			}

			await this.armAlarm(leavesCurrentPage ? data.timestamp + LEAVE_GRACE_MS : undefined);
			await this.schedulePresenceBroadcast();
			return new Response('OK', { status: 200 });
		}

		// 2b. Internal 8-hour geo replay read
		if (url.pathname === '/internal/replay' && request.method === 'GET') {
			const cutoff = Date.now() - REPLAY_MAX_BUCKETS * REPLAY_BUCKET_MS;
			const buckets = [...this.replay.entries()]
				.filter(([at]) => at >= cutoff)
				.sort(([a], [b]) => a - b)
				.map(([at, cells]) => ({
					at,
					points: [...cells.entries()].map(([k, count]) => {
						const [lat, lon] = k.split(',').map(Number);
						return { lat: lat!, lon: lon!, count };
					}),
				}));
			return new Response(JSON.stringify({ buckets }), { status: 200, headers: { 'content-type': 'application/json' } });
		}

		// 3. Internal sale notification from payment webhooks
		if (url.pathname === '/internal/sale' && request.method === 'POST') {
			const sale = (await request.json()) as LiveSaleUpdate;
			await this.broadcast(sale, true);
			return new Response('OK', { status: 200 });
		}

		return new Response('Not found', { status: 404 });
	}

	private isExpired(v: VisitorPresence, now: number): boolean {
		return v.timestamp < now - PRESENCE_TTL_MS || (v.leftAt != null && v.leftAt + LEAVE_GRACE_MS <= now);
	}

	/** Evicts stale visitors older than 5 minutes or departed past the 15s grace window */
	async alarm(): Promise<void> {
		const now = Date.now();
		for (const [key, exp] of this.authCache) if (exp <= now) this.authCache.delete(key);
		const stale: string[] = [];
		let nextWake = now + 60_000;
		for (const [id, v] of this.visitors.entries()) {
			if (this.isExpired(v, now)) {
				this.visitors.delete(id);
				stale.push(`v:${id}`);
			} else if (v.leftAt != null) {
				nextWake = Math.min(nextWake, v.leftAt + LEAVE_GRACE_MS);
			}
		}
		const replayCutoff = now - REPLAY_MAX_BUCKETS * REPLAY_BUCKET_MS;
		for (const at of this.replay.keys()) {
			if (at < replayCutoff) {
				this.replay.delete(at);
				stale.push(`r:${at}`);
			}
		}
		if (stale.length) await this.deleteKeys(stale);

		if (stale.length) {
			await this.broadcastPresence(true);
		} else {
			await this.authorizedSockets(true);
		}

		// Only while someone is online: an idle hub must not wake every minute forever
		if (this.visitors.size || this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(Math.max(now + 1_000, nextWake));
	}

	/** Starts (or pulls earlier) the eviction alarm unless a sooner alarm is already pending. */
	private async armAlarm(target?: number): Promise<void> {
		const now = Date.now();
		const desired = Math.max(now + 1_000, target ?? now + 60_000);
		const current = await this.ctx.storage.getAlarm();
		if (current === null || desired < current) await this.ctx.storage.setAlarm(desired);
	}

	// One storage call per 128 keys (the API's limit) instead of one awaited call per visitor after a traffic spike
	private async deleteKeys(keys: string[]): Promise<void> {
		for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
	}

	webSocketClose(ws: WebSocket, code: number, reason: string): void {
		ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
	}

	private buildPresenceMessage(): LivePresenceUpdate {
		const now = Date.now();
		const active: VisitorPresence[] = [];
		let hotVisitors = 0;
		for (const v of this.visitors.values()) {
			if (this.isExpired(v, now)) continue;
			active.push(v);
			if (v.intentTier === 'hot') hotVisitors++;
		}
		const recent = active
			.sort((a, b) => b.timestamp - a.timestamp)
			.slice(0, 20)
			.map((v) => ({
				visitorId: v.visitorId,
				page: v.page,
				source: v.source,
				country: v.country,
				city: v.city,
				timestamp: v.timestamp,
				...(v.lat != null && v.lon != null ? { lat: v.lat, lon: v.lon } : {}),
				...(v.intentScore != null ? { intentScore: v.intentScore, intentTier: v.intentTier } : {}),
			}));

		return {
			type: 'presence',
			onlineVisitors: active.length,
			hotVisitors,
			recentVisitors: recent,
		};
	}

	private async broadcastPresence(fresh: boolean): Promise<void> {
		if (this.presenceTimer !== null) {
			clearTimeout(this.presenceTimer);
			this.presenceTimer = null;
		}
		// Nobody watching: don't sort every online visitor on each page view just to throw the message away
		if (!this.ctx.getWebSockets().length) return;
		this.lastPresenceSentAt = Date.now();
		await this.broadcast(this.buildPresenceMessage(), fresh);
	}

	private async schedulePresenceBroadcast(): Promise<void> {
		if (!this.ctx.getWebSockets().length) return;
		const wait = this.lastPresenceSentAt + PRESENCE_BROADCAST_MS - Date.now();
		if (wait <= 0) {
			await this.broadcastPresence(false);
			return;
		}
		if (this.presenceTimer === null) {
			this.presenceTimer = setTimeout(() => {
				this.presenceTimer = null;
				if (!this.ctx.getWebSockets().length) return;
				this.lastPresenceSentAt = Date.now();
				void this.broadcast(this.buildPresenceMessage(), false);
			}, wait);
		}
	}

	private async authorizedSockets(fresh: boolean): Promise<WebSocket[]> {
		const checks = new Map<string, Promise<boolean>>();
		const sockets = this.ctx.getWebSockets();
		const now = Date.now();
		const allowed = await Promise.all(sockets.map(async (socket) => {
			const grant = socket.deserializeAttachment() as LiveGrant | null;
			if (grant) {
				const key = JSON.stringify(grant);
				if (!fresh && (this.authCache.get(key) ?? 0) > now) return true;
				let result = checks.get(key);
				if (!result) {
					result = liveAuthorized(this.env, grant).catch(() => false).then((ok) => {
						if (ok) this.authCache.set(key, Date.now() + AUTH_CACHE_MS);
						else this.authCache.delete(key);
						return ok;
					});
					checks.set(key, result);
				}
				if (await result) return true;
			}
			try { socket.close(1008, 'Access expired'); } catch {}
			return false;
		}));
		return sockets.filter((_, index) => allowed[index]);
	}

	webSocketMessage(ws: WebSocket): void {
		// Live presence feed is server-push only; close clients sending unexpected/flooded frames.
		try { ws.close(1008, 'Client messages not accepted'); } catch {}
	}

	private async broadcast(msg: LiveUpdate, fresh: boolean): Promise<void> {
		const payload = JSON.stringify(msg);
		const sockets = await this.authorizedSockets(fresh);
		for (let i = 0; i < sockets.length; i++) {
			try {
				sockets[i]!.send(payload);
			} catch {
				// Socket closed or dead
			}
		}
	}
}

