import { convertMinor } from './money.js';
import type { PaymentGateway } from './types.js';

/**
 * Payment gateway fee structures.
 * Used to automatically calculate net revenue from gross payments.
 *
 * Fees are defined as: fixedCents + (grossAmountCents * percentBps / 10000)
 *
 * Sources:
 * - Stripe: 2.9% + 30¢ (US domestic cards)
 * - Razorpay: 2.0% + 0¢ (India domestic)
 * - Polar: 5.0% + 0¢ (platform fee only)
 * - Paddle: 5.0% + 50¢ (includes tax remittance)
 * - Gumroad: 10% + 50¢ (direct sales)
 * - PayPal: 3.49% + 49¢ (US checkout)
 * - Cashfree: 1.95% + 0¢ (India domestic)
 * - Dodo Payments: 4% + 40¢ (merchant of record, includes tax remittance)
 * - Kelviq: 3.5% + 40¢ (merchant of record standard tier, used when mor_fee is not in webhook)
 * - RevenueCat: the store's cut comes with each event (takehome_percentage), so this default is unused
 */
const GATEWAY_FEES: Record<PaymentGateway, { fixedCents: number; percentBps: number }> = {
	stripe: { fixedCents: 30, percentBps: 290 },
	razorpay: { fixedCents: 0, percentBps: 200 },
	polar: { fixedCents: 0, percentBps: 500 },
	paddle: { fixedCents: 50, percentBps: 500 },
	gumroad: { fixedCents: 50, percentBps: 1000 },
	paypal: { fixedCents: 49, percentBps: 349 },
	cashfree: { fixedCents: 0, percentBps: 195 },
	revenuecat: { fixedCents: 0, percentBps: 0 },
	dodo: { fixedCents: 40, percentBps: 400 },
	kelviq: { fixedCents: 40, percentBps: 350 },
	lemonsqueezy: { fixedCents: 50, percentBps: 500 },
	creem: { fixedCents: 40, percentBps: 390 },
	custom: { fixedCents: 0, percentBps: 0 },
};

/**
 * Calculates the estimated gateway fee for a payment.
 *
 * @param gateway - Payment gateway identifier
 * @param grossAmountCents - Gross payment amount in cents
 * @returns Estimated fee in cents
 */
export function calculateGatewayFee(
	gateway: PaymentGateway,
	grossAmountCents: number,
	currency = 'USD',
	usdRates?: Readonly<Record<string, number>>,
): number {
	const { fixedCents, percentBps } = GATEWAY_FEES[gateway];
	const fixed = fixedCents > 0 && currency.toUpperCase() !== 'USD'
		? convertMinor(fixedCents, 'USD', currency, usdRates)
		: fixedCents;
	return Math.round(fixed + (grossAmountCents * percentBps) / 10000);
}

/**
 * Calculates net revenue after gateway fees.
 *
 * @param gateway - Payment gateway identifier
 * @param grossAmountCents - Gross payment amount in minor units of `currency`
 * @returns Object with gross, fee, and net amounts in minor units of `currency`
 */
export function calculateNetRevenue(
	gateway: PaymentGateway,
	grossAmountCents: number,
	currency = 'USD',
	usdRates?: Readonly<Record<string, number>>,
): { grossCents: number; feeCents: number; netCents: number } {
	const feeCents = calculateGatewayFee(gateway, grossAmountCents, currency, usdRates);
	return {
		grossCents: grossAmountCents,
		feeCents,
		netCents: grossAmountCents - feeCents,
	};
}

/**
 * Masks an email for privacy display (e.g., "r***@gmail.com")
 */
export function maskEmail(email: string): string {
	const [local, domain] = email.split('@');
	if (!local || !domain) return '***@***';
	return `${local[0]}***@${domain}`;
}

/** USD per 1M tokens [input, output] for common LLM models; used when caller omits explicit costMicroUsd. */
const AI_MODEL_RATES_PER_M: ReadonlyArray<[RegExp, number, number]> = [
	[/claude-3-5-haiku|claude-haiku/i, 0.8, 4.0],
	[/claude-3-5-sonnet|claude-3-7-sonnet|claude-sonnet-4/i, 3.0, 15.0],
	[/claude-opus/i, 15.0, 75.0],
	[/gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini/i, 0.15, 0.6],
	[/gpt-4\.1-nano|gpt-5-nano/i, 0.1, 0.4],
	[/gpt-4o|gpt-4\.1|gpt-5/i, 2.5, 10.0],
	[/o3-mini|o4-mini/i, 1.1, 4.4],
	[/gemini-2\.[05]-flash|gemini-flash/i, 0.15, 0.6],
	[/gemini-2\.[05]-pro|gemini-pro/i, 1.25, 10.0],
	[/deepseek-chat|deepseek-v3/i, 0.27, 1.1],
	[/deepseek-reasoner|deepseek-r1/i, 0.55, 2.19],
	[/mistral-small/i, 0.1, 0.3],
	[/mistral-large/i, 2.0, 6.0],
];

/** Estimates LLM call cost in micro-USD (1e-6 USD). Returns 0 for unknown models when no explicit cost is supplied. */
export function estimateAiCostMicroUsd(model: string, inputTokens: number, outputTokens: number): number {
	const hit = AI_MODEL_RATES_PER_M.find(([re]) => re.test(model));
	if (!hit) return 0;
	return Math.max(0, Math.round(inputTokens * hit[1] + outputTokens * hit[2]));
}

