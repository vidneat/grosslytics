import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { calculateNetRevenue, maskEmail } from '@grosslytics/shared/fees';
import { timeToConvertHours } from '@grosslytics/shared/attribution';
import { WEBHOOK_GATEWAYS } from '@grosslytics/shared/constants';
import { applyPartialRefundEvent, applyPaymentEvent, D1StorageAdapter, loadUsdRates } from '@grosslytics/db-d1';
import type { PaymentGateway, PaymentRecord } from '@grosslytics/shared/types';
import type { Bindings } from '../env.js';
import { paypalSignature, safeEqual, verifyWebhook } from '../verify.js';
import { clientKey, limited } from '../limits.js';
import { convertMinor, isSupportedCurrency, minorFxRates, reportingCurrency, toMinor } from '@grosslytics/shared/money';
import { readSiteSecret } from '../site-secrets.js';
import { saveStripeActivity } from '../stripe-revenue.js';
import { dispatchRefundAlert, dispatchSaleAlert } from '../alerts.js';
import { dispatchConversionApis } from '../integrations.js';

export const webhooksRoute = new Hono<{ Bindings: Bindings }>();
webhooksRoute.use('*', bodyLimit({ maxSize: 512 * 1024 }));

/** Gateway-agnostic payment fields extracted from a verified webhook. */
interface ExtractedPayment {
	eventId: string;
	paymentId: string;
	references?: string[];
	grossCents: number;
	currency: string;
	email: string;
	visitorId?: string;
	planName: string;
	isRenewal: boolean;
	/** Provider subscription ID used to detect renewals when the webhook doesn't flag them (e.g. Dodo). */
	subscriptionId?: string;
	country?: string;
	city?: string;
	/** Sales tax inside grossCents: collected for the government, so it is not revenue */
	taxCents?: number;
	/** The gateway's real fee when the event states it (PayPal, RevenueCat); otherwise estimated from the price list */
	feeCents?: number;
	/** Unix seconds of the sale, for history imports */
	createdAt?: number;
}

type Extractor = (event: any, headers: Headers) => ExtractedPayment | null;

const objectId = (value: any): string => typeof value === 'string' ? value : value?.id || '';

const num = (x: unknown) => (Number.isFinite(Number(x)) ? Math.round(Number(x)) : 0);
// Visitor ID keys a DataFast or DataBull integration already sends, so switching needs no checkout code change
const vidOf = (m: any): string | undefined => m?.visitor_id || m?.datafast_visitor_id || m?.databull_visitor_id || undefined;

/** Returns null for events that are not a completed payment (they are acknowledged and ignored). */
const EXTRACTORS: Record<PaymentGateway, Extractor> = {
	stripe: (e) => {
		const o = e.data?.object ?? {};
		if (e.type === 'checkout.session.completed' || e.type === 'checkout.session.async_payment_succeeded') {
			if (o.payment_status !== 'paid') return null;
			return {
				eventId: e.id,
				// Subscription checkouts share the invoice ID with invoice.paid, so the payment upserts once
				paymentId: objectId(o.invoice) || objectId(o.payment_intent) || o.id,
				references: [o.id, objectId(o.invoice), objectId(o.payment_intent), objectId(o.payment_intent?.latest_charge)].filter(Boolean),
				grossCents: num(o.amount_total),
				currency: o.currency || 'usd',
				email: o.customer_details?.email || o.customer_email || '',
				visitorId: o.client_reference_id || vidOf(o.metadata),
				planName: o.metadata?.plan_name || 'Checkout',
				isRenewal: false,
				country: o.customer_details?.address?.country,
				city: o.customer_details?.address?.city,
				taxCents: num(o.total_details?.amount_tax),
				createdAt: o.created,
			};
		}
		if (e.type === 'invoice.paid' || e.type === 'invoice.payment_succeeded') {
			return {
				eventId: e.id,
				paymentId: o.id,
				references: [o.id, objectId(o.charge), objectId(o.payment_intent), ...(o.payments?.data ?? []).map((p: any) => objectId(p.payment?.payment_intent) || objectId(p.payment?.charge))].filter(Boolean),
				grossCents: num(o.amount_paid),
				currency: o.currency || 'usd',
				email: o.customer_email || '',
				visitorId: vidOf(o.metadata) || vidOf(o.parent?.subscription_details?.metadata) || vidOf(o.subscription_details?.metadata),
				planName: o.lines?.data?.[0]?.description || 'Subscription',
				isRenewal: o.billing_reason === 'subscription_cycle',
				country: o.customer_address?.country,
				city: o.customer_address?.city,
				taxCents: num(o.tax ?? (o.total_taxes ?? []).reduce((t: number, x: any) => t + num(x.amount), 0)),
				createdAt: o.status_transitions?.paid_at || o.created,
			};
		}
		return null;
	},
	razorpay: (e, h) => {
		const p = e.payload?.payment?.entity;
		if (e.event !== 'payment.captured' || !p) return null;
		return {
			eventId: h.get('x-razorpay-event-id') || `rzp:${p.id}`,
			paymentId: p.id,
			grossCents: num(p.amount), // paise
			currency: p.currency || 'inr',
			email: p.email || '',
			visitorId: p.notes?.visitor_id,
			planName: p.description || 'Razorpay Order',
			isRenewal: false,
		};
	},
	polar: (e) => {
		const o = e.data ?? {};
		if (e.type !== 'order.paid') return null;
		return {
			eventId: `polar:${e.type}:${o.id}`,
			paymentId: o.id,
			grossCents: num(o.total_amount ?? o.amount),
			currency: o.currency || 'usd',
			email: o.customer?.email || '',
			visitorId: vidOf(o.metadata) || o.metadata?.reference_id || o.custom_field_data?.visitor_id,
			planName: o.product?.name || 'Polar Order',
			isRenewal: o.billing_reason === 'subscription_cycle',
			taxCents: num(o.tax_amount),
		};
	},
	paddle: (e) => {
		const o = e.data ?? {};
		if (e.event_type !== 'transaction.completed') return null;
		return {
			eventId: e.event_id,
			paymentId: o.id,
			grossCents: num(o.details?.totals?.grand_total),
			currency: o.currency_code || 'usd',
			email: '',
			visitorId: vidOf(o.custom_data),
			planName: o.items?.[0]?.price?.description || 'Paddle Transaction',
			isRenewal: o.origin === 'subscription_recurring',
			taxCents: num(o.details?.totals?.tax),
		};
	},
	// Gumroad pings are form fields; link params like ?visitor_id= arrive as url_params[visitor_id]
	gumroad: (e) => {
		if (!e.sale_id || e.refunded === 'true') return null;
		return {
			eventId: `gumroad:${e.sale_id}`,
			paymentId: `gum_${e.sale_id}`,
			grossCents: num(e.price), // already cents
			currency: e.currency || 'usd',
			email: e.email || '',
			visitorId: e['url_params[visitor_id]'] || e['custom_fields[visitor_id]'],
			planName: e.product_name || 'Gumroad Sale',
			isRenewal: e.is_recurring_charge === 'true',
			country: typeof e.ip_country === 'string' && e.ip_country.length === 2 ? e.ip_country : undefined,
		};
	},
	// PayPal Orders v2: put the visitor ID in purchase_units[].custom_id when creating the order
	paypal: (e) => {
		const o = e.resource ?? {};
		if (e.event_type !== 'PAYMENT.CAPTURE.COMPLETED' || o.status !== 'COMPLETED') return null;
		const currency = o.amount?.currency_code || 'usd';
		const fee = o.seller_receivable_breakdown?.paypal_fee;
		return {
			eventId: e.id,
			paymentId: `pp_${o.id}`,
			grossCents: toMinor(o.amount?.value, currency),
			currency,
			email: '',
			visitorId: o.custom_id || undefined,
			planName: o.soft_descriptor || 'PayPal Payment',
			isRenewal: false,
			feeCents: fee?.value == null || (fee.currency_code && fee.currency_code.toUpperCase() !== currency.toUpperCase())
				? undefined
				: toMinor(fee.value, currency),
		};
	},
	// Cashfree PG: put the visitor ID in order_tags.visitor_id when creating the order
	cashfree: (e) => {
		const o = e.data?.order ?? {};
		const p = e.data?.payment ?? {};
		if (e.type !== 'PAYMENT_SUCCESS_WEBHOOK' || p.payment_status !== 'SUCCESS') return null;
		const currency = p.payment_currency || o.order_currency || 'inr';
		return {
			eventId: `cf:${p.cf_payment_id}`,
			paymentId: `cf_${o.order_id}`,
			grossCents: toMinor(p.payment_amount ?? o.order_amount, currency),
			currency,
			email: e.data?.customer_details?.customer_email || '',
			visitorId: vidOf(o.order_tags),
			planName: 'Cashfree Order',
			isRenewal: false,
		};
	},
	// RevenueCat (app stores and web): the app sets the subscriber attribute `visitor_id` it got from the web visit
	revenuecat: (e) => {
		const o = e.event ?? {};
		if (!['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE'].includes(o.type) || !(Number(o.price_in_purchased_currency) > 0)) return null;
		const currency = o.currency || 'usd';
		const gross = toMinor(o.price_in_purchased_currency, currency);
		return {
			eventId: o.id,
			paymentId: `rc_${o.transaction_id || o.id}`,
			grossCents: gross,
			currency,
			email: o.subscriber_attributes?.$email?.value || '',
			visitorId: o.subscriber_attributes?.visitor_id?.value,
			planName: o.product_id || 'In-app purchase',
			isRenewal: o.type === 'RENEWAL',
			country: o.country_code,
			taxCents: num(gross * (Number(o.tax_percentage) || 0)),
			feeCents: o.commission_percentage == null ? undefined : num(gross * Number(o.commission_percentage)),
		};
	},
	// Dodo Payments: checkout links carry metadata_visitor_id, which arrives as metadata.visitor_id. Amounts are in cents.
	dodo: (e) => {
		const o = e.data ?? {};
		if (e.type !== 'payment.succeeded' || !o.payment_id) return null;
		return {
			eventId: `dodo:${o.payment_id}`,
			paymentId: `dodo_${o.payment_id}`,
			grossCents: num(o.total_amount),
			currency: o.currency || 'usd',
			email: o.customer?.email || '',
			visitorId: vidOf(o.metadata),
			planName: o.product_cart?.[0]?.name || o.product_cart?.[0]?.product_id || 'Dodo Payment',
			isRenewal: false,
			subscriptionId: typeof o.subscription_id === 'string' && o.subscription_id ? o.subscription_id : undefined,
			country: o.billing?.country,
			city: o.billing?.city,
			taxCents: num(o.tax),
		};
	},
	// Lemon Squeezy: HMAC-SHA256 hex in x-signature; custom_data.visitor_id passed in checkout URL or API
	lemonsqueezy: (e) => {
		const ev = e.meta?.event_name;
		const id = e.data?.id ? String(e.data.id) : '';
		const a = e.data?.attributes ?? {};
		if (!id) return null;
		if (ev === 'order_created') {
			if (a.status !== 'paid') return null;
			return {
				eventId: `ls:order:${id}`,
				paymentId: `ls_${id}`,
				grossCents: num(a.total),
				currency: a.currency || 'usd',
				email: a.user_email || '',
				visitorId: vidOf(e.meta?.custom_data),
				planName: a.first_order_item?.product_name || 'Lemon Squeezy Order',
				isRenewal: false,
				taxCents: num(a.tax),
				createdAt: a.created_at ? Math.floor(Date.parse(a.created_at) / 1000) || undefined : undefined,
			};
		}
		if (ev === 'subscription_payment_success') {
			if (a.status !== 'paid') return null;
			return {
				eventId: `ls:sub_pay:${id}`,
				paymentId: `ls_inv_${id}`,
				grossCents: num(a.total),
				currency: a.currency || 'usd',
				email: a.user_email || '',
				visitorId: vidOf(e.meta?.custom_data),
				planName: a.product_name || 'Subscription',
				isRenewal: a.billing_reason === 'renewal',
				subscriptionId: a.subscription_id ? String(a.subscription_id) : undefined,
				taxCents: num(a.tax),
				createdAt: a.created_at ? Math.floor(Date.parse(a.created_at) / 1000) || undefined : undefined,
			};
		}
		return null;
	},
	// Creem: HMAC-SHA256 hex in creem-signature; metadata.visitor_id passed at checkout
	creem: (e) => {
		const ev = e.eventType || e.type;
		const o = e.object ?? e.data ?? {};
		const order = o.order ?? o;
		const rawId = order.id || o.id;
		if (!rawId || (ev !== 'checkout.completed' && ev !== 'subscription.paid')) return null;
		const subId = typeof o.subscription === 'string' ? o.subscription : o.subscription?.id || o.subscription_id;
		return {
			eventId: `creem:${ev}:${rawId}`,
			paymentId: `creem_${rawId}`,
			grossCents: num(order.amount ?? o.amount),
			currency: order.currency || o.currency || 'usd',
			email: o.customer?.email || '',
			visitorId: vidOf(o.metadata),
			planName: o.product?.name || 'Creem Payment',
			isRenewal: ev === 'subscription.paid' && o.billing_reason === 'subscription_cycle',
			subscriptionId: typeof subId === 'string' && subId ? subId : undefined,
			country: o.customer?.country,
			taxCents: num(order.tax_amount ?? o.tax_amount),
		};
	},
	custom: () => null,
};

export const extractPayment = (gateway: PaymentGateway, event: any, headers: Headers): ExtractedPayment | null => {
	const payment = EXTRACTORS[gateway](event, headers);
	// Ignore $0 trials and 100%-off invoices so they never inflate sales, funnels, or LTV.
	return payment && payment.grossCents > 0 ? payment : null;
};

/** Turns an extracted payment into a payment row; shared with the Stripe history import. */
export async function recordPayment(
	env: Bindings,
	siteId: string,
	gateway: PaymentGateway,
	p: ExtractedPayment,
	broadcast = true,
	usdRates?: Readonly<Record<string, number>>,
	siteCurrency?: string,
): Promise<'recorded' | 'updated' | 'duplicate'> {
	const adapter = new D1StorageAdapter(env.DB);
	const emailHash = p.email ? await hashEmail(p.email) : undefined;
	const buyer = await adapter.findBuyer(siteId, p.visitorId, emailHash, p.createdAt);
	// Fees are charged on the whole amount; tax is passed on to the government, so revenue excludes it
	const grossCents = Math.max(0, p.grossCents - (p.taxCents ?? 0));
	const rates = usdRates ?? (p.feeCents === undefined && p.currency.toUpperCase() !== 'USD' ? await loadUsdRates(env.DB) : undefined);
	const feeCents = Math.min(p.feeCents ?? calculateNetRevenue(gateway, p.grossCents, p.currency, rates).feeCents, grossCents);
	const netCents = grossCents - feeCents;
	const at = p.createdAt ?? Math.floor(Date.now() / 1000);
	const firstTouchSource = buyer?.firstSource ?? 'Unattributed';
	const lastTouchSource = buyer?.lastSource ?? 'Unattributed';

	let isRenewal = p.isRenewal;
	if (!isRenewal && p.subscriptionId) {
		const seen = await env.DB.prepare(
			'SELECT first_payment_id FROM gateway_subscriptions WHERE site_id = ? AND gateway = ? AND subscription_id = ?',
		).bind(siteId, gateway, p.subscriptionId).first<{ first_payment_id: string }>();
		if (seen) {
			isRenewal = seen.first_payment_id !== p.paymentId;
		} else {
			await env.DB.prepare(
				'INSERT INTO gateway_subscriptions (site_id, gateway, subscription_id, first_payment_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
			).bind(siteId, gateway, p.subscriptionId, p.paymentId, at).run();
		}
	}

	const record: PaymentRecord = {
		paymentId: p.paymentId,
		siteId,
		gateway,
		visitorId: buyer?.visitorId ?? p.visitorId,
		customerEmailHash: emailHash,
		customerEmailMasked: p.email ? maskEmail(p.email) : undefined,
		planName: p.planName,
		grossAmountCents: grossCents,
		feeAmountCents: feeCents,
		netAmountCents: netCents,
		currency: p.currency.toLowerCase(),
		status: 'succeeded',
		isRenewal,
		firstTouchSource,
		lastTouchSource,
		country: p.country || buyer?.country || 'XX',
		city: p.city || buyer?.city || undefined,
		timeToConvertHours: buyer ? timeToConvertHours(buyer.firstSeenAt, at) : 0,
		buyerReadSec: buyer?.totalActiveReadSec ?? 0,
		buyerScrollPct: buyer?.maxScrollPct ?? 0,
		createdAt: p.createdAt,
	};

	const siteInfo = await adapter.getSite(siteId);
	const targetCurrency = reportingCurrency(siteCurrency ?? siteInfo?.currency ?? 'USD');
	const fxRatesForLock = p.currency.toUpperCase() === targetCurrency ? undefined : (rates ?? await loadUsdRates(env.DB));
	const minorRate = minorFxRates(targetCurrency, fxRatesForLock)[p.currency.toUpperCase()] ?? 1;

	const result = await applyPaymentEvent(env.DB, {
		id: p.eventId, siteId, gateway, references: p.references ?? [p.paymentId], payment: record,
		audit: { chargedCents: p.grossCents, feeReported: p.feeCents !== undefined },
		fxSnapshot: { reportingCurrency: targetCurrency, minorRate },
	});
	if (!result.processed) return 'duplicate';

	if (broadcast && result.inserted && !result.refunded) {
		const liveGross = convertMinor(grossCents, record.currency, targetCurrency, fxRatesForLock);
		const liveNet = convertMinor(netCents, record.currency, targetCurrency, fxRatesForLock);
		const liveFee = Math.max(0, liveGross - liveNet);
		if (env.SITE_LIVE_HUB) {
			const stub = env.SITE_LIVE_HUB.get(env.SITE_LIVE_HUB.idFromName(siteId));
			await stub
				.fetch('http://do/internal/sale', {
					method: 'POST',
					body: JSON.stringify({
						type: 'sale',
						gateway,
						grossAmountCents: liveGross,
						netAmountCents: liveNet,
						currency: targetCurrency.toLowerCase(),
						customerEmailMasked: record.customerEmailMasked || 'customer@***',
						planName: p.planName,
						firstTouchSource,
						lastTouchSource,
						country: record.country,
						isRenewal,
						timestamp: Date.now(),
					}),
				})
				.catch(() => {}); // live broadcast is best-effort
		}
		await dispatchSaleAlert(env, siteId, {
			kind: 'sale',
			paymentId: p.paymentId,
			domain: siteInfo?.domain || siteId,
			gateway,
			grossCents: liveGross,
			feeCents: liveFee,
			netCents: liveNet,
			currency: targetCurrency.toLowerCase(),
			planName: p.planName,
			firstTouch: firstTouchSource,
			lastTouch: lastTouchSource,
			country: record.country,
			isRenewal,
			hoursToConvert: record.timeToConvertHours,
			customerEmailMasked: record.customerEmailMasked,
		}).catch(() => {});
		if (!isRenewal) {
			await dispatchConversionApis(env, env.DB, siteId, {
				paymentId: p.paymentId,
				visitorId: record.visitorId,
				emailHash: record.customerEmailHash,
				grossCents: liveGross,
				currency: targetCurrency,
				createdAt: at,
			}).catch(() => {});
		}
	}
	return result.inserted ? 'recorded' : 'updated';
}

async function hashEmail(email: string): Promise<string> {
	const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
	return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// POST /api/webhooks/:gateway?siteId=...
webhooksRoute.post('/:gateway', async (c) => {
	const gateway = c.req.param('gateway') as PaymentGateway;
	if (!(WEBHOOK_GATEWAYS as readonly string[]).includes(gateway)) return c.text('Unknown gateway', 404);

	const siteId = c.req.query('siteId');
	if (!siteId) return c.text('siteId required', 400);
	if (gateway === 'paypal') {
		if (!paypalSignature(c.req.raw.headers)) return c.text('Invalid signature', 401);
		if (c.env.ENVIRONMENT === 'production' && !c.env.PAYPAL_LIMITER) return c.text('PayPal rate limiting is unavailable', 503);
		if (await limited(c.env.PAYPAL_LIMITER, `source:${clientKey(c.req.raw)}`)) return c.text('Rate limited', 429);
	}

	const site = await new D1StorageAdapter(c.env.DB).getSite(siteId);
	if (!site) return c.text('Unknown site', 404);
	const saved = await c.env.DB.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?').bind(siteId, gateway).first<{ secret: string }>();
	// Legacy environment credentials belong to one self-hosted site.
	let secret = '';
	if (saved) {
		try {
			secret = (await readSiteSecret(c.env, siteId, gateway, saved.secret)) ?? '';
		} catch {
			return c.text('Webhook credential unavailable', 503);
		}
	} else {
		const allowed = c.env.WEBHOOK_SITE_ID
			? c.env.WEBHOOK_SITE_ID === siteId
			: !(await c.env.DB.prepare('SELECT 1 FROM sites WHERE site_id != ? LIMIT 1').bind(siteId).first());
		const legacy = {
			stripe: c.env.STRIPE_WEBHOOK_SECRET,
			razorpay: c.env.RAZORPAY_WEBHOOK_SECRET,
			polar: c.env.POLAR_WEBHOOK_SECRET,
			paddle: c.env.PADDLE_WEBHOOK_SECRET,
		} satisfies Partial<Record<PaymentGateway, string | undefined>>;
		if (allowed && Object.hasOwn(legacy, gateway)) secret = legacy[gateway as keyof typeof legacy] ?? '';
	}

	// Fail closed: unsigned or unconfigured webhooks are never trusted.
	// Gumroad pings carry no signature, so its secret is a key in the ping URL instead.
	const body = await c.req.text();
	if (secret && gateway === 'paypal' && await limited(c.env.PAYPAL_LIMITER, `site:${siteId}`)) return c.text('Rate limited', 429);
	const ok = !!secret && (gateway === 'gumroad' ? safeEqual(c.req.query('key') || '', secret) : await verifyWebhook(gateway, secret, body, c.req.raw.headers));
	if (!ok) return c.text('Invalid signature', 401);

	let event: any;
	try {
		event = gateway === 'gumroad' ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body);
	} catch {
		return c.text('Invalid JSON', 400);
	}

	// Gumroad sends the sale again with refunded=true
	if (gateway === 'gumroad' && event.refunded === 'true' && event.sale_id) {
		const result = await applyPaymentEvent(c.env.DB, { id: `gumroad:refund:${event.sale_id}`, siteId, gateway, references: [`gum_${event.sale_id}`], refundedAt: Math.floor(Date.now() / 1000) });
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, `gum_${event.sale_id}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// An adjustment may be approved immediately on creation or after a later review.
	// Full refunds use the whole-payment ledger; partial refunds with an explicit positive amount use payment_partial_refunds.
	if (gateway === 'paddle' && (event.event_type === 'adjustment.created' || event.event_type === 'adjustment.updated')) {
		const adjustment = event.data ?? {};
		if (adjustment.action !== 'refund' || adjustment.status !== 'approved') return c.json({ received: true, ignored: true });
		if (!event.event_id || !adjustment.id || !adjustment.transaction_id) return c.text('Missing event or payment reference', 400);
		const refundedAt = Math.floor(Date.parse(event.occurred_at) / 1000) || Math.floor(Date.now() / 1000);
		if (adjustment.type === 'partial') {
			const partialAmount = Math.abs(num(adjustment.totals?.total ?? adjustment.payout_totals?.total));
			if (partialAmount <= 0) return c.json({ received: true, ignored: true });
			const result = await applyPartialRefundEvent(c.env.DB, {
				id: event.event_id,
				siteId,
				gateway,
				refundId: `paddle_adj_${adjustment.id}`,
				references: [adjustment.transaction_id],
				amountCents: partialAmount,
				refundedAt,
			});
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, adjustment.transaction_id).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: true } : { received: true, deduplicated: true });
		}
		if (adjustment.type !== 'full') return c.json({ received: true, ignored: true });
		const result = await applyPaymentEvent(c.env.DB, {
			id: event.event_id, siteId, gateway, references: [adjustment.transaction_id], refundedAt,
		});
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, adjustment.transaction_id).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// Dodo sends full refunds through the whole-payment ledger, and partial refunds with an explicit positive amount through payment_partial_refunds.
	if (gateway === 'dodo' && event.type === 'refund.succeeded') {
		const r = event.data ?? {};
		if (!r.payment_id) return c.json({ received: true, ignored: true });
		const refundedAt = Math.floor(Date.parse(event.timestamp) / 1000) || Math.floor(Date.now() / 1000);
		if (r.is_partial === true) {
			const partialAmount = num(r.amount);
			if (partialAmount <= 0) return c.json({ received: true, ignored: true });
			const result = await applyPartialRefundEvent(c.env.DB, {
				id: `dodo:partial:${r.refund_id || r.payment_id}:${partialAmount}`,
				siteId,
				gateway,
				refundId: `dodo_pr_${r.refund_id || `${r.payment_id}_${partialAmount}`}`,
				references: [`dodo_${r.payment_id}`],
				amountCents: partialAmount,
				refundedAt,
			});
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `dodo_${r.payment_id}`).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: true } : { received: true, deduplicated: true });
		}
		if (r.is_partial !== false) return c.json({ received: true, ignored: true });
		const result = await applyPaymentEvent(c.env.DB, { id: `dodo:refund:${r.refund_id || r.payment_id}`, siteId, gateway, references: [`dodo_${r.payment_id}`], refundedAt });
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, `dodo_${r.payment_id}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// Lemon Squeezy full & partial refunds
	if (gateway === 'lemonsqueezy' && (event.meta?.event_name === 'order_refunded' || event.meta?.event_name === 'subscription_payment_refunded')) {
		const id = event.data?.id ? String(event.data.id) : '';
		const a = event.data?.attributes ?? {};
		const prefix = event.meta.event_name === 'subscription_payment_refunded' ? 'ls_inv_' : 'ls_';
		const refundedAt = a.refunded_at ? Math.floor(Date.parse(a.refunded_at) / 1000) || Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000);
		const full = a.refunded === true || (num(a.total) > 0 && num(a.refunded_amount) >= num(a.total));
		if (!id) return c.json({ received: true, ignored: true });
		if (!full) {
			const partialAmount = num(a.refunded_amount);
			if (partialAmount <= 0) return c.json({ received: true, ignored: true });
			const result = await applyPartialRefundEvent(c.env.DB, {
				id: `ls:partial:${event.meta.event_name}:${id}:${partialAmount}`,
				siteId,
				gateway,
				refundId: `ls_pr_${id}_${partialAmount}`,
				references: [`${prefix}${id}`],
				amountCents: partialAmount,
				refundedAt,
			});
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `${prefix}${id}`).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: true } : { received: true, deduplicated: true });
		}
		const result = await applyPaymentEvent(c.env.DB, {
			id: `ls:refund:${event.meta.event_name}:${id}`,
			siteId,
			gateway,
			references: [`${prefix}${id}`],
			refundedAt,
		});
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, `${prefix}${id}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// Creem full & partial refunds
	if (gateway === 'creem' && (event.eventType === 'refund.created' || event.type === 'refund.created')) {
		const o = event.object ?? event.data ?? {};
		const refId = o.order?.id || o.checkout?.id || o.payment_id;
		const full = o.refund_amount == null || num(o.order?.amount) === 0 || num(o.refund_amount) >= num(o.order?.amount);
		if (!refId) return c.json({ received: true, ignored: true });
		const refundedAt = Math.floor(Date.now() / 1000);
		if (!full) {
			const partialAmount = num(o.refund_amount);
			if (partialAmount <= 0) return c.json({ received: true, ignored: true });
			const result = await applyPartialRefundEvent(c.env.DB, {
				id: `creem:partial:${o.id || refId}:${partialAmount}`,
				siteId,
				gateway,
				refundId: `creem_pr_${o.id || `${refId}_${partialAmount}`}`,
				references: [`creem_${refId}`],
				amountCents: partialAmount,
				refundedAt,
			});
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `creem_${refId}`).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: true } : { received: true, deduplicated: true });
		}
		const result = await applyPaymentEvent(c.env.DB, {
			id: `creem:refund:${o.id || refId}`,
			siteId,
			gateway,
			references: [`creem_${refId}`],
			refundedAt,
		});
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, `creem_${refId}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// PayPal partial & full refunds (PAYMENT.CAPTURE.REFUNDED)
	if (gateway === 'paypal' && event.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
		const o = event.resource ?? {};
		const upHref = Array.isArray(o.links) ? o.links.find((l: any) => l?.rel === 'up' && typeof l?.href === 'string')?.href : undefined;
		const captureId = upHref?.split('/').filter(Boolean).pop() || o.supplementary_data?.related_ids?.order_id || o.custom_id;
		const currency = o.amount?.currency_code || 'usd';
		const refundMinor = toMinor(o.amount?.value, currency);
		if (!captureId || refundMinor <= 0) return c.json({ received: true, ignored: true });
		const refundedAt = o.create_time ? Math.floor(Date.parse(o.create_time) / 1000) || Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000);
		const result = await applyPartialRefundEvent(c.env.DB, {
			id: event.id || `pp:refund:${o.id || captureId}`,
			siteId,
			gateway,
			refundId: `pp_rf_${o.id || `${captureId}_${refundMinor}`}`,
			references: [`pp_${captureId}`, captureId],
			amountCents: refundMinor,
			refundedAt,
		});
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `pp_${captureId}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
	}

	// Razorpay partial & full refunds (refund.processed)
	if (gateway === 'razorpay' && event.event === 'refund.processed') {
		const r = event.payload?.refund?.entity;
		const amount = num(r?.amount);
		if (!r?.payment_id || !r?.id || amount <= 0) return c.json({ received: true, ignored: true });
		const refundedAt = Number.isSafeInteger(r.created_at) ? r.created_at : Math.floor(Date.now() / 1000);
		const result = await applyPartialRefundEvent(c.env.DB, {
			id: c.req.header('x-razorpay-event-id') || `rzp:refund:${r.id}`,
			siteId,
			gateway,
			refundId: `rzp_rf_${r.id}`,
			references: [r.payment_id],
			amountCents: amount,
			refundedAt,
		});
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, r.payment_id).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
	}

	// Modern Stripe invoices expose the PaymentIntent through invoice_payment.paid.
	if (gateway === 'stripe' && event.type === 'invoice_payment.paid') {
		const o = event.data?.object ?? {};
		const paymentId = objectId(o.invoice);
		const intent = objectId(o.payment?.payment_intent) || objectId(o.payment?.charge);
		if (!event.id || !paymentId || !intent) return c.text('Missing event or payment reference', 400);
		const result = await applyPaymentEvent(c.env.DB, { id: event.id, siteId, gateway, paymentId, references: [paymentId, intent] });
		return c.json(result.processed ? { received: true } : { received: true, deduplicated: true });
	}
	if (gateway === 'stripe') {
		const ch = event.data?.object ?? {};
		const at = Number.isSafeInteger(event.created) ? event.created : Math.floor(Date.now() / 1000);
		if (['refund.created', 'refund.updated', 'refund.failed', 'charge.refund.updated'].includes(event.type)) {
			const saved = await saveStripeActivity(c.env.DB, siteId, 'refund', ch, at);
			return c.json(saved ? { received: true } : { received: true, ignored: true });
		}
		if (event.type === 'charge.updated' || event.type === 'charge.succeeded') {
			const saved = await saveStripeActivity(c.env.DB, siteId, 'charge', ch, at);
			return c.json(saved ? { received: true } : { received: true, ignored: true });
		}
		if (event.type === 'charge.refunded') {
			// Older endpoints only subscribe to charge.refunded. Its cumulative snapshot is superseded by individual Refund records.
			if (await saveStripeActivity(c.env.DB, siteId, 'snapshot', ch, at)) {
				return c.json({ received: true, refunded: true });
			}
			if (!ch.refunded) return c.json({ received: true, ignored: true });
			const references = [objectId(ch.payment_intent), objectId(ch.invoice), objectId(ch)].filter(Boolean);
			if (!event.id || !references.length) return c.text('Missing event or payment reference', 400);
			const result = await applyPaymentEvent(c.env.DB, { id: event.id, siteId, gateway, references, refundedAt: at });
			return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
		}
	}

	const p = extractPayment(gateway, event, c.req.raw.headers);
	if (!p) return c.json({ received: true, ignored: true });
	if (!p.eventId || !p.paymentId) return c.text('Missing event or payment id', 400);
	const currency = p.currency.toUpperCase();
	const usdRates = await loadUsdRates(c.env.DB);
	if (!isSupportedCurrency(currency, usdRates)) {
		return c.json({ error: `Unsupported payment currency: ${currency}.` }, 422);
	}

	return c.json((await recordPayment(c.env, siteId, gateway, p, true, usdRates, site.currency ?? undefined)) === 'duplicate' ? { received: true, deduplicated: true } : { received: true });
});
