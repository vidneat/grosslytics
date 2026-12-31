import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { PAYMENT_GATEWAYS } from '@grosslytics/shared/constants';
import { estimateAiCostMicroUsd } from '@grosslytics/shared/fees';
import { isSupportedCurrency } from '@grosslytics/shared/money';
import type { PaymentGateway } from '@grosslytics/shared/types';
import { applyPartialRefundEvent, applyPaymentEvent, D1StorageAdapter, loadUsdRates } from '@grosslytics/db-d1';
import { hashToken, isMaster } from '../auth.js';
import type { Bindings } from '../env.js';
import { clientKey, limited } from '../limits.js';
import { hashSiteEmail, hashSiteIdentity } from '../site-secrets.js';
import { recordPayment } from './webhooks.js';
import { dispatchRefundAlert } from '../alerts.js';

export const paymentsRoute = new Hono<{ Bindings: Bindings }>();
paymentsRoute.use('*', bodyLimit({ maxSize: 128 * 1024 }));

export const WRITE_KEY_PREFIX = 'gl_pk_';

const PaymentApiBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	paymentId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
	amountCents: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(1_000_000_000_000)),
	currency: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z]{3}$/)), 'USD'),
	feeCents: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000_000))),
	taxCents: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000_000))),
	gateway: v.optional(v.picklist(PAYMENT_GATEWAYS), 'custom'),
	visitorId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
	email: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(320))),
	planName: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)), 'Payment'),
	isRenewal: v.optional(v.boolean(), false),
	subscriptionId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160))),
	country: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z]{2}$/))),
	city: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120))),
	createdAt: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(946_684_800), v.maxValue(4_102_444_800))),
});

const RefundApiBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	paymentId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
	gateway: v.optional(v.picklist(PAYMENT_GATEWAYS), 'custom'),
	refundId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160))),
	amountCents: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(1_000_000_000_000))),
	refundedAt: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(946_684_800), v.maxValue(4_102_444_800))),
});

/** Resolves tenant DB and verifies a `gl_pk_` write key (or self-hosted master `API_TOKEN`) for the requested scope. */
export async function authorizeWriteKey(
	c: Context<{ Bindings: Bindings }>,
	siteId: string,
	requiredScope: 'payments' | 'ai_cost',
): Promise<{ env: Bindings; siteCurrency?: string } | Response> {
	const bearer = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? '';
	if (!bearer) return c.json({ error: 'Bearer write key required.' }, 401);

	const env = c.env;

	const site = await new D1StorageAdapter(env.DB).getSite(siteId);
	if (!site) return c.json({ error: 'Unknown site.' }, 404);

	if (env.API_TOKEN && !bearer.startsWith(WRITE_KEY_PREFIX) && (await isMaster(bearer, env.API_TOKEN))) {
		return { env, siteCurrency: site.currency ?? undefined };
	}
	if (!bearer.startsWith(WRITE_KEY_PREFIX)) return c.json({ error: 'Invalid write key.' }, 401);

	const row = await env.DB.prepare(
		'SELECT id, scope, last_used_at FROM site_write_keys WHERE key_hash = ? AND site_id = ?',
	).bind(await hashToken(bearer), siteId).first<{ id: string; scope: string; last_used_at: number | null }>();
	if (!row) return c.json({ error: 'Invalid write key.' }, 401);

	const scopes = row.scope.split(',').map((s) => s.trim());
	if (!scopes.includes(requiredScope)) return c.json({ error: `Write key lacks ${requiredScope} scope.` }, 403);

	const now = Math.floor(Date.now() / 1000);
	if (row.last_used_at === null || row.last_used_at < now - 60) {
		await env.DB.prepare('UPDATE site_write_keys SET last_used_at = ? WHERE id = ?').bind(now, row.id).run();
	}
	return { env, siteCurrency: site.currency ?? undefined };
}

// POST /api/payments - record an attributed payment from any checkout, store, or backend
paymentsRoute.post('/', async (c) => {
	if (await limited(c.env.INGEST_SOURCE_LIMITER, `pay:${clientKey(c.req.raw)}`)) return c.json({ error: 'Rate limited.' }, 429);
	const parsed = v.safeParse(PaymentApiBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Invalid payment payload.', issues: parsed.issues }, 400);
	const body = parsed.output;
	const auth = await authorizeWriteKey(c, body.siteId, 'payments');
	if (auth instanceof Response) return auth;
	if (await limited(auth.env.INGEST_SITE_LIMITER, `pay:${body.siteId}`)) return c.json({ error: 'Rate limited.' }, 429);

	const currency = body.currency.toUpperCase();
	const usdRates = await loadUsdRates(auth.env.DB);
	if (!isSupportedCurrency(currency, usdRates)) {
		return c.json({ error: `Unsupported payment currency: ${currency}.` }, 422);
	}

	const gateway: PaymentGateway = body.gateway;
	const outcome = await recordPayment(
		auth.env,
		body.siteId,
		gateway,
		{
			eventId: `api:${gateway}:${body.paymentId}`,
			paymentId: body.paymentId,
			references: [body.paymentId],
			grossCents: body.amountCents,
			currency: currency.toLowerCase(),
			email: body.email ?? '',
			visitorId: body.visitorId,
			planName: body.planName,
			isRenewal: body.isRenewal,
			subscriptionId: body.subscriptionId,
			country: body.country?.toUpperCase(),
			city: body.city,
			taxCents: body.taxCents,
			feeCents: body.feeCents,
			createdAt: body.createdAt,
		},
		true,
		usdRates,
		auth.siteCurrency,
	);
	return c.json({ received: true, status: outcome }, outcome === 'duplicate' ? 200 : 201);
});

// POST /api/payments/refund - mark a previously recorded payment as refunded
paymentsRoute.post('/refund', async (c) => {
	if (await limited(c.env.INGEST_SOURCE_LIMITER, `pay:${clientKey(c.req.raw)}`)) return c.json({ error: 'Rate limited.' }, 429);
	const parsed = v.safeParse(RefundApiBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Invalid refund payload.', issues: parsed.issues }, 400);
	const body = parsed.output;
	const auth = await authorizeWriteKey(c, body.siteId, 'payments');
	if (auth instanceof Response) return auth;

	const refundedAt = body.refundedAt ?? Math.floor(Date.now() / 1000);
	if (body.amountCents !== undefined) {
		const refundId = body.refundId ?? `api_rf_${body.paymentId}_${body.amountCents}`;
		const result = await applyPartialRefundEvent(auth.env.DB, {
			id: `api:partial:${body.gateway}:${refundId}`,
			siteId: body.siteId,
			gateway: body.gateway,
			refundId,
			references: [body.paymentId],
			amountCents: body.amountCents,
			refundedAt,
		});
		if (result.processed && result.matched) await dispatchRefundAlert(auth.env, body.siteId, body.gateway, body.paymentId, { id: refundId, amountCents: body.amountCents }).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
	}
	const result = await applyPaymentEvent(auth.env.DB, {
		id: `api:refund:${body.gateway}:${body.paymentId}`,
		siteId: body.siteId,
		gateway: body.gateway,
		references: [body.paymentId],
		refundedAt,
	});
	if (result.processed) await dispatchRefundAlert(auth.env, body.siteId, body.gateway, body.paymentId).catch(() => {});
	return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
});

const IdentifyApiBody = v.pipe(
	v.object({
		siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
		visitorId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
		email: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(320))),
		identityHash: v.optional(v.pipe(v.string(), v.trim(), v.regex(/^[a-fA-F0-9]{64}$/))),
	}),
	v.check((b) => Boolean(b.email || b.identityHash), 'Provide email or identityHash.'),
);

// POST /api/payments/identify - authenticated backend identity stitching for cross-device attribution
paymentsRoute.post('/identify', async (c) => {
	if (await limited(c.env.INGEST_SOURCE_LIMITER, `id:${clientKey(c.req.raw)}`)) return c.json({ error: 'Rate limited.' }, 429);
	const parsed = v.safeParse(IdentifyApiBody, await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: 'Invalid identify payload.', issues: parsed.issues }, 400);
	const body = parsed.output;
	const auth = await authorizeWriteKey(c, body.siteId, 'payments');
	if (auth instanceof Response) return auth;
	if (await limited(auth.env.INGEST_SITE_LIMITER, `id:${body.siteId}`)) return c.json({ error: 'Rate limited.' }, 429);

	const identityHash = body.identityHash
		? await hashSiteIdentity(auth.env, body.siteId, body.identityHash)
		: await hashSiteEmail(auth.env, body.siteId, body.email!);
	await auth.env.DB.batch([
		auth.env.DB.prepare(
			'INSERT INTO visitor_identities (site_id, identity_hash, visitor_id, linked_at) VALUES (?, ?, ?, unixepoch()) ON CONFLICT DO NOTHING',
		).bind(body.siteId, identityHash, body.visitorId),
		auth.env.DB.prepare(
			'UPDATE visitors SET customer_email_hash = COALESCE(customer_email_hash, ?) WHERE site_id = ? AND visitor_id = ?',
		).bind(identityHash, body.siteId, body.visitorId),
	]);
	return c.json({ identified: true }, 200);
});

const AiCostItem = v.object({
	id: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
	visitorId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
	email: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(320))),
	feature: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64)), 'default'),
	provider: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(40)),
	model: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
	inputTokens: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000)), 0),
	outputTokens: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000)), 0),
	costMicroUsd: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000_000_000))),
	latencyMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(86_400_000))),
	createdAt: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(946_684_800), v.maxValue(4_102_444_800))),
});

const AiCostBody = v.object({
	siteId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
	events: v.pipe(v.array(AiCostItem), v.minLength(1), v.maxLength(100)),
});

export const aiCostRoute = new Hono<{ Bindings: Bindings }>();
aiCostRoute.use('*', bodyLimit({ maxSize: 256 * 1024 }));

// POST /api/ai-cost - record 1..100 LLM token cost events attributed to visitors/buyers
aiCostRoute.post('/', async (c) => {
	if (await limited(c.env.INGEST_SOURCE_LIMITER, `aicost:${clientKey(c.req.raw)}`)) return c.json({ error: 'Rate limited.' }, 429);
	const raw = await c.req.json().catch(() => null);
	// Accept either { siteId, events: [...] } or a single flat event { siteId, provider, model, ... }
	const normalized = raw && typeof raw === 'object' && !Array.isArray(raw) && !('events' in raw) && 'siteId' in raw
		? { siteId: (raw as Record<string, unknown>).siteId, events: [raw] }
		: raw;
	const parsed = v.safeParse(AiCostBody, normalized);
	if (!parsed.success) return c.json({ error: 'Invalid AI cost payload.', issues: parsed.issues }, 400);
	const { siteId, events } = parsed.output;
	const auth = await authorizeWriteKey(c, siteId, 'ai_cost');
	if (auth instanceof Response) return auth;
	if (await limited(auth.env.INGEST_SITE_LIMITER, `aicost:${siteId}`)) return c.json({ error: 'Rate limited.' }, 429);

	const now = Math.floor(Date.now() / 1000);
	const stmt = auth.env.DB.prepare(
		'INSERT INTO ai_costs (id, site_id, visitor_id, customer_email_hash, feature, provider, model, input_tokens, output_tokens, cost_micro_usd, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
	);
	const batch = await Promise.all(
		events.map(async (item) => {
			const emailHash = item.email ? await hashSiteEmail(auth.env, siteId, item.email) : null;
			const costMicroUsd = item.costMicroUsd ?? estimateAiCostMicroUsd(item.model, item.inputTokens, item.outputTokens);
			return stmt.bind(
				// Scope caller-supplied IDs per site so shared-D1 tenants cannot collide or suppress each other's rows.
				item.id ? `${siteId.length}:${siteId}:${item.id}` : crypto.randomUUID(),
				siteId,
				item.visitorId ?? null,
				emailHash,
				item.feature,
				item.provider.toLowerCase(),
				item.model,
				item.inputTokens,
				item.outputTokens,
				costMicroUsd,
				item.latencyMs ?? null,
				item.createdAt ?? now,
			);
		}),
	);
	await auth.env.DB.batch(batch);
	return c.json({ received: true, recorded: events.length }, 201);
});
