/** AI Crawler User-Agent identifiers */
export const AI_CRAWLER_AGENTS = [
	'GPTBot',
	'OAI-SearchBot',
	'ChatGPT-User',
	'ClaudeBot',
	'Claude-SearchBot',
	'Claude-User',
	'PerplexityBot',
	'Perplexity-User',
	'anthropic-ai',
	'Google-Extended',
	'Bytespider',
	'Applebot-Extended',
	'meta-externalagent',
	'CCBot',
	'GrokBot',
	'DeepSeekBot',
	'MistralAI-User',
	'DuckAssistBot',
	'Amazonbot',
	'YouBot',
	'Diffbot',
] as const;

/** Source categories for analytics grouping */
export const SOURCE_CATEGORIES = {
	DIRECT: 'Direct',
	ORGANIC_SEARCH: 'Organic Search',
	PAID_SEARCH: 'Paid Search',
	SOCIAL_ORGANIC: 'Social (Organic)',
	SOCIAL_PAID: 'Social (Paid)',
	REFERRAL: 'Referral',
	EMAIL: 'Email',
	AI_SEARCH: 'AI Search',
	AI_CRAWLER: 'AI Crawler',
	MIXED: 'Mixed',
} as const;

/** Signed webhook payment gateway identifiers */
export const WEBHOOK_GATEWAYS = [
	'stripe',
	'razorpay',
	'polar',
	'paddle',
	'gumroad',
	'paypal',
	'cashfree',
	'revenuecat',
	'dodo',
	'kelviq',
	'lemonsqueezy',
	'creem',
] as const;

/** All payment gateway identifiers (including generic Payments REST API) */
export const PAYMENT_GATEWAYS = [...WEBHOOK_GATEWAYS, 'custom'] as const;

/** Visitor presence TTL (milliseconds) */
export const PRESENCE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/** Attribution link shown during free self-hosted setup. */
export const FOOTER_SNIPPET =
	'<a href="https://grosslytics.com" rel="sponsored">Powered by Grosslytics</a>';

/** Published Cloud plan terms, checked against the control database's checkout catalog. */
export const CLOUD_PLANS = {
	starter: { name: 'Starter', events: 50_000, sites: 1, usdMonthly: 9, usdAnnual: 90, inrMonthly: 799 },
	growth: { name: 'Growth', events: 500_000, sites: 10, usdMonthly: 29, usdAnnual: 290, inrMonthly: 2499 },
	agency: { name: 'Agency', events: 2_000_000, sites: null, usdMonthly: 79, usdAnnual: 790, inrMonthly: 5999 },
} as const;
export type CloudPlanTier = keyof typeof CLOUD_PLANS;
