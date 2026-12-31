import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { calculateNetRevenue, maskEmail } from '@grosslytics/shared/fees';
import { timeToConvertHours } from '@grosslytics/shared/attribution';
import { WEBHOOK_GATEWAYS } from '@grosslytics/shared/constants';
import { applyPartialRefundEvent, applyPaymentEvent, D1StorageAdapter, loadUsdRates, reverseRefund } from '@grosslytics/db-d1';
import type { PaymentGateway, PaymentRecord } from '@grosslytics/shared/types';
import type { Bindings } from '../env.js';
import { paypalSignature, safeEqual, verifyWebhook } from '../verify.js';
import { clientKey, limited } from '../limits.js';
import { convertMinor, isSupportedCurrency, minorFxRates, reportingCurrency, toMinor } from '@grosslytics/shared/money';
import { hashSiteIdentity, readSiteSecret, sha256Email } from '../site-secrets.js';
import { saveStripeActivity, stripeRefundedCents } from '../stripe-revenue.js';
import { dispatchRefundAlert, dispatchSaleAlert } from '../alerts.js';
import { dispatchConversionApis } from '../integrations.js';

/** Set once a webhook reaches a site that has a secret for its gateway; `event` once the signature is verified. */
type Delivery = { siteId: string; gateway: PaymentGateway; event?: string };

export const webhooksRoute = new Hono<{ Bindings: Bindings; Variables: { delivery?: Delivery } }>();
webhooksRoute.use('*', bodyLimit({ maxSize: 512 * 1024 }));
webhooksRoute.use('/:gateway', async (c, next) => {
	await next();
	const delivery = c.get('delivery');
	// A rate limit says nothing about whether the connection works.
	if (!delivery || c.res.status === 429) return;
	// Best-effort: the provider's response must not depend on this.
	await recordDelivery(c.env.DB, delivery, c.res.clone()).catch(() => {});
});

async function recordDelivery(db: D1Database, { siteId, gateway, event }: Delivery, res: Response): Promise<void> {
	const at = Math.floor(Date.now() / 1000);
	if (res.ok) {
		await db.prepare(
			`INSERT INTO webhook_health (site_id, gateway, last_event_at, last_event) VALUES (?, ?, ?, ?)
			 ON CONFLICT (site_id, gateway) DO UPDATE SET last_event_at = excluded.last_event_at, last_event = excluded.last_event`,
		).bind(siteId, gateway, at, event ?? 'event').run();
		return;
	}
	const reason = res.status === 401 ? (gateway === 'gumroad' ? 'The key in the ping URL does not match the saved key.' : 'The signature does not match the saved secret.')
		: res.status === 503 ? 'The saved secret could not be read. Save it again.'
		: res.status === 422 ? (await res.json<{ error: string }>()).error
		: res.status === 400 ? `${await res.text()}.`
		: 'Grosslytics could not process the event.';
	const error = event ? `${event}: ${reason}` : reason;
	// Anyone can post a bad signature, so a repeated error is written at most once a minute,
	// and none counts while the saved secret has verified an event in the last day.
	await db.prepare(
		`INSERT INTO webhook_health (site_id, gateway, last_error_at, last_error) VALUES (?1, ?2, ?3, ?4)
		 ON CONFLICT (site_id, gateway) DO UPDATE SET last_error_at = excluded.last_error_at, last_error = excluded.last_error
		 WHERE (last_error IS NOT excluded.last_error OR last_error_at < excluded.last_error_at - 60 OR last_event_at >= last_error_at)
		 AND (?5 != 401 OR COALESCE(last_event_at, 0) < excluded.last_error_at - 86400)`,
	).bind(siteId, gateway, at, error, res.status).run();
}

/** The provider's own name for the event. */
const eventName = (gateway: PaymentGateway, event: any): string => {
	const name = gateway === 'gumroad' ? 'sale ping' : event?.meta?.event_name ?? event?.event?.type ?? event?.event_type ?? event?.eventType ?? event?.type ?? event?.event;
	return typeof name === 'string' && name ? name.slice(0, 80) : 'event';
};

// Per-IP cap on failed PayPal verifications so one forging IP cannot exhaust a victim site's PayPal API/rate-limit budget.
const paypalFails = new Map<string, { count: number; resetAt: number }>();
const PAYPAL_FAIL_MAX = 5;
function paypalFailBlocked(ip: string, now = Date.now()): boolean {
	const entry = paypalFails.get(ip);
	return !!entry && entry.resetAt > now && entry.count >= PAYPAL_FAIL_MAX;
}
function recordPaypalFail(ip: string, now = Date.now()): void {
	if (paypalFails.size > 5_000) paypalFails.clear();
	const entry = paypalFails.get(ip);
	if (!entry || entry.resetAt <= now) paypalFails.set(ip, { count: 1, resetAt: now + 60_000 });
	else entry.count++;
}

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
	razorpay: (e) => {
		const p = e.payload?.payment?.entity;
		if (e.event !== 'payment.captured' || !p) return null;
		return {
			eventId: `rzp:${p.id}`,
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
		// Subscription payments arrive as v1 sales, with the subscription's custom_id as `custom`.
		if (e.event_type === 'PAYMENT.SALE.COMPLETED') {
			if (String(o.state).toLowerCase() !== 'completed' || !o.id) return null;
			const currency = o.amount?.currency || 'usd';
			const fee = o.transaction_fee;
			return {
				eventId: e.id,
				paymentId: `pp_${o.id}`,
				grossCents: toMinor(o.amount?.total, currency),
				currency,
				email: '',
				visitorId: o.custom || o.custom_id || undefined,
				planName: 'PayPal Subscription',
				isRenewal: false,
				subscriptionId: o.billing_agreement_id || undefined,
				feeCents: fee?.value == null || (fee.currency && fee.currency.toUpperCase() !== currency.toUpperCase()) ? undefined : toMinor(fee.value, currency),
				createdAt: Math.floor(Date.parse(o.create_time) / 1000) || undefined,
			};
		}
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
			// The first invoice repeats the sale that order_created already records.
			if (a.status !== 'paid' || a.billing_reason === 'initial') return null;
			return {
				eventId: `ls:sub_pay:${id}`,
				paymentId: `ls_inv_${id}`,
				grossCents: num(a.total),
				currency: a.currency || 'usd',
				email: a.user_email || '',
				visitorId: vidOf(e.meta?.custom_data),
				planName: a.product_name || 'Subscription',
				isRenewal: true,
				subscriptionId: a.subscription_id ? String(a.subscription_id) : undefined,
				taxCents: num(a.tax),
				createdAt: a.created_at ? Math.floor(Date.parse(a.created_at) / 1000) || undefined : undefined,
			};
		}
		return null;
	},
	// Creem: HMAC-SHA256 hex in creem-signature; metadata.visitor_id passed at checkout.
	// A first subscription payment sends both events with one transaction ID, so it is stored once.
	creem: (e) => {
		const ev = e.eventType || e.type;
		const o = e.object ?? e.data ?? {};
		const paid = ev === 'checkout.completed' ? o.order : ev === 'subscription.paid' ? o.last_transaction : null;
		if (!paid?.id) return null;
		const subId = ev === 'subscription.paid' ? o.id : objectId(o.subscription);
		return {
			eventId: `creem:${ev}:${paid.id}`,
			paymentId: `creem_${ev === 'checkout.completed' ? objectId(paid.transaction) || paid.id : paid.id}`,
			// `amount` is before tax and discounts; `amount_paid` is what the customer paid.
			grossCents: num(paid.amount_paid ?? num(paid.amount) + num(paid.tax_amount)),
			currency: paid.currency || 'usd',
			email: o.customer?.email || '',
			visitorId: vidOf(o.metadata),
			planName: o.product?.name || 'Creem Payment',
			isRenewal: false,
			subscriptionId: subId || undefined,
			country: o.customer?.country,
			taxCents: num(paid.tax_amount),
		};
	},
	// Kelviq: HMAC-SHA256 hex in webhook-signature (v1,<hex>). Every payment sends invoice.paid, which has the order ID
	// refunds use. checkout.completed shares no ID with it, so linkKelviqCheckout() only takes the visitor from it.
	kelviq: (e) => {
		const o = e.data?.object ?? {};
		if (e.type !== 'invoice.paid' || e.test === true || !o.order_id) return null;
		const paidAt = Math.floor(Date.parse(o.paid_at ?? e.created_at) / 1000) || undefined;
		return {
			eventId: `kelviq:invoice.paid:${o.id}`,
			paymentId: `kelviq_${o.order_id}`,
			grossCents: num(o.amount_total_units),
			currency: o.currency || 'usd',
			email: o.customer?.email || '',
			planName: o.product?.name || 'Kelviq Payment',
			isRenewal: false,
			subscriptionId: o.subscription_id || undefined,
			country: o.customer?.billing_address?.country || undefined,
			feeCents: o.platform_fee_units == null || o.platform_fee_currency !== o.currency ? undefined : num(o.platform_fee_units),
			createdAt: paidAt,
		};
	},
	custom: () => null,
};

/** A chargeback, or an app store refund: `undone` once the money comes back. */
interface Clawback {
	/** Payment IDs to look for */
	references: string[];
	/** null: the whole payment */
	amountCents: number | null;
	undone: boolean;
}

/** The PayPal capture or sale a refund or reversal belongs to. */
const paypalParent = (o: any): string =>
	o.sale_id || o.capture_id || (Array.isArray(o.links) ? o.links.find((l: any) => (l?.rel === 'up' || l?.rel === 'sale') && typeof l?.href === 'string')?.href.split('/').filter(Boolean).pop() : '') || '';

/**
 * Chargebacks count once the money is gone: when the dispute is lost or accepted, not while it is open.
 * Stripe keeps its own ledger, Creem reports disputes like refunds, Lemon Squeezy refunds them, and Kelviq has no dispute webhook.
 */
const CLAWBACKS: Partial<Record<PaymentGateway, (event: any) => Clawback | null>> = {
	paddle: (e) => {
		const a = e.data ?? {};
		if (!['adjustment.created', 'adjustment.updated'].includes(e.event_type) || !['chargeback', 'chargeback_reverse'].includes(a.action)) return null;
		// Paddle marks a chargeback `reversed` when it creates the matching chargeback_reverse.
		if (a.status !== 'approved' && a.status !== 'reversed') return null;
		return { references: [a.transaction_id], amountCents: Math.abs(num(a.totals?.total)), undone: a.action === 'chargeback_reverse' || a.status === 'reversed' };
	},
	polar: (e) => {
		const d = e.data ?? {};
		if (!['dispute.created', 'dispute.updated'].includes(e.type) || !['lost', 'won'].includes(d.status)) return null;
		return { references: [d.order_id], amountCents: num(d.amount) + num(d.tax_amount), undone: d.status === 'won' };
	},
	dodo: (e) => {
		if (!['dispute.lost', 'dispute.accepted', 'dispute.won'].includes(e.type) || !e.data?.payment_id) return null;
		// Dodo sends the amount as text without documenting its unit, so a lost dispute counts as the whole payment.
		return { references: [`dodo_${e.data.payment_id}`], amountCents: null, undone: e.type === 'dispute.won' };
	},
	razorpay: (e) => {
		const d = e.payload?.dispute?.entity;
		if (!d || !['payment.dispute.lost', 'payment.dispute.won'].includes(e.event)) return null;
		return { references: [d.payment_id], amountCents: num(d.amount_deducted ?? d.amount), undone: e.event === 'payment.dispute.won' };
	},
	paypal: (e) => {
		const o = e.resource ?? {};
		if (e.event_type === 'CUSTOMER.DISPUTE.RESOLVED' && /^RESOLVED_SELLER_FAVOU?R$/.test(o.dispute_outcome?.outcome_code)) {
			return { references: (o.disputed_transactions ?? []).map((t: any) => t?.seller_transaction_id && `pp_${t.seller_transaction_id}`), amountCents: 0, undone: true };
		}
		if (e.event_type !== 'PAYMENT.CAPTURE.REVERSED' && e.event_type !== 'PAYMENT.SALE.REVERSED') return null;
		const parent = paypalParent(o) || o.id;
		return { references: [parent && `pp_${parent}`], amountCents: Math.abs(toMinor(o.amount?.value ?? o.amount?.total, o.amount?.currency_code ?? o.amount?.currency ?? 'usd')), undone: false };
	},
	cashfree: (e) => {
		const d = e.data?.dispute ?? {};
		const orderId = e.data?.order_details?.order_id;
		// A retrieval only asks for information; no money moves.
		const [, outcome] = /^(?!RETRIEVAL_)[A-Z_]+_MERCHANT_(LOST|ACCEPTED|WON)$/.exec(d.dispute_status) ?? [];
		if (e.type !== 'DISPUTE_CLOSED' || !outcome || !orderId) return null;
		return { references: [`cf_${orderId}`], amountCents: toMinor(d.dispute_amount, d.dispute_amount_currency || 'inr'), undone: outcome === 'WON' };
	},
	// A ping carries the sale's current state. Gumroad only sends dispute pings to resource subscriptions made with its API.
	gumroad: (e) => e.disputed === 'true' && e.sale_id
		? { references: [`gum_${e.sale_id}`], amountCents: num(e.price), undone: e.dispute_won === 'true' }
		: null,
	// The stores report refunds and chargebacks the same way: a cancellation with a negative price.
	revenuecat: (e) => {
		const o = e.event ?? {};
		const undone = o.type === 'REFUND_REVERSED';
		const price = Number(o.price_in_purchased_currency);
		if (!o.transaction_id || !(undone || (o.type === 'CANCELLATION' && o.cancel_reason === 'CUSTOMER_SUPPORT' && price < 0))) return null;
		return { references: [`rc_${o.transaction_id}`], amountCents: Math.abs(toMinor(price, o.currency || 'usd')) || 0, undone };
	},
};

/** Whether the provider marks this as a test or sandbox event. Only known test values count, so an unknown one never drops real revenue. */
const isTestEvent = (gateway: PaymentGateway, event: any): boolean => {
	if (gateway === 'revenuecat') return event?.event?.environment === 'SANDBOX';
	if (gateway === 'lemonsqueezy') return event?.data?.attributes?.test_mode === true;
	if (gateway === 'creem') return ['test', 'sandbox', 'local'].includes((event?.object ?? event?.data)?.mode);
	return false;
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
	const rawEmailHash = p.email ? await sha256Email(p.email) : undefined;
	const emailHash = rawEmailHash ? await hashSiteIdentity(env, siteId, rawEmailHash) : undefined;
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
				// Meta CAPI requires raw SHA-256(email); keep it transient in memory and never persist it in D1.
				emailHash: rawEmailHash,
				grossCents: liveGross,
				currency: targetCurrency,
				createdAt: at,
			}).catch(() => {});
		}
	}
	return result.inserted ? 'recorded' : 'updated';
}

const buyerEmailHash = async (env: Bindings, siteId: string, email: string) => hashSiteIdentity(env, siteId, await sha256Email(email));

/** Links a Kelviq checkout's visitor to the buyer's email, which invoice.paid matches on, and fills an invoice that arrived first. */
async function linkKelviqCheckout(env: Bindings, siteId: string, event: any): Promise<void> {
	const o = event.data?.object ?? {};
	const visitorId = vidOf(o.metadata);
	if (!visitorId || !o.customer?.email) return;
	const emailHash = await buyerEmailHash(env, siteId, o.customer.email);
	const buyer = await new D1StorageAdapter(env.DB).findBuyer(siteId, visitorId, emailHash);
	if (!buyer) return;
	// shortcut: if both events are processed in the same few milliseconds the sale can stay unattributed; queue them if that shows up.
	await env.DB.prepare(
		`UPDATE payment_records AS p SET visitor_id = v.visitor_id, first_touch_source = v.first_source, last_touch_source = v.last_source,
		 time_to_convert_hours = ROUND(MAX(0, p.created_at - v.first_seen_at) / 3600.0, 1),
		 buyer_read_sec = v.total_active_read_sec, buyer_scroll_pct = v.max_scroll_pct,
		 country = CASE WHEN p.country = 'XX' THEN COALESCE(v.country, 'XX') ELSE p.country END, city = COALESCE(p.city, v.city)
		 FROM visitors v WHERE v.site_id = p.site_id AND v.visitor_id = ?1 AND p.site_id = ?2 AND p.gateway = 'kelviq'
		 AND p.customer_email_hash = ?3 AND p.first_touch_source = 'Unattributed' AND v.first_seen_at <= p.created_at`,
	).bind(buyer.visitorId, siteId, emailHash).run();
}

/** Saves a Stripe refund, lost dispute or running total, and alerts only on what it adds: Stripe reports one refund through several events. */
async function saveStripeRefund(env: Bindings, siteId: string, kind: 'refund' | 'snapshot', obj: any, at: number): Promise<boolean> {
	const charge = kind === 'refund' ? objectId(obj.charge) : objectId(obj);
	const reference = objectId(obj.payment_intent) || charge;
	const before = await stripeRefundedCents(env.DB, siteId, reference, charge);
	if (!(await saveStripeActivity(env.DB, siteId, kind, obj, at))) return false;
	const total = await stripeRefundedCents(env.DB, siteId, reference, charge);
	if (total > before) {
		// shortcut: keyed by the running total so parallel events alert once; a refund that fails and is repeated for the same amount is not alerted again.
		const refund = { id: `${charge || reference}:${total}`, amountCents: total - before };
		for (const ref of new Set([reference, charge])) if (ref) await dispatchRefundAlert(env, siteId, 'stripe', ref, refund).catch(() => {});
	}
	return true;
}

// POST /api/webhooks/:gateway?siteId=...
webhooksRoute.post('/:gateway', async (c) => {
	const gateway = c.req.param('gateway') as PaymentGateway;
	if (!(WEBHOOK_GATEWAYS as readonly string[]).includes(gateway)) return c.text('Unknown gateway', 404);

	const siteId = c.req.query('siteId');
	if (!siteId) return c.text('siteId required', 400);
	const sourceIp = clientKey(c.req.raw);
	if (gateway === 'paypal') {
		if (!paypalSignature(c.req.raw.headers)) return c.text('Invalid signature', 401);
		if (c.env.ENVIRONMENT === 'production' && !c.env.PAYPAL_LIMITER) return c.text('PayPal rate limiting is unavailable', 503);
		if (paypalFailBlocked(sourceIp) || await limited(c.env.PAYPAL_LIMITER, `source:${sourceIp}`)) return c.text('Rate limited', 429);
	}

	const site = await new D1StorageAdapter(c.env.DB).getSite(siteId);
	if (!site) return c.text('Unknown site', 404);
	const saved = await c.env.DB.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?').bind(siteId, gateway).first<{ secret: string }>();
	// Legacy environment credentials belong to one self-hosted site.
	let secret = '';
	if (saved) {
		c.set('delivery', { siteId, gateway });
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

	if (secret) c.set('delivery', { siteId, gateway });

	// Fail closed: unsigned or unconfigured webhooks are never trusted.
	// Gumroad pings carry no signature, so its secret is a key in the ping URL instead.
	const body = await c.req.text();
	if (secret && gateway === 'paypal' && await limited(c.env.PAYPAL_LIMITER, `site:${siteId}`)) return c.text('Rate limited', 429);
	const ok = !!secret && (gateway === 'gumroad' ? safeEqual(c.req.query('key') || '', secret) : await verifyWebhook(gateway, secret, body, c.req.raw.headers));
	if (!ok) {
		if (gateway === 'paypal') recordPaypalFail(sourceIp);
		return c.text('Invalid signature', 401);
	}

	let event: any;
	try {
		event = gateway === 'gumroad' ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body);
	} catch {
		return c.text('Invalid JSON', 400);
	}
	const isTest = isTestEvent(gateway, event);
	c.set('delivery', { siteId, gateway, event: `${eventName(gateway, event)}${isTest ? ' (test, not counted)' : ''}` });
	if (isTest) return c.json({ received: true, ignored: true, test: true });

	// Gumroad sends the sale again with refunded=true
	if (gateway === 'gumroad' && event.refunded === 'true' && event.sale_id) {
		const result = await applyPaymentEvent(c.env.DB, { id: `gumroad:refund:${event.sale_id}`, siteId, gateway, references: [`gum_${event.sale_id}`], refundedAt: Math.floor(Date.now() / 1000) });
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, `gum_${event.sale_id}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	const clawback = CLAWBACKS[gateway]?.(event);
	if (clawback) {
		const references = clawback.references.filter(Boolean);
		if (!references.length) return c.text('Missing payment reference', 400);
		// shortcut: one chargeback per payment, so later stages of a dispute can't count twice; key by dispute if partial disputes add up.
		const refundId = (reference: string) => `clawback:${reference}`;
		if (clawback.undone) {
			let reversed = false;
			for (const reference of references) reversed = (await reverseRefund(c.env.DB, siteId, gateway, refundId(reference))) || reversed;
			return c.json({ received: true, reversed });
		}
		const reference = references[0]!;
		const amountCents = clawback.amountCents ?? (await c.env.DB.prepare(
			'SELECT COALESCE(a.charged_cents, p.gross_amount_cents) AS n FROM payment_records p LEFT JOIN payment_audit a USING (site_id, gateway, payment_id) WHERE p.site_id = ? AND p.gateway = ? AND p.payment_id = ?',
		).bind(siteId, gateway, reference).first<{ n: number }>())?.n ?? 0;
		if (amountCents <= 0) return c.json({ received: true, ignored: true });
		const result = await applyPartialRefundEvent(c.env.DB, {
			id: refundId(reference), siteId, gateway, refundId: refundId(reference), references, amountCents, refundedAt: Math.floor(Date.now() / 1000),
		});
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, reference, { id: `${refundId(reference)}:${Date.now()}`, amountCents }).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
	}

	// Cashfree refunds. An auto refund returns a failed or duplicate payment that was never recorded as a sale.
	if (gateway === 'cashfree' && event.type === 'REFUND_STATUS_WEBHOOK') {
		const r = event.data?.refund ?? {};
		const amount = toMinor(r.refund_amount, r.refund_currency || 'inr');
		if (r.refund_status !== 'SUCCESS' || !r.cf_refund_id || !r.order_id || !(amount > 0)) return c.json({ received: true, ignored: true });
		const result = await applyPartialRefundEvent(c.env.DB, {
			id: `cf:refund:${r.cf_refund_id}`,
			siteId,
			gateway,
			refundId: `cf_rf_${r.cf_refund_id}`,
			references: [`cf_${r.order_id}`],
			amountCents: amount,
			refundedAt: Math.floor(Date.parse(r.processed_at) / 1000) || Math.floor(Date.now() / 1000),
		});
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `cf_${r.order_id}`, { id: `cf_rf_${r.cf_refund_id}`, amountCents: amount }).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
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
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, adjustment.transaction_id, { id: `paddle_adj_${adjustment.id}`, amountCents: partialAmount }).catch(() => {});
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
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `dodo_${r.payment_id}`, { id: `dodo_pr_${r.refund_id || `${r.payment_id}_${partialAmount}`}`, amountCents: partialAmount }).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: true } : { received: true, deduplicated: true });
		}
		if (r.is_partial !== false) return c.json({ received: true, ignored: true });
		const result = await applyPaymentEvent(c.env.DB, { id: `dodo:refund:${r.refund_id || r.payment_id}`, siteId, gateway, references: [`dodo_${r.payment_id}`], refundedAt });
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, `dodo_${r.payment_id}`).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// Lemon Squeezy full & partial refunds. A lost dispute is refunded too: dispute_resolved carries the same order or invoice, with its refund state.
	if (gateway === 'lemonsqueezy' && ['order_refunded', 'subscription_payment_refunded', 'dispute_resolved'].includes(event.meta?.event_name)) {
		const id = event.data?.id ? String(event.data.id) : '';
		const a = event.data?.attributes ?? {};
		const isInvoice = event.meta.event_name === 'subscription_payment_refunded' || event.data?.type === 'subscription-invoices';
		let reference = `${isInvoice ? 'ls_inv_' : 'ls_'}${id}`;
		const refundedAt = a.refunded_at ? Math.floor(Date.parse(a.refunded_at) / 1000) || Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000);
		const full = a.refunded === true || (num(a.total) > 0 && num(a.refunded_amount) >= num(a.total));
		if (!id) return c.json({ received: true, ignored: true });
		// A first subscription invoice is stored under its order, and carries no order ID: find it by buyer, total and time.
		if (a.billing_reason === 'initial' && a.user_email) {
			const row = await c.env.DB.prepare(
				`SELECT p.payment_id FROM payment_records p JOIN payment_audit a USING (site_id, gateway, payment_id)
				 WHERE p.site_id = ?1 AND p.gateway = 'lemonsqueezy' AND (p.payment_id = ?2 OR (p.customer_email_hash = ?3 AND a.charged_cents = ?4
				 AND p.payment_id NOT LIKE 'ls\\_inv\\_%' ESCAPE '\\' AND ABS(p.created_at - ?5) < 86400))
				 ORDER BY p.payment_id = ?2 DESC, ABS(p.created_at - ?5) LIMIT 1`,
			).bind(siteId, reference, await buyerEmailHash(c.env, siteId, a.user_email), num(a.total), Math.floor(Date.parse(a.created_at) / 1000) || 0).first<{ payment_id: string }>();
			reference = row?.payment_id ?? reference;
		}
		// refunded_amount is a field of the order or invoice, so it is a running total: record only what is new.
		const before = await c.env.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payment_partial_refunds WHERE site_id = ? AND gateway = 'lemonsqueezy' AND payment_id = ?")
			.bind(siteId, reference).first<{ n: number }>();
		const alreadyRefunded = before?.n ?? 0;
		if (!full || alreadyRefunded > 0) {
			const total = full ? num(a.total) : num(a.refunded_amount);
			const partialAmount = total - alreadyRefunded;
			if (partialAmount <= 0) return c.json({ received: true, ignored: true });
			const result = await applyPartialRefundEvent(c.env.DB, {
				id: `ls:partial:${reference}:${total}`,
				siteId,
				gateway,
				refundId: `ls_pr_${reference.slice(3)}_${total}`,
				references: [reference],
				amountCents: partialAmount,
				refundedAt,
			});
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, reference, { id: `ls_pr_${reference.slice(3)}_${total}`, amountCents: partialAmount }).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
		}
		const result = await applyPaymentEvent(c.env.DB, {
			id: `ls:refund:${isInvoice ? 'subscription_payment_refunded' : 'order_refunded'}:${id}`,
			siteId,
			gateway,
			references: [reference],
			refundedAt,
		});
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, reference).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// Creem full & partial refunds, and chargebacks: it takes the money when the dispute opens and sends no later event.
	if (gateway === 'creem' && ['refund.created', 'dispute.created'].includes(event.eventType || event.type)) {
		const o = event.object ?? event.data ?? {};
		const transactionId = objectId(o.transaction);
		const orderId = o.order?.id || o.transaction?.order;
		if (!transactionId && !orderId) return c.json({ received: true, ignored: true });
		// Renewals are stored by transaction. Sales recorded before that used the order ID.
		const row = await c.env.DB.prepare(
			`SELECT p.payment_id, COALESCE(a.charged_cents, p.gross_amount_cents) AS charged FROM payment_records p LEFT JOIN payment_audit a USING (site_id, gateway, payment_id)
			 WHERE p.site_id = ?1 AND p.gateway = 'creem' AND p.payment_id IN (?2, ?3) ORDER BY p.payment_id = ?2 DESC LIMIT 1`,
		).bind(siteId, `creem_${transactionId}`, `creem_${orderId}`).first<{ payment_id: string; charged: number }>();
		const reference = row?.payment_id ?? `creem_${transactionId || orderId}`;
		// refund_amount and transaction.amount_paid are in the customer's currency, which can differ from the stored sale's.
		const paid = num(o.transaction?.amount_paid ?? o.order?.amount_paid ?? o.order?.amount);
		const amount = o.object === 'dispute' ? o.amount : o.refund_amount;
		const refunded = num(amount);
		// A dispute goes in the amount ledger even when full, so it adds to earlier partial refunds.
		const full = o.object !== 'dispute' && (amount == null || paid <= 0 || refunded >= paid);
		const refundedAt = Math.floor(Date.now() / 1000);
		if (!full) {
			const partialAmount = paid > 0 ? Math.round((refunded * (row?.charged ?? paid)) / paid) : refunded;
			if (partialAmount <= 0) return c.json({ received: true, ignored: true });
			const result = await applyPartialRefundEvent(c.env.DB, {
				id: `creem:partial:${o.id || reference}:${partialAmount}`,
				siteId,
				gateway,
				refundId: `creem_pr_${o.id || `${reference}_${partialAmount}`}`,
				references: [reference],
				amountCents: partialAmount,
				refundedAt,
			});
			if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, reference, { id: `creem_pr_${o.id || `${reference}_${partialAmount}`}`, amountCents: partialAmount }).catch(() => {});
			return c.json(result.processed ? { received: true, refunded: true, partial: true } : { received: true, deduplicated: true });
		}
		const result = await applyPaymentEvent(c.env.DB, {
			id: `creem:refund:${o.id || reference}`,
			siteId,
			gateway,
			references: [reference],
			refundedAt,
		});
		if (result.processed) await dispatchRefundAlert(c.env, siteId, gateway, reference).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true } : { received: true, deduplicated: true });
	}

	// checkout.completed is not a sale here: invoice.paid records it.
	if (gateway === 'kelviq' && event.type === 'checkout.completed' && event.test !== true) {
		await linkKelviqCheckout(c.env, siteId, event);
		return c.json({ received: true });
	}

	// Kelviq and Polar send one refund object per refund, first as pending. order.refunded repeats it as a running total, so it is ignored.
	if ((gateway === 'kelviq' || gateway === 'polar') && (event.type === 'refund.created' || event.type === 'refund.updated')) {
		const r = (gateway === 'kelviq' ? event.data?.object : event.data) ?? {};
		const amount = gateway === 'kelviq' ? num(r.amount_units) : num(r.amount);
		// A Polar refund of tax alone does not change revenue.
		if (event.test === true || String(r.status).toLowerCase() !== 'succeeded' || !r.id || !r.order_id || amount <= 0) return c.json({ received: true, ignored: true });
		const reference = gateway === 'kelviq' ? `kelviq_${r.order_id}` : r.order_id;
		const result = await applyPartialRefundEvent(c.env.DB, {
			id: `${gateway}:refund:${r.id}`,
			siteId,
			gateway,
			refundId: `${gateway}_rf_${r.id}`,
			references: [reference],
			amountCents: amount + (gateway === 'polar' ? num(r.tax_amount) : 0),
			refundedAt: Math.floor(Date.parse(event.created_at ?? event.timestamp) / 1000) || Math.floor(Date.now() / 1000),
		});
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, reference, { id: `${gateway}_rf_${r.id}`, amountCents: amount + (gateway === 'polar' ? num(r.tax_amount) : 0) }).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
	}

	// PayPal partial & full refunds of captures and subscription payments
	if (gateway === 'paypal' && (event.event_type === 'PAYMENT.CAPTURE.REFUNDED' || event.event_type === 'PAYMENT.SALE.REFUNDED')) {
		const o = event.resource ?? {};
		const captureId = paypalParent(o) || o.supplementary_data?.related_ids?.order_id || o.custom_id;
		const currency = o.amount?.currency_code || o.amount?.currency || 'usd';
		const refundMinor = Math.abs(toMinor(o.amount?.value ?? o.amount?.total, currency));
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
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, `pp_${captureId}`, { id: `pp_rf_${o.id || `${captureId}_${refundMinor}`}`, amountCents: refundMinor }).catch(() => {});
		return c.json(result.processed ? { received: true, refunded: true, partial: !result.fullyRefunded } : { received: true, deduplicated: true });
	}

	// Razorpay partial & full refunds (refund.processed)
	if (gateway === 'razorpay' && event.event === 'refund.processed') {
		const r = event.payload?.refund?.entity;
		const amount = num(r?.amount);
		if (!r?.payment_id || !r?.id || amount <= 0) return c.json({ received: true, ignored: true });
		const refundedAt = Number.isSafeInteger(r.created_at) ? r.created_at : Math.floor(Date.now() / 1000);
		const result = await applyPartialRefundEvent(c.env.DB, {
			id: `rzp:refund:${r.id}`,
			siteId,
			gateway,
			refundId: `rzp_rf_${r.id}`,
			references: [r.payment_id],
			amountCents: amount,
			refundedAt,
		});
		if (result.processed && result.matched) await dispatchRefundAlert(c.env, siteId, gateway, r.payment_id, { id: `rzp_rf_${r.id}`, amountCents: amount }).catch(() => {});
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
			const saved = await saveStripeRefund(c.env, siteId, 'refund', ch, at);
			return c.json(saved ? { received: true } : { received: true, ignored: true });
		}
		// A lost dispute is a refund the bank made; its fee comes with the dispute.
		// shortcut: an endpoint with only charge.refunded loses a disputed charge's earlier partial refund; subscribe it to refund.created.
		if (event.type === 'charge.dispute.closed' && ch.status === 'lost') {
			const fees = Array.isArray(ch.balance_transactions) ? ch.balance_transactions.filter((b: any) => b?.currency === ch.currency) : [];
			const saved = await saveStripeRefund(c.env, siteId, 'refund', {
				...ch, status: 'succeeded',
				balance_transaction: fees.length ? { currency: ch.currency, fee: fees.reduce((sum: number, b: any) => sum + num(b.fee), 0) } : undefined,
			}, at);
			return c.json(saved ? { received: true, refunded: true } : { received: true, ignored: true });
		}
		if (event.type === 'charge.updated' || event.type === 'charge.succeeded') {
			const saved = await saveStripeActivity(c.env.DB, siteId, 'charge', ch, at);
			return c.json(saved ? { received: true } : { received: true, ignored: true });
		}
		if (event.type === 'charge.refunded') {
			// Older endpoints only subscribe to charge.refunded. Its cumulative snapshot is superseded by individual Refund records.
			if (await saveStripeRefund(c.env, siteId, 'snapshot', ch, at)) {
				return c.json({ received: true, refunded: true });
			}
			if (!ch.refunded) return c.json({ received: true, ignored: true });
			const references = [objectId(ch.payment_intent), objectId(ch.invoice), objectId(ch)].filter(Boolean);
			if (!event.id || !references.length) return c.text('Missing event or payment reference', 400);
			const result = await applyPaymentEvent(c.env.DB, { id: event.id, siteId, gateway, references, refundedAt: at });
			if (result.processed) for (const ref of references) await dispatchRefundAlert(c.env, siteId, gateway, ref).catch(() => {});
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
