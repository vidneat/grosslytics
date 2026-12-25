import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { requestSite } from './auth.js';
import { verifyWebhook } from './verify.js';
import { isBotRequest, originAllowed, parseDevice } from './routes/collect.js';
import { hashPassword, verifyPassword } from './routes/auth.js';

describe('Community Edition Edge API', () => {
	test('bot and origin guards work as expected', () => {
		expect(isBotRequest('Googlebot/2.1', {})).toBe(true);
		expect(isBotRequest('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36', {})).toBe(false);
		expect(originAllowed('https://blog.acme.io', 'acme.io', false)).toBe(true);
		expect(originAllowed('https://evil.example', 'acme.io', false)).toBe(false);
		expect(parseDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1').os).toBe('iOS');
	});

	test('owner password hashing verifies matching password and rejects wrong password', async () => {
		const hash = await hashPassword('correct-horse-battery');
		expect(await verifyPassword('correct-horse-battery', hash)).toBe(true);
		expect(await verifyPassword('wrong-password', hash)).toBe(false);
	});

	test('Stripe webhook verification rejects tampered signatures', async () => {
		const ok = await verifyWebhook('stripe', 'whsec_test', '{"id":"evt_1"}', new Headers({ 'stripe-signature': 't=1,v1=deadbeef' }));
		expect(ok).toBe(false);
	});

	test('requestSite rejects conflicting sites and resolves UUID token revocations', async () => {
		const app = new Hono<{ Bindings: { DB: D1Database } }>();
		app.all('*', async (c) => c.json({ site: await requestSite(c as never) }));
		const tokenId = '550e8400-e29b-41d4-a716-446655440000';
		const fakeDb = {
			prepare: () => ({ bind: (id: string) => ({ first: async () => (id === tokenId ? { site_id: 'gl_site_a' } : null) }) }),
		} as unknown as D1Database;
		const ask = (path: string, init?: RequestInit) => app.fetch(new Request('https://test.local' + path, init), { DB: fakeDb }).then((r) => r.json());
		expect(await ask('/api/mcp?siteId=gl_site_a&site=gl_site_b', { method: 'POST' })).toEqual({ site: null });
		expect(await ask('/api/stats/sites/gl_locked/share?siteId=gl_verified', { method: 'POST', body: '{}' })).toEqual({ site: null });
		expect(await ask('/api/stats/ad-spend?siteId=gl_verified', { method: 'POST', body: JSON.stringify({ siteId: 'gl_locked' }) })).toEqual({ site: null });
		expect(await ask('/api/stats/sites/%E0%A4%A/share', { method: 'POST', body: '{}' })).toEqual({ site: null });
		expect(await ask('/api/stats/tokens/' + tokenId + '/revoke', { method: 'POST' })).toEqual({ site: 'gl_site_a' });
	});
});
