import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Bindings } from '../env.js';
import { hasSession, hashToken, isMaster, SESSION_COOKIE } from '../auth.js';
import { clientKey, limited } from '../limits.js';

export const authRoute = new Hono<{ Bindings: Bindings }>();
authRoute.use('*', bodyLimit({ maxSize: 8192 }));
type C = Context<{ Bindings: Bindings }>;

const ITERATIONS = 100_000;
const SESSION_SECONDS = 30 * 86400;
const hex = (b: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const now = () => Math.floor(Date.now() / 1000);

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<string> {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
	return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}
export async function hashPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	return `pbkdf2$${ITERATIONS}$${hex(salt)}$${await pbkdf2(password, salt, ITERATIONS)}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const [, iter, salt, want] = stored.split('$');
	if (!iter || !salt || !want) return false;
	return isMaster(await pbkdf2(password, unhex(salt), Number(iter)), want);
}

async function startSession(c: C) {
	const id = hex(crypto.getRandomValues(new Uint8Array(32)));
	const idHash = await hashToken(id);
	await c.env.DB.prepare('INSERT INTO sessions (id_hash, expires_at) VALUES (?, ?)').bind(idHash, now() + SESSION_SECONDS).run();
	setCookie(c, SESSION_COOKIE, id, {
		path: '/api',
		httpOnly: true,
		sameSite: 'Strict',
		secure: new URL(c.req.url).protocol === 'https:',
		maxAge: SESSION_SECONDS,
	});
}

const readBody = async (c: C) => {
	if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) return {};
	return ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
};
const owner = (db: D1Database) =>
	db.prepare('SELECT password_hash FROM owner_auth WHERE id = 1').first<{ password_hash: string }>();

authRoute.get('/status', async (c) => {
	const row = await owner(c.env.DB);
	return c.json({ passwordSet: !!row, signedIn: !!row && (await hasSession(c)) }, 200, { 'Cache-Control': 'no-store' });
});

authRoute.post('/setup', async (c) => {
	const { setupKey, password } = await readBody(c);
	if (!c.env.API_TOKEN) return c.json({ error: 'API_TOKEN is not configured on this API.' }, 503);
	if (typeof setupKey !== 'string' || !setupKey || !(await isMaster(setupKey, c.env.API_TOKEN))) return c.json({ error: 'That is not this API’s API_TOKEN.' }, 401);
	if (typeof password !== 'string' || password.length < 10 || password.length > 200) return c.json({ error: 'Use a password of at least 10 characters.' }, 400);
	await c.env.DB.batch([
		c.env.DB.prepare(
			'INSERT INTO owner_auth (id, password_hash) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET password_hash = excluded.password_hash, failed_count = 0, locked_until = 0, updated_at = unixepoch()',
		).bind(await hashPassword(password)),
		c.env.DB.prepare('DELETE FROM sessions'),
	]);
	await startSession(c);
	return c.json({ ok: true });
});

authRoute.post('/login', async (c) => {
	if (c.env.ENVIRONMENT === 'production' && !c.env.LOGIN_LIMITER) return c.json({ error: 'Sign-in rate limiting is not configured.' }, 503);
	if (await limited(c.env.LOGIN_LIMITER, clientKey(c.req.raw))) {
		return c.json({ error: 'Too many sign-in attempts from this network. Try again in a minute.' }, 429);
	}
	const { password } = await readBody(c);
	const row = await owner(c.env.DB);
	if (!row) return c.json({ error: 'Set a password first.' }, 409);
	if (typeof password !== 'string' || password.length > 200 || !(await verifyPassword(password, row.password_hash))) return c.json({ error: 'Wrong password.' }, 401);
	await c.env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now()).run();
	await startSession(c);
	return c.json({ ok: true });
});

authRoute.post('/logout', async (c) => {
	const id = getCookie(c, SESSION_COOKIE);
	if (id) {
		await c.env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await hashToken(id)).run();
	}
	deleteCookie(c, SESSION_COOKIE, { path: '/api' });
	return c.json({ ok: true });
});
