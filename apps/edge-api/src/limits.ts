import type { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { hashToken, SESSION_COOKIE } from './auth.js';
import type { Bindings, RateLimiter } from './env.js';

export function clientKey(request: Request): string {
	return request.headers.get('cf-connecting-ip') || 'unknown';
}

export async function limited(limiter: RateLimiter | undefined, key: string): Promise<boolean> {
	return !!limiter && !(await limiter.limit({ key })).success;
}

const FLOOD_LIMITED = /^\/api\/(stats|mcp|share|webhooks|billing|kelviq)(?:\/|$)/;

/**
 * Flood guard for routes without a limit of their own: 300 requests a minute per source IP and scope, 6,000 per source IP.
 * Payment providers and hosted AI clients send many customers' requests from a few IPs, so the lower limit
 * is per site (webhooks), sign-in (dashboard, MCP) or page (the rest), never per IP alone.
 */
export async function floodLimit(c: Context<{ Bindings: Bindings }>, next: Next) {
	const area = FLOOD_LIMITED.exec(c.req.path)?.[1];
	if (!area || c.req.method === 'OPTIONS') return next();
	const scope = area === 'stats' || area === 'mcp' ? c.req.header('authorization') || getCookie(c, SESSION_COOKIE) || ''
		: area === 'webhooks' ? `${c.req.path}?${c.req.query('siteId') ?? ''}`
		: c.req.path.toLowerCase();
	const source = `${area}:${clientKey(c.req.raw)}`;
	// Hashed: the scope can be a credential, or any length.
	if (await limited(c.env.INGEST_SITE_LIMITER, source) || await limited(c.env.INGEST_SOURCE_LIMITER, `${source}:${await hashToken(scope)}`)) {
		return c.json({ error: 'Too many requests. Try again in a minute.' }, 429, { 'Retry-After': '60' });
	}
	return next();
}
