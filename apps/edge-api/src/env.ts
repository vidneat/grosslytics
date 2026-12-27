import type { EnrichedEvent } from '@grosslytics/shared/types';

export type RateLimiter = { limit(o: { key: string }): Promise<{ success: boolean }> };
export type IngestMessage = EnrichedEvent;

export interface Bindings {
	DB: D1Database;
	INGEST_QUEUE?: Queue<IngestMessage>;
	SITE_LIVE_HUB: DurableObjectNamespace;
	ENVIRONMENT?: string;
	TRACKER_ORIGIN?: string;
	STRIPE_WEBHOOK_SECRET?: string;
	RAZORPAY_WEBHOOK_SECRET?: string;
	POLAR_WEBHOOK_SECRET?: string;
	PADDLE_WEBHOOK_SECRET?: string;
	/** Bearer token for /api/stats and /api/mcp (`wrangler secret put API_TOKEN`) */
	API_TOKEN?: string;
	/** "1" on free self-hosted installs: a site's dashboard opens once its homepage links to grosslytics.com (footer.ts) */
	REQUIRE_FOOTER?: string;
	GROSSLYTICS_VERSION?: string;
	GROSSLYTICS_EDITION?: string;
	LOGIN_LIMITER?: RateLimiter;
	INGEST_SOURCE_LIMITER?: RateLimiter;
	INGEST_SITE_LIMITER?: RateLimiter;
	PAYPAL_LIMITER?: RateLimiter;
	/** Maximum 2,000-row retention batches per nightly database run. */
	RETENTION_PRUNE_ROUNDS?: string;
	SITE_SECRETS_KEY?: string;
	WEBHOOK_SITE_ID?: string;
	AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
	AI_PROVIDER?: 'openai' | 'anthropic' | 'gemini' | 'workers-ai';
	AI_API_KEY?: string;
	AI_MODEL?: string;
	AI_BASE_URL?: string;
	GOOGLE_OAUTH_CLIENT_ID?: string;
	GOOGLE_OAUTH_CLIENT_SECRET?: string;
	GOOGLE_ADS_DEVELOPER_TOKEN?: string;
	META_OAUTH_APP_ID?: string;
	META_OAUTH_APP_SECRET?: string;
}
