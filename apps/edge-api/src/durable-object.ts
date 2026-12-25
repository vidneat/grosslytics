import { DurableObject } from 'cloudflare:workers';
import { PRESENCE_TTL_MS } from '@grosslytics/shared/constants';
import type { LivePresenceUpdate, LiveSaleUpdate, LiveUpdate } from '@grosslytics/shared/types';
import type { Bindings } from './env.js';
import { liveAuthorized, type LiveGrant } from './live-auth.js';

const MAX_VISITORS = 5_000;
const AUTH_CACHE_MS = 30_000;
const PRESENCE_BROADCAST_MS = 1_000;

interface VisitorPresence {
	visitorId: string;
	page: string;
	source: string;
	country: string;
	city: string;
	timestamp: number;
}

export class SiteLiveHub extends DurableObject<Bindings> {
	private visitors = new Map<string, VisitorPresence>();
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
			for (const v of stored) this.visitors.set(v.visitorId, v);
			if (overflow.length) await this.deleteKeys(overflow.map((v) => `v:${v.visitorId}`));
			if (this.visitors.size) await this.armAlarm();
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
			const data = (await request.json()) as VisitorPresence;
			this.visitors.delete(data.visitorId);
			this.visitors.set(data.visitorId, data);
			const evicted: string[] = [];
			while (this.visitors.size > MAX_VISITORS) {
				const oldest = this.visitors.keys().next().value;
				if (oldest === undefined) break;
				this.visitors.delete(oldest);
				evicted.push(`v:${oldest}`);
			}
			await this.ctx.storage.put(`v:${data.visitorId}`, data);
			if (evicted.length) await this.deleteKeys(evicted);
			await this.armAlarm();
			await this.schedulePresenceBroadcast();
			return new Response('OK', { status: 200 });
		}

		// 3. Internal sale notification from payment webhooks
		if (url.pathname === '/internal/sale' && request.method === 'POST') {
			const sale = (await request.json()) as LiveSaleUpdate;
			await this.broadcast(sale, true);
			return new Response('OK', { status: 200 });
		}

		return new Response('Not found', { status: 404 });
	}

	/** Evicts stale visitors older than 5 minutes */
	async alarm(): Promise<void> {
		const now = Date.now();
		for (const [key, exp] of this.authCache) if (exp <= now) this.authCache.delete(key);
		const cutoff = now - PRESENCE_TTL_MS;
		const stale: string[] = [];
		for (const [id, v] of this.visitors.entries()) {
			if (v.timestamp < cutoff) {
				this.visitors.delete(id);
				stale.push(`v:${id}`);
			}
		}
		if (stale.length) await this.deleteKeys(stale);

		if (stale.length) {
			await this.broadcastPresence(true);
		} else {
			await this.authorizedSockets(true);
		}

		// Only while someone is online: an idle hub must not wake every minute forever
		if (this.visitors.size || this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(Date.now() + 60_000);
	}

	/** Starts the eviction alarm unless one is already pending. */
	private async armAlarm(): Promise<void> {
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 60_000);
	}

	// One storage call per 128 keys (the API's limit) instead of one awaited call per visitor after a traffic spike
	private async deleteKeys(keys: string[]): Promise<void> {
		for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
	}

	webSocketClose(ws: WebSocket, code: number, reason: string): void {
		ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
	}

	private buildPresenceMessage(): LivePresenceUpdate {
		const recent = Array.from(this.visitors.values())
			.sort((a, b) => b.timestamp - a.timestamp)
			.slice(0, 20);

		return {
			type: 'presence',
			onlineVisitors: this.visitors.size,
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

