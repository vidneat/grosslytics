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

