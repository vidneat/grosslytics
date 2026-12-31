import type { PaymentGateway } from '@grosslytics/shared/types';
import { WEBHOOK_GATEWAYS } from '@grosslytics/shared/constants';

const enc = new TextEncoder();
const TOLERANCE_SEC = 300; // replay window for timestamped signatures

async function hmac(key: Uint8Array, msg: string): Promise<Uint8Array> {
	const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

export function safeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let r = 0;
	for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return r === 0;
}

export async function verifyShopifyWebhook(secret: string, body: string, signature: string): Promise<boolean> {
	return !!signature && safeEqual(signature, b64(await hmac(enc.encode(secret), body)));
}

/** Parses "k=v,k=v" (Stripe) or "k=v;k=v" (Paddle) signature headers; repeated keys are kept. */
function parsePairs(header: string, sep: string): Array<[string, string]> {
	return header.split(sep).map((p) => {
		const i = p.indexOf('=');
		return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string];
	});
}

/**
 * Verifies a payment gateway webhook signature against the raw request body.
 * Returns false on any missing header, stale timestamp, or mismatch.
 */
export async function verifyWebhook(
	gateway: PaymentGateway,
	secret: string,
	body: string,
	headers: Headers,
	now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
	if (typeof secret !== 'string' || !secret || !(WEBHOOK_GATEWAYS as readonly string[]).includes(gateway)) return false;
	const key = enc.encode(secret);
	const fresh = (ts: number) => Number.isFinite(ts) && Math.abs(now - ts) <= TOLERANCE_SEC;

	if (gateway === 'stripe') {
		const pairs = parsePairs(headers.get('stripe-signature') || '', ',');
		const t = Number(pairs.find(([k]) => k === 't')?.[1]);
		if (!fresh(t)) return false;
		const expected = hex(await hmac(key, `${t}.${body}`));
		return pairs.some(([k, v]) => k === 'v1' && safeEqual(v, expected));
	}

	if (gateway === 'paddle') {
		const pairs = parsePairs(headers.get('paddle-signature') || '', ';');
		const ts = pairs.find(([k]) => k === 'ts')?.[1] || '';
		if (!fresh(Number(ts))) return false;
		const expected = hex(await hmac(key, `${ts}:${body}`));
		return pairs.some(([k, v]) => k === 'h1' && safeEqual(v, expected));
	}

	if (gateway === 'polar' || gateway === 'dodo') return verifyStandardWebhook(secret, body, headers, now);

	if (gateway === 'kelviq') {
		// Kelviq signs `${webhook-id}.${webhook-timestamp}.${body}` with raw secret as hex in `webhook-signature: v1,<hex>`.
		const id = headers.get('webhook-id') || '';
		const ts = headers.get('webhook-timestamp') || '';
		const sig = headers.get('webhook-signature') || '';
		if (!id || !fresh(Number(ts)) || !sig.startsWith('v1,')) return false;
		return safeEqual(sig.slice(3).toLowerCase(), hex(await hmac(key, `${id}.${ts}.${body}`)));
	}

	if (gateway === 'cashfree') {
		// base64 HMAC-SHA256 of timestamp (ms) + raw body
		const ts = headers.get('x-webhook-timestamp') || '';
		if (!fresh(Math.floor(Number(ts) / 1000))) return false;
		return safeEqual(headers.get('x-webhook-signature') || '', b64(await hmac(key, ts + body)));
	}

	if (gateway === 'revenuecat') {
		// RevenueCat sends the Authorization header value you set on the webhook
		const auth = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
		return !!auth && safeEqual(auth, secret.replace(/^Bearer\s+/i, ''));
	}

	if (gateway === 'paypal') return verifyPaypal(secret, body, headers, now);

	if (gateway === 'lemonsqueezy') {
		return safeEqual(headers.get('x-signature') || '', hex(await hmac(key, body)));
	}

	if (gateway === 'creem') {
		return safeEqual(headers.get('creem-signature') || '', hex(await hmac(key, body)));
	}

	if (gateway === 'gumroad') return false; // checked by URL key in the route

	if (gateway !== 'razorpay') return false;
	// Razorpay: hex HMAC-SHA256 of the raw body
	return safeEqual(headers.get('x-razorpay-signature') || '', hex(await hmac(key, body)));
}

/**
 * Standard Webhooks (Polar and Dodo Payments): HMAC-SHA256 over `id.timestamp.body`,
 * base64, in `webhook-signature` as space-separated `v1,<sig>`. "whsec_" secrets are base64 after the prefix; others are raw bytes (Polar SDK behaviour).
 */
export async function verifyStandardWebhook(secret: string, body: string, headers: Headers, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
	const id = headers.get('webhook-id') || '';
	const ts = headers.get('webhook-timestamp') || '';
	if (!id || !Number.isFinite(Number(ts)) || Math.abs(now - Number(ts)) > TOLERANCE_SEC) return false;
	try {
		const key = secret.startsWith('whsec_') ? Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0)) : enc.encode(secret);
		const expected = b64(await hmac(key, `${id}.${ts}.${body}`));
		return (headers.get('webhook-signature') || '').split(' ').some((s) => s.startsWith('v1,') && safeEqual(s.slice(3), expected));
	} catch {
		return false; // a secret that isn't valid base64
	}
}

/**
 * PayPal signs with a certificate chain, so verification is PayPal's own verify-webhook-signature API.
 * The saved secret is "client_id:client_secret:webhook_id", with ":sandbox" appended for sandbox apps.
 */
export function paypalSignature(headers: Headers, now = Math.floor(Date.now() / 1000)) {
	const auth_algo = headers.get('paypal-auth-algo');
	const cert_url = headers.get('paypal-cert-url');
	const transmission_id = headers.get('paypal-transmission-id');
	const transmission_sig = headers.get('paypal-transmission-sig');
	const transmission_time = headers.get('paypal-transmission-time');
	if (auth_algo?.toLowerCase() !== 'sha256withrsa' || !cert_url || !transmission_id || !transmission_sig || !transmission_time) return null;
	const transmittedAt = Date.parse(transmission_time);
	if (!/^[\w-]{1,128}$/.test(transmission_id) || !/^[A-Za-z0-9+/]{4,1024}={0,2}$/.test(transmission_sig)
		|| transmission_time.length > 64 || !Number.isFinite(transmittedAt) || Math.abs(now - transmittedAt / 1000) > TOLERANCE_SEC) return null;
	try {
		const cert = new URL(cert_url);
		if (cert.protocol !== 'https:' || cert.username || cert.password || cert.port || cert.search || cert.hash
			|| !/^api(?:-m)?(?:\.sandbox)?\.paypal\.com$/.test(cert.hostname)
			|| !/^\/v1\/notifications\/certs\/[\w-]+$/.test(cert.pathname)) return null;
		return { auth_algo, cert_url, transmission_id, transmission_sig, transmission_time };
	} catch {
		return null;
	}
}

const paypalTokens = new Map<string, { token: string; expires: number }>();
// Workers reject redirect: 'error'; manual + !response.ok refuses redirects safely.
const paypalRequest = () => ({ method: 'POST', redirect: 'manual' as const, signal: AbortSignal.timeout(5000) });

async function paypalAccessToken(base: string, clientId: string, clientSecret: string) {
	const credential = btoa(`${clientId}:${clientSecret}`);
	const key = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(base + '\n' + credential))));
	const now = Date.now();
	const cached = paypalTokens.get(key);
	if (cached && cached.expires > now) return { key, token: cached.token };
	const response = await fetch(`${base}/v1/oauth2/token`, {
		...paypalRequest(),
		headers: { authorization: `Basic ${credential}`, 'content-type': 'application/x-www-form-urlencoded' },
		body: 'grant_type=client_credentials',
	});
	if (!response.ok) {
		await response.body?.cancel();
		return null;
	}
	const auth = await response.json<{ access_token?: string; expires_in?: number }>();
	if (typeof auth.access_token !== 'string' || !auth.access_token) return null;
	if (typeof auth.expires_in === 'number' && auth.expires_in > 30) {
		if (paypalTokens.size >= 256) paypalTokens.delete(paypalTokens.keys().next().value!);
		paypalTokens.set(key, { token: auth.access_token, expires: now + Math.min(auth.expires_in - 30, 3600) * 1000 });
	}
	return { key, token: auth.access_token };
}

async function verifyPaypal(secret: string, body: string, headers: Headers, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
	const [clientId, clientSecret, webhookId, mode] = secret.split(':');
	const signature = paypalSignature(headers, now);
	if (!clientId || !clientSecret || !webhookId || !signature) return false;
	const base = mode === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
	try {
		JSON.parse(body);
		const access = await paypalAccessToken(base, clientId, clientSecret);
		if (!access) return false;
		const metadata = JSON.stringify({ ...signature, webhook_id: webhookId });
		const res = await fetch(`${base}/v1/notifications/verify-webhook-signature`, {
			...paypalRequest(),
			headers: { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' },
			// webhook_event must be the exact bytes PayPal signed, so the raw body is spliced in, not re-serialized
			body: `${metadata.slice(0, -1)},"webhook_event":${body}}`,
		});
		if (!res.ok) {
			if (res.status === 401) paypalTokens.delete(access.key);
			await res.body?.cancel();
			return false;
		}
		return ((await res.json()) as { verification_status?: string }).verification_status === 'SUCCESS';
	} catch {
		return false;
	}
}
