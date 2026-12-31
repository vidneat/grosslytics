import { useEffect, useRef, useState } from 'react';
import type { DashboardData, DashCustomRange, DashFilter, DashMode, DashModel, DashRange, DashSale } from '@grosslytics/shared/dashboard';
import { formatMoney } from '@grosslytics/shared/money';
import { formatDuration } from '@grosslytics/shared/dashboard';
import type { JourneyStep } from './demo';

/** Where the edge API lives: PUBLIC_API_URL if set, else this site's own /api/* route (in development, astro.config proxies it to `wrangler dev`). */
export const DEFAULT_API = (import.meta.env?.PUBLIC_API_URL as string | undefined) || '';

export function trackerSnippet(siteId: string, api: string, scriptOrigin = api): string {
	const base = api.replace(/\/$/, '');
	return `<script defer src="${scriptOrigin.replace(/\/$/, '')}/g.js" data-site-id="${siteId}" data-api="${base}/api/event"></script>`;
}

export interface Connection {
	api: string;
	/** Empty when signed in with the dashboard password: the HttpOnly session cookie authenticates instead */
	token: string;
	siteId: string;
}

const KEY = 'gl_connection';
export const loadConnection = (): Connection | null => {
	try {
		const c = JSON.parse(localStorage.getItem(KEY) || 'null');
		if (c?.token) {
			localStorage.removeItem(KEY);
			return null;
		}
		return c?.api && typeof c.token === 'string' && c?.siteId ? c : null;
	} catch {
		return null;
	}
};

/** Resolve only after the API acknowledges the password session was cleared. */
export async function logout(api: string): Promise<void> {
	try {
		const response = await fetch(`${api.replace(/\/$/, '')}/api/auth/logout`, {
			method: 'POST',
			mode: 'same-origin',
			redirect: 'error',
			headers: { 'content-type': 'application/json' },
			body: '{}',
			signal: AbortSignal.timeout(8000),
		});
		if (response.ok && (await response.json())?.ok === true) return;
	} catch {}
	throw new Error('Could not confirm sign-out. Try again.');
}

export const saveConnection = (c: Connection | null) => (c && !c.token ? localStorage.setItem(KEY, JSON.stringify(c)) : localStorage.removeItem(KEY));
export const SESSION_EXPIRED_EVENT = 'grosslytics:session-expired';

class FooterRequiredError extends Error {}

export async function apiFetch<T>(c: Pick<Connection, 'api' | 'token'>, path: string, init?: RequestInit): Promise<T> {
	const url = new URL(c.api || location.origin);
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
		throw new Error('Connect to an HTTPS API address. Local development also supports HTTP on localhost.');
	}
	const token = c.token.trim();
	const headers = new Headers(init?.headers);
	if (!headers.has('content-type')) headers.set('content-type', 'application/json');
	if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
	const res = await fetch(`${c.api.replace(/\/$/, '')}${path}`, {
		...init,
		headers,
	});
	if (!res.ok) {
		if (res.status === 401) {
			if (!token) {
				// Session expired or signed out elsewhere: forget the site choice and return to sign-in without reloading in a loop
				if (typeof localStorage !== 'undefined') saveConnection(null);
				if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
			}
			throw new Error(token ? 'The API token was rejected.' : 'Your session has ended. Sign in again.');
		}
		const text = await res.text().catch(() => '');
		let msg = text;
		let footer = false;
		try {
			const body = JSON.parse(text);
			msg = body.error || text;
			footer = res.status === 403 && body.footer === true;
		} catch {}
		if (footer) throw new FooterRequiredError(msg);
		throw new Error(msg || `Request failed (${res.status}).`);
	}
	return res.json() as Promise<T>;
}

export interface SiteInfo {
	id: string;
	domain: string;
	name: string;
	shared: number;
	verifyDomain?: boolean;
	timezone?: string;
	/** Days raw visit data is kept; 0 is forever */
	retention?: number;
	/** Payment gateways with a webhook secret saved for this site */
	payments?: string[];
	/** Free self-hosted installs: true until the site's "Powered by Grosslytics" footer link is verified */
	locked?: boolean;
	/** Hosted Cloud sites that exceed the organization's current plan limit. */
	planPaused?: boolean;
}

/** A payment provider's last verified webhook and last failure (unix seconds) */
export interface WebhookHealth {
	gateway: string;
	lastEventAt: number | null;
	lastEvent: string | null;
	lastErrorAt: number | null;
	lastError: string | null;
}

type DashQ = { range: DashRange; custom?: DashCustomRange; model: DashModel; mode: DashMode; filters: DashFilter[]; funnelId?: string };

/** `range=…` plus the dates of a custom range, for any stats endpoint. */
export const rangeQuery = (range: DashRange, custom?: DashCustomRange) => new URLSearchParams({ range, ...(range === 'custom' ? custom : {}) });

const dashQuery = (q: DashQ) => {
	const p = rangeQuery(q.range, q.custom);
	p.set('model', q.model);
	p.set('mode', q.mode);
	if (q.funnelId) p.set('funnelId', q.funnelId);
	for (const f of q.filters) p.set(f.dim, f.value);
	return p;
};

/**
 * Loads dashboard data from the owner API.
 * Keeps the previous data on screen while a new filter loads, so the layout never jumps.
 */
export function useRemoteDashboard(
	target: { conn: Connection } | null,
	q: DashQ,
	refreshKey = 0,
) {
	const scope = target ? JSON.stringify(target) : '';
	const [state, setState] = useState<{ scope: string; data: DashboardData | null; error: string | null; loading: boolean; footer?: boolean }>({ scope, data: null, error: null, loading: !!target });
	const key = JSON.stringify([scope, q, refreshKey]);
	useEffect(() => {
		if (!target) {
			setState({ scope, data: null, error: null, loading: false });
			return;
		}
		const ctl = new AbortController();
		setState((s) => ({ scope, data: s.scope === scope ? s.data : null, error: null, loading: true }));
		const params = dashQuery(q);
		params.set('siteId', target.conn.siteId);
		const req = apiFetch<DashboardData>(target.conn, `/api/stats/dashboard?${params}`, { signal: ctl.signal });
		req.then(
			(data) => !ctl.signal.aborted && setState({ scope, data, error: null, loading: false }),
			(e: Error) => !ctl.signal.aborted && e.name !== 'AbortError' && setState((s) => ({ scope, data: s.scope === scope ? s.data : null, error: e.message || 'Could not reach the API.', loading: false, footer: e instanceof FooterRequiredError })),
		);
		return () => ctl.abort();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key]);
	return state.scope === scope ? state : { data: null, error: null, loading: !!target, footer: false };
}

interface JourneyEvent {
	eventType: 'pageview' | 'leave' | 'goal' | 'ai_crawl' | 'click';
	eventName: string;
	source: string;
	timestamp: number;
	durationSec: number;
	scrollDepth: number;
}

const stamp = (t: number) =>
	new Date(t * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', ' ·');

/** The buyer's recorded events, as timeline steps ending in the payment. */
export async function fetchJourney(conn: Connection, sale: DashSale): Promise<JourneyStep[]> {
	if (!sale.visitorId) return [];
	const { events } = await apiFetch<{ events: JourneyEvent[] }>(conn, `/api/stats/journey/${encodeURIComponent(sale.visitorId)}?siteId=${encodeURIComponent(conn.siteId)}`);
	let lastSource = '';
	const steps: JourneyStep[] = events
		.filter((e) => e.timestamp <= sale.at + 60 && e.eventType !== 'click')
		.map((e) => {
			const newSource = e.source !== lastSource;
			lastSource = e.source;
			const kind = e.eventType === 'leave' ? 'leave' : e.eventType === 'goal' ? 'goal' : 'visit';
			const what = kind === 'leave' ? `Left ${e.eventName}` : kind === 'goal' ? `Goal: ${e.eventName}` : `Viewed ${e.eventName}`;
			const detail = kind === 'leave' && e.durationSec ? `${formatDuration(e.durationSec)} read · ${e.scrollDepth}% scrolled` : '';
			return { t: stamp(e.timestamp), kind, what, src: kind === 'visit' && newSource ? e.source : '', detail };
		});
	const amount = formatMoney(sale.gross, sale.currency ?? 'USD', 2);
	steps.push({ t: stamp(sale.at), kind: 'pay', what: `Paid ${amount} with ${sale.gateway}`, src: '', detail: sale.plan });
	return steps;
}

export interface LiveEntry {
	id: string;
	cc: string;
	city: string;
	page: string;
	src: string;
	at: number;
	sale?: number;
	lat?: number;
	lon?: number;
	intentScore?: number;
	intentTier?: 'cold' | 'warm' | 'hot';
}

/** Owner live feed over the SiteLiveHub WebSocket: presence plus sales. Reconnects with backoff. */
export function useLiveSocket(conn: Connection | null) {
	const scope = conn ? JSON.stringify(conn) : '';
	// `sales` counts every sale message; `entries` keeps only the newest 8, so it can't be used to notice a new sale
	const [state, setState] = useState<{ scope: string; online: number | null; hot: number; entries: LiveEntry[]; sales: number }>({ scope, online: null, hot: 0, entries: [], sales: 0 });
	const retry = useRef(0);
	useEffect(() => {
		setState({ scope, online: null, hot: 0, entries: [], sales: 0 });
		retry.current = 0;
		if (!conn) return;
		let ws: WebSocket | null = null;
		let timer: ReturnType<typeof setTimeout>;
		let closed = false;
		let pending: any;
		let flush: ReturnType<typeof setTimeout> | undefined;
		let first = true; // the snapshot sent on connect shows immediately
		const reconnect = () => {
			if (!closed) timer = setTimeout(open, Math.min(30_000, 1000 * 2 ** retry.current++));
		};
		const open = async () => {
			const site = encodeURIComponent(conn.siteId);
			try {
				const { ticket } = await apiFetch<{ ticket: string }>(conn, `/api/stats/live-ticket?siteId=${site}`);
				if (closed) return;
				const url = `${conn.api.replace(/^http/, 'ws').replace(/\/$/, '')}/api/stats/live?siteId=${site}`;
				ws = new WebSocket(url, ['grosslytics-live', ticket]);
			} catch {
				reconnect();
				return;
			}
			ws.onopen = () => (retry.current = 0);
			ws.onmessage = (m) => {
				if (closed) return;
				const msg = JSON.parse(String(m.data));
				if (msg.type === 'presence') {
					// A busy site sends one of these per page view, and each update redraws the whole dashboard: keep the newest and apply at most one a second
					pending = msg;
					flush ??= setTimeout(() => {
						flush = undefined;
						const latest = pending;
						setState((current) => {
							const sales = current.entries.filter((e) => e.sale);
							const visits: LiveEntry[] = latest.recentVisitors.map((v: any) => ({
								id: `${v.visitorId}-${v.timestamp}`,
								cc: v.country,
								city: v.city,
								page: v.page,
								src: v.source,
								at: v.timestamp / 1000,
								lat: v.lat,
								lon: v.lon,
								intentScore: v.intentScore,
								intentTier: v.intentTier,
							}));
							return { ...current, scope, online: latest.onlineVisitors, hot: latest.hotVisitors ?? 0, entries: [...sales, ...visits].sort((a, b) => b.at - a.at).slice(0, 8) };
						});
					}, first ? 0 : 1000);
					first = false;
				} else if (msg.type === 'sale') {
					setState((current) => ({ ...current, sales: current.sales + 1, entries: [{ id: `sale-${msg.timestamp}`, cc: msg.country, city: '', page: msg.planName || '', src: msg.lastTouchSource, at: msg.timestamp / 1000, sale: msg.grossAmountCents }, ...current.entries].slice(0, 8) }));
				}
			};
			ws.onclose = () => {
				if (closed) return;
				timer = setTimeout(open, Math.min(30_000, 1000 * 2 ** retry.current++));
			};
		};
		open();
		return () => {
			closed = true;
			clearTimeout(timer);
			clearTimeout(flush);
			ws?.close();
		};
	}, [scope]);
	return state.scope === scope ? state : { online: null, hot: 0, entries: [], sales: 0 };
}
