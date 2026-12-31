import { test, expect } from 'bun:test';
import * as v from 'valibot';
import {
	calculateGatewayFee,
	calculateNetRevenue,
	maskEmail,
} from './fees.js';
import {
	timeToConvertHours,
	classifySourceCategory,
} from './attribution.js';
import { BeaconSchema } from './schemas.js';
import { convertMinor, formatMinorDecimal, formatNativeMoney, isSupportedCurrency, minorFxRates, toMinor } from './money.js';

test('fees: calculates Stripe and Razorpay accurately', () => {
	// Stripe: 2.9% + 30¢ ($100 = 10000 cents -> 290 + 30 = 320 cents fee)
	const stripeRev = calculateNetRevenue('stripe', 10000);
	expect(stripeRev.feeCents).toBe(320);
	expect(stripeRev.netCents).toBe(9680);

	// Razorpay: 2.0% + 0¢ ($50 = 5000 cents -> 100 cents fee)
	const rzpFee = calculateGatewayFee('razorpay', 5000);
	expect(rzpFee).toBe(100);

	// Non-USD estimated fixed fees convert USD cents into payment currency minor units
	expect(calculateGatewayFee('stripe', 1500, 'JPY', { JPY: 150 })).toBe(89); // ¥45 ($0.30) + 2.9% of ¥1500 (¥43.5)
	expect(calculateGatewayFee('stripe', 85000, 'INR', { INR: 85 })).toBe(5015); // ₹25.50 ($0.30) + 2.9% of ₹850 (₹24.65)
	expect(calculateGatewayFee('lemonsqueezy', 10000)).toBe(550); // 5% + $0.50
	expect(calculateGatewayFee('creem', 10000)).toBe(430); // 3.9% + $0.40
	expect(calculateGatewayFee('kelviq', 10000)).toBe(390); // 3.5% + $0.40
	expect(calculateGatewayFee('custom', 10000)).toBe(0);

	// Email masking
	expect(maskEmail('alex@grosslytics.com')).toBe('a***@grosslytics.com');
});

test('attribution: time to convert', () => {
	// Time to convert in hours (clamped at 0 for clock skew / imports)
	expect(timeToConvertHours(1700000000, 1700007200)).toBe(2);
	expect(timeToConvertHours(1700007200, 1700000000)).toBe(0);
});

test('attribution: unmasking source categories', () => {
	expect(classifySourceCategory('chatgpt.com (AI)')).toBe('AI Search');
	// ChatGPT tags its links, and the tag replaces the referrer-based "(AI)" label
	expect(classifySourceCategory('chatgpt.com')).toBe('AI Search');
	expect(classifySourceCategory('perplexity')).toBe('AI Search');
	expect(classifySourceCategory('gemini.google.com')).toBe('AI Search');
	for (const ai of ['grok.com', 'x.ai', 'deepseek.com', 'meta.ai', 'poe.com', 'you.com', 'kagi.com', 'phind.com', 'chat.mistral.ai', 'notebooklm.google.com']) {
		expect(classifySourceCategory(ai)).toBe('AI Search');
	}
	expect(classifySourceCategory('chatgpt.com', 'cpc')).toBe('Paid Search');
	expect(classifySourceCategory('myclaude-blog.com')).toBe('Referral');
	expect(classifySourceCategory('instagram.com (in-app)')).toBe('Social (Organic)');
	expect(classifySourceCategory('google.com')).toBe('Organic Search');
	expect(classifySourceCategory('yandex.ru')).toBe('Organic Search');
	expect(classifySourceCategory('x.com')).toBe('Social (Organic)');
	expect(classifySourceCategory('m.x.com')).toBe('Social (Organic)');
	for (const host of ['dropbox.com', 'netflix.com', 'wix.com', 'firefox.com', 'directx.com']) {
		expect(classifySourceCategory(host)).toBe('Referral');
	}
	expect(classifySourceCategory('Direct (Shared Link)')).toBe('Direct');
});

test('schema: validates edge beacon payload', () => {
	const validBeacon = {
		sid: 'gl_live_test',
		vid: 'vid_12345',
		ses: 'ses_12345',
		t: 'pageview',
		n: '/pricing',
		src: 'x.com (in-app)',
		cat: 'Social (Organic)',
		ref: 'https://t.co/xyz',
		sd: 85,
		dur: 42,
		us: 'twitter',
		um: 'social',
		uc: 'launch',
	};

	const res = v.safeParse(BeaconSchema, validBeacon);
	expect(res.success).toBe(true);

	// Invalid event type should fail
	const invalid = { ...validBeacon, t: 'invalid_event' };
	expect(v.safeParse(BeaconSchema, invalid).success).toBe(false);
});

test('money: converts multi-currency and zero-decimal minor units accurately', () => {
	expect(convertMinor(9200, 'EUR', 'USD', { EUR: 0.92 })).toBe(10000);
	expect(convertMinor(1500, 'JPY', 'USD', { JPY: 150 })).toBe(1000);
	expect(convertMinor(10000, 'USD', 'INR', { INR: 85 })).toBe(850000);
	expect(minorFxRates('EUR').EUR).toBe(1);
	expect(isSupportedCurrency('EUR')).toBe(true);
	expect(isSupportedCurrency('JPY')).toBe(true);
	expect(isSupportedCurrency('XYZ')).toBe(false);
	expect(isSupportedCurrency('XYZ', { XYZ: 2 })).toBe(true);
	expect(formatNativeMoney(1500, 'JPY')).toContain('1,500');
	expect(toMinor('12.34', 'USD')).toBe(1234);
	expect(toMinor('1500', 'JPY')).toBe(1500);
	expect(formatMinorDecimal(1234, 'USD')).toBe('12.34');
	expect(formatMinorDecimal(1500, 'JPY')).toBe('1500');
	expect(() => convertMinor(100, 'XYZ', 'USD')).toThrow('Unsupported payment currency');
});

test('privacy: analyticsPath redacts JWTs and prefixed secrets without mangling blog slugs', async () => {
	const { analyticsPath } = await import('./privacy.js');
	expect(analyticsPath('/auth/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig123')).toBe('/auth/:redacted');
	expect(analyticsPath('/cb/sk-proj-abcDEF1234567890_xyz')).toBe('/cb/:redacted');
	expect(analyticsPath('/blog/how-to-track-stripe-revenue-in-cloudflare')).toBe('/blog/how-to-track-stripe-revenue-in-cloudflare');
});
