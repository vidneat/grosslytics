import type { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Bindings } from './env.js';
import { redeemLiveTicket, type LiveGrant } from './live-auth.js';

declare module 'hono' {
	interface ContextVariableMap {
		liveGrant: LiveGrant;
		oauthSites?: Array<{ siteId: string; domain: string }>;
		mcpWritable?: boolean;
	}
}

export const TOKEN_PREFIX = 'gl_pat_';
export const SESSION_COOKIE = 'gl_session';

const sha256Hex = async (s: string) =>
	Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, '0')).join('');

export function newTokenSecret(): string {
	return TOKEN_PREFIX + Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => b.toString(16).padStart(2, '0')).join('');
}
export const hashToken = sha256Hex;

export async function isMaster(given: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([given, expected].map((x) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(x))));
	const x = new Uint8Array(a!);
	const y = new Uint8Array(b!);
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
	return diff === 0;
}

export async function hasSession(c: Context<{ Bindings: Bindings }>): Promise<boolean> {
	const id = getCookie(c, SESSION_COOKIE);
	if (!id) return false;
	const row = await c.env.DB.prepare('SELECT 1 AS ok FROM sessions WHERE id_hash = ? AND expires_at > ?')
		.bind(await sha256Hex(id), Math.floor(Date.now() / 1000))
		.first();
	return !!row;
}

export async function requestSite(c: Context<{ Bindings: Bindings }>): Promise<string | null> {
	const named = new Set<string>();
	const add = (x: unknown) => typeof x === 'string' && named.add(x);
	const decode = (s: string) => {
		try {
			return decodeURIComponent(s);
		} catch {
			return null;
		}
	};
	add(c.req.query('siteId'));
	add(c.req.query('site'));
	const path = c.req.path;
	const inPath = path.match(/^\/api\/stats\/sites\/([^/]+)\//)?.[1];
	if (inPath) {
		const id = decode(inPath);
		if (!id) return null;
		add(id);
	}
	const token = path.match(/^\/api\/stats\/tokens\/([^/]+)\/revoke$/)?.[1];
	if (token) {
		const id = decode(token);
		if (!id) return null;
		const row = await c.env.DB.prepare('SELECT site_id FROM api_tokens WHERE id = ?').bind(id).first<{ site_id: string }>();
		if (!row) return null;
		add(row.site_id);
	}
	if (c.req.method !== 'GET') {
		const body = (await c.req.raw.clone().json().catch(() => null)) as { siteId?: unknown } | null;
		add(body?.siteId);
	}
	return named.size === 1 ? [...named][0]! : null;
}

export async function requireToken(
	c: Context<{ Bindings: Bindings }>,
	next: Next,
): Promise<Response | void> {
	const expected = c.env.API_TOKEN;
	const given = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? '';
	if (!expected) return c.text('API_TOKEN not configured', 503);
	const siteId = c.req.query('siteId');
	if (c.req.path === '/api/stats/live') {
		if (!siteId || c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('WebSocket upgrade required', 400);
		const grant = await redeemLiveTicket(c.env, c.req.raw, siteId);
		if (!grant) return c.text('Unauthorized', 401);
		c.set('liveGrant', grant);
		return next();
	}
	const issueTicket = c.req.path === '/api/stats/live-ticket' && c.req.method === 'GET' && !!siteId;
	if (given && (await isMaster(given, expected))) {
		if (issueTicket) c.set('liveGrant', { kind: 'master', hash: await hashToken(given), siteId });
		c.set('mcpWritable', true);
		return next();
	}

	if (!given.startsWith(TOKEN_PREFIX)) {
		const csrfOk = c.req.method === 'GET' || /^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '');
		if (!csrfOk) return c.text('Unauthorized', 401);
		if (await hasSession(c)) {
			if (issueTicket) c.set('liveGrant', { kind: 'owner', hash: await hashToken(getCookie(c, SESSION_COOKIE)!), siteId });
			c.set('mcpWritable', true);
			return next();
		}
		return c.text('Unauthorized', 401);
	}

	const row = await c.env.DB.prepare('SELECT id, site_id, last_used_at FROM api_tokens WHERE token_hash = ?')
		.bind(await sha256Hex(given))
		.first<{ id: string; site_id: string; last_used_at: number | null }>();
	if (!row) return c.text('Unauthorized', 401);

	const reqPath = c.req.path;
	const isMcp = reqPath.startsWith('/api/mcp');
	const readOnly = isMcp || (c.req.method === 'GET' && !/^\/api\/stats\/(tokens|sites)(\/|$)/.test(reqPath));
	if (!readOnly || (await requestSite(c)) !== row.site_id) return c.text('This token can only read its own site', 403);
	if (issueTicket) c.set('liveGrant', { kind: 'pat', hash: await hashToken(given), siteId });

	const now = Math.floor(Date.now() / 1000);
	if (!row.last_used_at || row.last_used_at < now - 60) {
		await c.env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(now, row.id).run();
	}
	await next();
}
