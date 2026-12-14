import { describe, expect, test } from 'bun:test';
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
});
