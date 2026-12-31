import type { WEBHOOK_GATEWAYS } from '@grosslytics/shared/constants';

export type Gateway = (typeof WEBHOOK_GATEWAYS)[number];
type GatewayGuide = { label: string; where: string; events: string; secret: string | null; secretNote?: string; link: string; /** Test and sandbox payments are not recorded */ liveOnly?: true };

export const VISITOR_ID_NOTE = 'Grosslytics creates the visitor ID for you. It shows which channel each sale came from. Without it, sales still count but may show as Unattributed.';

/** How to connect each payment provider: shown in onboarding and in Settings → Payments. */
export const GATEWAYS: Record<Gateway, GatewayGuide> = {
	stripe: {
		label: 'Stripe',
		where: 'Dashboard → Developers → Webhooks → Add endpoint',
		events: 'checkout.session.completed, checkout.session.async_payment_succeeded, invoice.paid, invoice_payment.paid, charge.updated, refund.created, refund.updated, refund.failed, charge.dispute.closed',
		secret: 'STRIPE_WEBHOOK_SECRET',
		link: 'Checkout and Payment Links on your site get client_reference_id added automatically. For Checkout Sessions created on your server, pass client_reference_id: the visitor id from localStorage.gl_vid.',
	},
	paddle: {
		label: 'Paddle',
		where: 'Developer tools → Notifications → New destination',
		events: 'transaction.completed, adjustment.created, adjustment.updated',
		secret: 'PADDLE_WEBHOOK_SECRET',
		link: 'Pass customData: { visitor_id: localStorage.gl_vid } when you open Paddle Checkout.',
	},
	polar: {
		label: 'Polar',
		where: 'Settings → Webhooks → Add endpoint (format: Raw)',
		events: 'order.paid, refund.created, refund.updated, dispute.created, dispute.updated',
		secret: 'POLAR_WEBHOOK_SECRET',
		link: 'Checkout links on your site get reference_id added automatically. Or set metadata.visitor_id to localStorage.gl_vid when you create the checkout.',
	},
	dodo: {
		label: 'Dodo Payments',
		where: 'Developer → Webhooks → Add endpoint',
		events: 'payment.succeeded, refund.succeeded, dispute.lost, dispute.accepted, dispute.won',
		secret: null,
		link: 'Checkout links on your site get metadata_visitor_id added automatically. With the API, pass metadata: { visitor_id: localStorage.gl_vid }.',
	},
	kelviq: {
		label: 'Kelviq',
		where: 'Developers → Webhooks → Add endpoint',
		events: 'checkout.completed, invoice.paid, refund.created, refund.updated',
		secret: null,
		link: 'Pass metadata: { visitor_id: localStorage.gl_vid } when creating the Kelviq checkout session.',
		liveOnly: true,
	},
	razorpay: {
		label: 'Razorpay',
		where: 'Account & Settings → Webhooks → Add new webhook',
		events: 'payment.captured, refund.processed, payment.dispute.lost, payment.dispute.won',
		secret: 'RAZORPAY_WEBHOOK_SECRET',
		link: 'Pass notes: { visitor_id: localStorage.gl_vid } in your Razorpay order or checkout options.',
	},
	lemonsqueezy: {
		label: 'Lemon Squeezy',
		where: 'Settings → Webhooks → Add endpoint',
		events: 'order_created, subscription_payment_success, order_refunded, subscription_payment_refunded, dispute_resolved',
		secret: null,
		link: 'Pass custom_data.visitor_id (from localStorage.gl_vid) in your checkout URL or API call.',
		liveOnly: true,
	},
	creem: {
		label: 'Creem',
		where: 'Developers → Webhooks → Add endpoint',
		events: 'checkout.completed, subscription.paid, refund.created, dispute.created',
		secret: null,
		link: 'Pass metadata: { visitor_id: localStorage.gl_vid } when creating the checkout.',
		liveOnly: true,
	},
	gumroad: {
		label: 'Gumroad',
		where: 'Settings → Advanced → Ping',
		events: 'Ping (sales only). For refunds and disputes, add resource subscriptions named refund, dispute and dispute_won to the same URL with Gumroad’s API',
		secret: null,
		secretNote: 'Gumroad pings are unsigned, so choose a long random key, save it in Dashboard → Settings → Payments → Gumroad, and replace YOUR_KEY in the Ping URL.',
		link: 'Product links on your site get ?visitor_id= added automatically.',
	},
	paypal: {
		label: 'PayPal',
		where: 'developer.paypal.com → Apps & Credentials → Webhooks → Add Webhook',
		events: 'PAYMENT.CAPTURE.COMPLETED, PAYMENT.CAPTURE.REFUNDED, PAYMENT.CAPTURE.REVERSED, PAYMENT.SALE.COMPLETED, PAYMENT.SALE.REFUNDED, PAYMENT.SALE.REVERSED, CUSTOMER.DISPUTE.RESOLVED',
		secret: null,
		secretNote: 'Save client_id:client_secret:webhook_id (add :sandbox for a sandbox app) in Dashboard → Settings → Payments → PayPal.',
		link: 'Set purchase_units[].custom_id to localStorage.gl_vid when creating the order. For subscriptions, set custom_id when creating the subscription.',
	},
	cashfree: {
		label: 'Cashfree',
		where: 'Developers → Webhooks → Add Webhook Endpoint',
		events: 'PAYMENT_SUCCESS_WEBHOOK, REFUND_STATUS_WEBHOOK, DISPUTE_CLOSED',
		secret: null,
		secretNote: 'Save your Cashfree client secret (Developers → API keys) in Dashboard → Settings → Payments → Cashfree.',
		link: 'Pass order_tags: { visitor_id: localStorage.gl_vid } when creating the order.',
	},
	revenuecat: {
		label: 'RevenueCat',
		where: 'Project Settings → Integrations → Webhooks → Add new configuration',
		events: 'INITIAL_PURCHASE, RENEWAL, NON_RENEWING_PURCHASE, CANCELLATION, REFUND_REVERSED',
		secret: null,
		secretNote: 'Save the Authorization header value you configure in RevenueCat under Dashboard → Settings → Payments → RevenueCat.',
		link: 'Set the subscriber attribute visitor_id to localStorage.gl_vid from your web visit.',
		liveOnly: true,
	},
};
