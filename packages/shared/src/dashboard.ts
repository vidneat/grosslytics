import { REPORTING_CURRENCIES } from './money.js';

/**
 * The dashboard contract: one response feeds every panel. Produced by the edge API
 * (`GET /api/stats/dashboard`) and by the marketing-site demo, consumed by the dashboard island.
 * Money is in cents; `revenue` is already in the requested mode (gross, net or profit).
 */

/** How long a site's raw events may be kept, in days. 0 keeps them forever. */
export const RETENTION_DAYS = [0, 730, 365, 180, 90] as const;

export const DASH_RANGES = ['24h', '7d', '30d', '90d', '12m', 'custom'] as const;
/** `12m` is 52 Monday-first weeks; `custom` needs a `DashCustomRange` */
export type DashRange = (typeof DASH_RANGES)[number];
/** Inclusive site-local dates, YYYY-MM-DD */
export interface DashCustomRange {
	from: string;
	to: string;
}
export type DashModel = 'first' | 'last' | 'linear' | 'last_non_direct' | 'time_decay';
export type DashMode = 'gross' | 'net' | 'profit';
export const DASH_DIMENSIONS = ['source', 'page', 'country', 'device', 'campaign', 'medium', 'category', 'browser', 'os', 'city', 'gateway', 'plan'] as const;
export type DashDimension = (typeof DASH_DIMENSIONS)[number];
export interface PublicRevenue {
	/** Last completed UTC calendar month (YYYY-MM). */
	month: string;
	currency: string;
	/** Rounded minor units. Null when the cohort is too small to publish. */
	netRevenue: number | null;
}

/** Treat older or unexpected upstream responses as unpublished. */
export function readPublicRevenue(data: unknown): PublicRevenue | null {
	if (!data || typeof data !== 'object') return null;
	const { month, currency, netRevenue } = data as Partial<PublicRevenue>;
	if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)
		|| typeof currency !== 'string' || !REPORTING_CURRENCIES.some((code) => code === currency)
		|| (netRevenue !== null && (typeof netRevenue !== 'number' || !Number.isSafeInteger(netRevenue)))) return null;
	return { month, currency, netRevenue };
}

export interface DashFilter {
	dim: DashDimension;
	value: string;
}

export interface DashRow {
	key: string;
	label: string;
	/** Domain for a favicon, an emoji flag, or '@desktop' style glyph keys */
	icon?: string;
	visitors: number;
	revenue: number;
	sales: number;
	note?: string;
}

export interface DashSource extends DashRow {
	cat: string;
	gross: number;
	fee: number;
	ad: number;
	aiCogs?: number;
}

export interface DashSale {
	currency?: string;
	originalCurrency?: string;
	originalGross?: number;
	id: string;
	email: string;
	plan: string;
	gross: number;
	fee: number;
	charged?: number;
	refund?: number;
	revenueAfterRefunds?: number;
	feeSource?: 'processor' | 'estimated' | 'unknown';
	attributionReason?: 'visitor_not_found' | 'buyer_not_matched' | 'no_visitor_id';
	gateway: string;
	country: string;
	city: string;
	/** Unix seconds */
	at: number;
	first: string;
	last: string;
	visitorId?: string;
	/** Hours from first visit to payment */
	hours: number;
	renewal: boolean;
	/** Fully refunded: listed in recent sales, excluded from revenue */
	refunded?: boolean;
}

export type FunnelStepKind = 'visit' | 'page' | 'goal' | 'scroll' | 'payment';
export interface FunnelStep {
	label: string;
	kind: FunnelStepKind;
	/** Path prefix for 'page' (e.g. '/pricing'), exact goal name for 'goal', or minimum scroll % ('50') for 'scroll'. */
	match?: string;
}
export interface NamedFunnel {
	id: string;
	name: string;
	isDefault: boolean;
	steps: FunnelStep[];
}
export const DEFAULT_FUNNEL_STEPS: readonly FunnelStep[] = [
	{ label: 'Visited', kind: 'visit' },
	{ label: 'Viewed /pricing', kind: 'page', match: '/pricing' },
	{ label: 'Reached a goal', kind: 'goal' },
	{ label: 'Paid', kind: 'payment' },
];
export const MAX_FUNNEL_STEPS = 8;

export interface DashboardData {
	live: boolean;
	feeCoverage?: { estimated: number; unknown: number };
	currency: string;
	/** IANA zone the buckets, heatmap and labels use */
	timezone: string;
	/** Historical payments retained in their original currency, excluded from reporting totals. */
	excludedCurrencies: string[];
	/** Spend is only attributable to a source, not a page/country/device cohort. */
	adSpendAvailable: boolean;
	/** `bounce`: share of visits (0-1) with a single page view and no goal. `sessionSec`: average active reading time per visit. */
	totals: { visitors: number; gross: number; fee: number; ad: number; aiCogs?: number; revenue: number; sales: number; bounce: number; sessionSec: number };
	prev: { visitors: number; revenue: number; sales: number; bounce: number; sessionSec: number };
	/** Buckets of `step` seconds starting at `start` (hours for 24h, days otherwise) */
	series: {
		n: number;
		start: number;
		step: number;
		visitors: number[];
		revenue: number[];
		sales: number[];
		prevVisitors: number[];
		prevRevenue: number[];
		prevSales: number[];
	};
	sources: DashSource[];
	groups: DashRow[];
	campaigns: DashRow[];
	pages: DashRow[];
	entry: DashRow[];
	exit: DashRow[];
	countries: DashRow[];
	cities: DashRow[];
	devices: DashRow[];
	browsers: DashRow[];
	oses: DashRow[];
	behaviour: Array<{ label: string; buyers: string; others: string }>;
	/** 7 x 24 sales counts, Monday first, site-local hours */
	heat: number[][];
	/** Same grid for refunds, at the hour the refund happened. */
	heatRefunds: number[][];
	funnel: Array<{ label: string; count: number; revenue?: number }>;
	/** Active funnel step definitions for this site (defaults to DEFAULT_FUNNEL_STEPS). */
	funnelSteps?: FunnelStep[];
	/** Active funnel ID when selected from saved named funnels. */
	activeFunnelId?: string;
	/** Saved named funnels for this site. */
	funnels?: NamedFunnel[];
	/** Named goals: people who reached each, how many times, and how many of those people paid in the period */
	goals: Array<{ key: string; visitors: number; completions: number; buyers: number }>;
	timeToConvert: Array<{ label: string; share: number }>;
	ltv: Array<{ key: string; icon: string; ltv: number; customers: number }>;
	direct: Array<{ key: string; icon: string; share: number }>;
	sales: DashSale[];
	/** `id` is set for real notes (the owner can delete them), not for demo data */
	annotations: Array<{ id?: number; at: number; label: string }>;
}

/** 'x.com (in-app)' -> 'x.com'; Direct and Unattributed have no favicon. */
export function sourceIcon(source: string): string {
	if (/^(direct|unattributed)/i.test(source)) return '';
	return source.replace(/\s*\(.*\)$/, '');
}

/** Readable duration: 252 -> '4m 12s' */
export function formatDuration(sec: number): string {
	const s = Math.round(sec);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
