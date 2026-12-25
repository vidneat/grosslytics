/** One reporting currency per site. These supported currencies all use 100 minor units. */
export const REPORTING_CURRENCIES = ['USD', 'EUR', 'GBP', 'INR'] as const;

/** ISO 4217 currencies whose gateway amounts arrive in whole units (no cents). */
export const ZERO_DECIMAL_CURRENCIES = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);

/** Baseline units per 1 USD, used offline and overridden by live rates in `fx_rates`. */
export const DEFAULT_USD_RATES: Readonly<Record<string, number>> = {
	USD: 1,
	EUR: 0.92,
	GBP: 0.79,
	INR: 85.5,
	CAD: 1.38,
	AUD: 1.54,
	JPY: 154,
	SGD: 1.34,
	CHF: 0.88,
	SEK: 10.6,
	NOK: 10.9,
	DKK: 6.86,
	PLN: 4.02,
	BRL: 5.75,
	MXN: 19.8,
	NZD: 1.67,
	HKD: 7.78,
	KRW: 1390,
	AED: 3.6725,
	ZAR: 18.1,
	TRY: 35.2,
	IDR: 15900,
	MYR: 4.45,
	PHP: 58.2,
	THB: 34.4,
	TWD: 32.5,
	CZK: 23.2,
	HUF: 374,
	ILS: 3.65,
	SAR: 3.75,
};

export function reportingCurrency(value = 'USD'): string {
	const currency = value.toUpperCase();
	if (!REPORTING_CURRENCIES.some((code) => code === currency))
		throw new Error(`Unsupported reporting currency: ${currency}. Use USD, EUR, GBP or INR.`);
	return currency;
}

const minorScale = (currency: string) => (ZERO_DECIMAL_CURRENCIES.has(currency) ? 1 : 100);

/** Converts a major-unit amount ("12.34" USD or "1500" JPY) into gateway minor units. */
export function toMinor(major: unknown, currency: string): number {
	const n = Number(major);
	return Number.isFinite(n) ? Math.round(n * minorScale(currency.toUpperCase())) : 0;
}

/** Formats minor units as a plain decimal string for CSV exports ("12.34" USD, "1500" JPY). */
export function formatMinorDecimal(amount: number, currency: string): string {
	const scale = minorScale(currency.toUpperCase());
	return scale === 1 ? String(Math.round(amount)) : (amount / scale).toFixed(2);
}

export function mergedUsdRates(overrides?: Readonly<Record<string, number>>): Record<string, number> {
	const rates: Record<string, number> = { ...DEFAULT_USD_RATES };
	if (overrides) {
		for (const [code, rate] of Object.entries(overrides)) {
			const c = code.toUpperCase();
			if (/^[A-Z]{3}$/.test(c) && Number.isFinite(rate) && rate > 0) rates[c] = rate;
		}
	}
	rates.USD = 1;
	return rates;
}

export function isSupportedCurrency(currency: string, overrides?: Readonly<Record<string, number>>): boolean {
	const c = currency.toUpperCase();
	return Object.hasOwn(DEFAULT_USD_RATES, c) || !!(overrides && Number.isFinite(overrides[c]) && overrides[c]! > 0);
}

/** Multipliers converting each supported currency's minor units to `target` minor units. */
export function minorFxRates(target: string, overrides?: Readonly<Record<string, number>>): Record<string, number> {
	const to = reportingCurrency(target);
	const usd = mergedUsdRates(overrides);
	const toPerUsd = usd[to]!;
	const toScale = minorScale(to);
	const out: Record<string, number> = {};
	for (const [from, fromPerUsd] of Object.entries(usd)) {
		out[from] = from === to ? 1 : (toPerUsd / fromPerUsd) * (toScale / minorScale(from));
	}
	return out;
}

export function convertMinor(amount: number, from: string, target: string, overrides?: Readonly<Record<string, number>>): number {
	const src = from.toUpperCase();
	const to = target.toUpperCase();
	if (src === to) return amount;
	const usd = mergedUsdRates(overrides);
	const fromPerUsd = usd[src];
	const toPerUsd = usd[to];
	if (!fromPerUsd) throw new Error(`Unsupported payment currency: ${src}`);
	if (!toPerUsd) throw new Error(`Unsupported target currency: ${to}`);
	return Math.round(amount * (toPerUsd / fromPerUsd) * (minorScale(to) / minorScale(src)));
}

export const formatMoney = (amount: number, currency: string, digits = 0): string =>
	(amount / 100).toLocaleString('en-US', {
		style: 'currency',
		currency: reportingCurrency(currency),
		maximumFractionDigits: digits,
		minimumFractionDigits: digits,
	});

/** Formats any ISO currency's minor units (including zero-decimal currencies like JPY). */
export const formatNativeMoney = (amount: number, currency: string): string => {
	const code = currency.toUpperCase();
	const scale = minorScale(code);
	const digits = scale === 1 ? 0 : 2;
	return (amount / scale).toLocaleString('en-US', {
		style: 'currency',
		currency: code,
		maximumFractionDigits: digits,
		minimumFractionDigits: digits,
	});
};
