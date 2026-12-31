import { PAYMENT_FIELDS } from './payment-events.js';

/**
 * Raw SQL migration for initial D1 schema setup.
 * Used by `wrangler d1 migrations apply` and the CLI provisioner.
 *
 * We keep a raw SQL version alongside Drizzle for:
 * 1. Wrangler D1 migration compatibility
 * 2. Direct PRAGMA control (WAL mode, synchronous)
 * 3. Explicit STRICT mode and WITHOUT ROWID tables
 */

export const MIGRATION_001_INIT = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

-- 1. SITES
CREATE TABLE IF NOT EXISTS sites (
    site_id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    name TEXT NOT NULL,
    timezone TEXT DEFAULT 'UTC',
    currency TEXT DEFAULT 'USD',
    public_share_enabled INTEGER DEFAULT 0,
    cname_proxy_domain TEXT,
    stripe_secret_encrypted TEXT,
    stripe_webhook_secret TEXT,
    razorpay_webhook_secret TEXT,
    polar_webhook_secret TEXT,
    paddle_webhook_secret TEXT,
    telegram_bot_token TEXT,
    telegram_chat_id TEXT,
    discord_webhook_url TEXT,
    created_at INTEGER DEFAULT (unixepoch())
) STRICT;

-- 2. VISITORS
CREATE TABLE IF NOT EXISTS visitors (
    site_id TEXT NOT NULL,
    visitor_id TEXT NOT NULL,
    customer_email_hash TEXT,
    first_seen_at INTEGER NOT NULL,
    first_source TEXT NOT NULL DEFAULT 'Direct (Typed/Bookmark)',
    first_category TEXT NOT NULL DEFAULT 'Direct',
    first_utm_source TEXT,
    first_utm_medium TEXT,
    first_utm_campaign TEXT,
    first_landing_page TEXT,
    last_seen_at INTEGER NOT NULL,
    last_source TEXT NOT NULL DEFAULT 'Direct (Typed/Bookmark)',
    last_category TEXT NOT NULL DEFAULT 'Direct',
    last_utm_source TEXT,
    last_utm_campaign TEXT,
    country TEXT DEFAULT 'XX',
    city TEXT,
    device_type TEXT DEFAULT 'desktop',
    os TEXT,
    browser TEXT,
    total_sessions INTEGER DEFAULT 1,
    total_active_read_sec INTEGER DEFAULT 0,
    max_scroll_pct INTEGER DEFAULT 0,
    PRIMARY KEY (site_id, visitor_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_visitors_email ON visitors(site_id, customer_email_hash) WHERE customer_email_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_visitors_first_seen ON visitors(site_id, first_seen_at, first_source);

-- 3. HOURLY_ROLLUPS
CREATE TABLE IF NOT EXISTS hourly_rollups (
    site_id TEXT NOT NULL,
    hour_bucket INTEGER NOT NULL,
    source TEXT NOT NULL,
    category TEXT NOT NULL,
    landing_page TEXT NOT NULL,
    country TEXT NOT NULL,
    visitors_count INTEGER DEFAULT 0,
    sessions_count INTEGER DEFAULT 0,
    pageviews_count INTEGER DEFAULT 0,
    active_read_sec_sum INTEGER DEFAULT 0,
    scroll_pct_sum INTEGER DEFAULT 0,
    PRIMARY KEY (site_id, hour_bucket, source, landing_page, country)
) STRICT, WITHOUT ROWID;

-- 4. EVENTS
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id TEXT NOT NULL,
    visitor_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    event_name TEXT NOT NULL,
    source TEXT NOT NULL,
    referrer TEXT,
    scroll_depth INTEGER DEFAULT 0,
    duration_sec INTEGER DEFAULT 0,
    meta_json TEXT,
    created_at INTEGER DEFAULT (unixepoch())
) STRICT;

CREATE INDEX IF NOT EXISTS idx_events_visitor_journey ON events(site_id, visitor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_site_time ON events(site_id, created_at);

-- 5. PAYMENTS
CREATE TABLE IF NOT EXISTS payments (
    payment_id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    gateway TEXT NOT NULL,
    visitor_id TEXT,
    customer_email_hash TEXT,
    customer_email_masked TEXT,
    plan_name TEXT,
    gross_amount_cents INTEGER NOT NULL,
    fee_amount_cents INTEGER NOT NULL DEFAULT 0,
    net_amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'usd',
    status TEXT NOT NULL,
    is_renewal INTEGER NOT NULL DEFAULT 0,
    first_touch_source TEXT NOT NULL DEFAULT 'Unattributed',
    last_touch_source TEXT NOT NULL DEFAULT 'Unattributed',
    country TEXT DEFAULT '🌍',
    city TEXT,
    time_to_convert_hours REAL DEFAULT 0.0,
    buyer_read_sec INTEGER DEFAULT 0,
    buyer_scroll_pct INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch())
) STRICT;

CREATE INDEX IF NOT EXISTS idx_payments_site_created ON payments(site_id, created_at, status);
CREATE INDEX IF NOT EXISTS idx_payments_ltv ON payments(site_id, first_touch_source, created_at);

-- 6. AD_SPEND
CREATE TABLE IF NOT EXISTS ad_spend (
    site_id TEXT NOT NULL,
    source TEXT NOT NULL,
    spend_date TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    PRIMARY KEY (site_id, source, spend_date)
) STRICT, WITHOUT ROWID;

-- 7. WEBHOOK_DEDUP_LOG
CREATE TABLE IF NOT EXISTS webhook_dedup_log (
    webhook_event_id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    processed_at INTEGER DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
`;


/** Chart annotations ("Launched on Product Hunt"), shown as markers on the main chart. */
export const MIGRATION_002_ANNOTATIONS = `
CREATE TABLE IF NOT EXISTS annotations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    label TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_annotations_site_at ON annotations(site_id, at);
`;

/** Interest in plans that aren't self-serve yet (Indie Cloud, Lifetime). One row per email and plan. */
export const MIGRATION_003_WAITLIST = `
CREATE TABLE IF NOT EXISTS waitlist (
    email TEXT NOT NULL,
    plan TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    PRIMARY KEY (email, plan)
) STRICT, WITHOUT ROWID;
`;

/** One row per fully refunded payment; the payment itself flips to status 'refunded'. */
export const MIGRATION_004_REFUNDS = `
CREATE TABLE IF NOT EXISTS refunds (
    payment_id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    refunded_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_refunds_site_at ON refunds(site_id, refunded_at);
`;

/** Durable receipts and provider references; all writes using a receipt commit in one D1 batch. */
export const MIGRATION_005_DELIVERY_RECEIPTS = `
CREATE TABLE IF NOT EXISTS processed_messages (
    message_id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL,
    processed_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS payment_references (
    site_id TEXT NOT NULL,
    gateway TEXT NOT NULL,
    reference_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    PRIMARY KEY (site_id, gateway, reference_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_payment_references_payment ON payment_references(site_id, payment_id);

CREATE TABLE IF NOT EXISTS refund_references (
    site_id TEXT NOT NULL,
    gateway TEXT NOT NULL,
    reference_id TEXT NOT NULL,
    refunded_at INTEGER NOT NULL,
    PRIMARY KEY (site_id, gateway, reference_id)
) STRICT, WITHOUT ROWID;
`;

/** Read-only API tokens, one site each. Only the SHA-256 of the secret is stored; the secret is shown once. */
export const MIGRATION_006_API_TOKENS = `
CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    suffix TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_used_at INTEGER
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_api_tokens_site ON api_tokens(site_id);
`;

/** Dashboard owner login: one password (PBKDF2), hashed session IDs, and a lockout after repeated failures. */
export const MIGRATION_007_OWNER_LOGIN = `
CREATE TABLE IF NOT EXISTS owner_auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    failed_count INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`;

/**
 * Hosted Cloud (CLOUD=1): customer accounts with email + password, sites owned by an account,
 * monthly event usage for the plan cap, and per-site payment webhook secrets set from the dashboard.
 * New tables instead of ALTERs, so the whole file stays safe to re-run.
 */
export const MIGRATION_008_CLOUD = `
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    failed_count INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'trial',
    trial_ends_at INTEGER NOT NULL,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    current_period_end INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_accounts_subscription ON accounts(stripe_subscription_id);

CREATE TABLE IF NOT EXISTS account_sessions (
    id_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS account_sites (
    site_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_account_sites_account ON account_sites(account_id);

CREATE TABLE IF NOT EXISTS account_usage (
    account_id TEXT NOT NULL,
    month TEXT NOT NULL,
    events INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, month)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS site_secrets (
    site_id TEXT NOT NULL,
    gateway TEXT NOT NULL,
    secret TEXT NOT NULL,
    PRIMARY KEY (site_id, gateway)
) STRICT, WITHOUT ROWID;
`;

/** Lifetime licenses sold through Stripe. The key is derived from the checkout session (HMAC), so only its hash is stored. */
export const MIGRATION_009_LICENSES = `
CREATE TABLE IF NOT EXISTS licenses (
    key_hash TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    email TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_download_at INTEGER
) STRICT, WITHOUT ROWID;
`;

/** AI crawler hits reported server-side (bots don't run g.js), counted per day, bot and path. */
export const MIGRATION_010_AI_CRAWLS = `
CREATE TABLE IF NOT EXISTS ai_crawls (
    site_id TEXT NOT NULL,
    day TEXT NOT NULL,
    bot TEXT NOT NULL,
    path TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (site_id, day, bot, path)
) STRICT, WITHOUT ROWID;
`;

/**
 * Webhook secrets move from the old per-gateway columns on `sites` into `site_secrets`, the one place the API reads.
 * The old columns are emptied so a later rerun can't bring back a secret the owner removed. They, and the never-used
 * telegram/discord/cname/stripe_secret_encrypted columns, stay in the table: dropping a column can't be rerun safely.
 */
export const MIGRATION_011_SECRETS = `
INSERT INTO site_secrets (site_id, gateway, secret) SELECT site_id, 'stripe', stripe_webhook_secret FROM sites WHERE stripe_webhook_secret != '' ON CONFLICT DO NOTHING;
INSERT INTO site_secrets (site_id, gateway, secret) SELECT site_id, 'razorpay', razorpay_webhook_secret FROM sites WHERE razorpay_webhook_secret != '' ON CONFLICT DO NOTHING;
INSERT INTO site_secrets (site_id, gateway, secret) SELECT site_id, 'polar', polar_webhook_secret FROM sites WHERE polar_webhook_secret != '' ON CONFLICT DO NOTHING;
INSERT INTO site_secrets (site_id, gateway, secret) SELECT site_id, 'paddle', paddle_webhook_secret FROM sites WHERE paddle_webhook_secret != '' ON CONFLICT DO NOTHING;
UPDATE sites SET stripe_webhook_secret = NULL, razorpay_webhook_secret = NULL, polar_webhook_secret = NULL, paddle_webhook_secret = NULL
 WHERE stripe_webhook_secret IS NOT NULL OR razorpay_webhook_secret IS NOT NULL OR polar_webhook_secret IS NOT NULL OR paddle_webhook_secret IS NOT NULL;
`;

/** Free self-hosted installs: a row means the site's "Powered by Grosslytics" footer link was found at `checked_at`. */
export const MIGRATION_012_FOOTER = `
CREATE TABLE IF NOT EXISTS site_footer (
  site_id TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL
);
`;

/** A row means this site's raw events are deleted after `days`; no row means they are kept forever. A table, because migrations rerun and ALTER TABLE can't. */
export const MIGRATION_013_RETENTION = `
CREATE TABLE IF NOT EXISTS site_retention (
  site_id TEXT PRIMARY KEY,
  days INTEGER NOT NULL
);
`;

const paymentColumns = Object.keys(PAYMENT_FIELDS);
const mirrorPayment = `INSERT INTO payment_records (${paymentColumns.join(', ')})
  VALUES (${paymentColumns.map((column) => `NEW.${column}`).join(', ')})
  ON CONFLICT (site_id, gateway, payment_id) DO UPDATE SET
  ${paymentColumns.filter((column) => !['site_id', 'gateway', 'payment_id'].includes(column)).map((column) =>
		column === 'status'
			? "status = CASE WHEN payment_records.status = 'refunded' THEN 'refunded' ELSE excluded.status END"
			: `${column} = excluded.${column}`).join(', ')};`;

export const MIGRATION_014_SECURITY = `
CREATE TABLE IF NOT EXISTS verified_domains (
  domain TEXT PRIMARY KEY,
  site_id TEXT NOT NULL UNIQUE
) STRICT;
CREATE TABLE IF NOT EXISTS site_crawl_keys (
  site_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS live_tickets (
  ticket_hash TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('master', 'pat', 'owner', 'account')),
  credential_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_live_ticket_expiry ON live_tickets(expires_at);

CREATE TABLE IF NOT EXISTS email_proofs (
  purpose TEXT NOT NULL,
  subject TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (purpose, subject)
) STRICT;
CREATE TABLE IF NOT EXISTS verified_accounts (
  account_id TEXT PRIMARY KEY
) STRICT;
CREATE TABLE IF NOT EXISTS license_payments (
  session_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  payment_ref TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_license_payment ON license_payments(provider, payment_ref);
CREATE TABLE IF NOT EXISTS license_refunds (
  provider TEXT NOT NULL,
  payment_ref TEXT NOT NULL,
  PRIMARY KEY (provider, payment_ref)
) STRICT;
CREATE TABLE IF NOT EXISTS billing_subscriptions (
  provider TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  status TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  period_end INTEGER,
  customer_id TEXT,
  account_id TEXT,
  linked_at INTEGER,
  PRIMARY KEY (provider, subscription_id)
) STRICT;
CREATE TABLE IF NOT EXISTS account_billing (
  account_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  linked_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_current_subscription ON account_billing(provider, subscription_id);

CREATE TABLE IF NOT EXISTS payment_records (
  payment_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  visitor_id TEXT,
  customer_email_hash TEXT,
  customer_email_masked TEXT,
  plan_name TEXT,
  gross_amount_cents INTEGER NOT NULL,
  fee_amount_cents INTEGER NOT NULL DEFAULT 0,
  net_amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  status TEXT NOT NULL,
  is_renewal INTEGER NOT NULL DEFAULT 0,
  first_touch_source TEXT NOT NULL DEFAULT 'Unattributed',
  last_touch_source TEXT NOT NULL DEFAULT 'Unattributed',
  country TEXT DEFAULT '🌍',
  city TEXT,
  time_to_convert_hours REAL DEFAULT 0.0,
  buyer_read_sec INTEGER DEFAULT 0,
  buyer_scroll_pct INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, gateway, payment_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_payment_records_site_created ON payment_records(site_id, created_at, status);
CREATE INDEX IF NOT EXISTS idx_payment_records_ltv ON payment_records(site_id, first_touch_source, created_at);

CREATE TABLE IF NOT EXISTS payment_refunds (
  payment_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  refunded_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, gateway, payment_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_payment_refunds_site_at ON payment_refunds(site_id, refunded_at);

-- Keep deliveries accepted by the previous Worker during rollout in the new ledger.
CREATE TRIGGER IF NOT EXISTS mirror_legacy_payment_insert AFTER INSERT ON payments BEGIN
  ${mirrorPayment}
END;
CREATE TRIGGER IF NOT EXISTS mirror_legacy_payment_update AFTER UPDATE ON payments BEGIN
  ${mirrorPayment}
END;
CREATE TRIGGER IF NOT EXISTS mirror_legacy_refund AFTER INSERT ON refunds BEGIN
  INSERT INTO payment_refunds (payment_id, site_id, gateway, refunded_at)
    SELECT NEW.payment_id, NEW.site_id, gateway, NEW.refunded_at FROM payments
    WHERE payment_id = NEW.payment_id AND site_id = NEW.site_id ON CONFLICT DO NOTHING;
END;

CREATE TABLE IF NOT EXISTS security_migrations (
  id TEXT PRIMARY KEY
) STRICT;
INSERT INTO payment_records SELECT * FROM payments WHERE NOT EXISTS (SELECT 1 FROM security_migrations WHERE id = 'payments-scoped-v1') ON CONFLICT DO NOTHING;
INSERT INTO payment_refunds (payment_id, site_id, gateway, refunded_at)
  SELECT r.payment_id, r.site_id, p.gateway, r.refunded_at FROM refunds r JOIN payments p
  ON p.payment_id = r.payment_id AND p.site_id = r.site_id WHERE NOT EXISTS (SELECT 1 FROM security_migrations WHERE id = 'payments-scoped-v1') ON CONFLICT DO NOTHING;
INSERT INTO security_migrations VALUES ('payments-scoped-v1') ON CONFLICT DO NOTHING;
`;

export const MIGRATION_015_FOOTER_OUTAGES = `
CREATE TABLE IF NOT EXISTS site_footer_outages (
  site_id TEXT PRIMARY KEY,
  attempted_at INTEGER NOT NULL
);
`;

export const MIGRATION_016_REVENUE_AUDIT = `
CREATE TABLE IF NOT EXISTS payment_audit (
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  charged_cents INTEGER NOT NULL,
  fee_reported INTEGER NOT NULL,
  PRIMARY KEY (site_id, gateway, payment_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS stripe_activity (
  site_id TEXT NOT NULL,
  stripe_id TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  charge_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  fee_cents INTEGER,
  created_at INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, stripe_id, kind)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_stripe_activity_reference ON stripe_activity(site_id, reference_id, currency);
CREATE INDEX IF NOT EXISTS idx_stripe_activity_charge ON stripe_activity(site_id, charge_id, currency);

CREATE VIEW IF NOT EXISTS reported_payments AS
WITH activity AS (
  SELECT p.*, a.fee_reported, COALESCE(a.charged_cents, p.gross_amount_cents) AS charged_cents,
    CASE WHEN p.gateway = 'stripe' THEN (
      WITH refs AS (
        SELECT p.payment_id AS id UNION SELECT reference_id FROM payment_references
        WHERE site_id = p.site_id AND gateway = p.gateway AND payment_id = p.payment_id
      ), matched AS (
        SELECT x.stripe_id, x.charge_id, x.kind, x.amount_cents, x.fee_cents
        FROM refs CROSS JOIN stripe_activity x INDEXED BY idx_stripe_activity_reference
        WHERE x.site_id = p.site_id AND x.reference_id = refs.id AND x.currency = lower(p.currency)
        UNION
        SELECT x.stripe_id, x.charge_id, x.kind, x.amount_cents, x.fee_cents
        FROM refs CROSS JOIN stripe_activity x INDEXED BY idx_stripe_activity_charge
        WHERE x.site_id = p.site_id AND x.charge_id = refs.id AND x.currency = lower(p.currency)
      )
      SELECT json_object(
        'charge_ids', group_concat(CASE WHEN x.kind = 'charge' THEN x.stripe_id END),
        'refund_ids', group_concat(CASE WHEN x.kind = 'refund' AND x.amount_cents > 0 THEN x.stripe_id END),
        'refunds', SUM(CASE WHEN x.kind = 'refund' OR (x.kind = 'snapshot' AND NOT EXISTS (
          SELECT 1 FROM matched y WHERE y.kind = 'refund' AND y.charge_id = x.charge_id
        )) THEN x.amount_cents END),
        'captured', SUM(CASE WHEN x.kind = 'charge' THEN x.amount_cents END),
        'charge_fees', CASE WHEN COUNT(CASE WHEN x.kind = 'charge' AND x.fee_cents IS NULL THEN 1 END) = 0 THEN SUM(CASE WHEN x.kind = 'charge' THEN x.fee_cents END) END,
        'refund_fees', SUM(CASE WHEN x.kind = 'refund' AND x.amount_cents > 0 THEN x.fee_cents END),
        'refund_fees_verified', SUM(CASE WHEN x.kind = 'refund' AND x.fee_cents IS NOT NULL THEN x.amount_cents ELSE 0 END)
      ) FROM matched x
    ) END AS details
  FROM payment_records p LEFT JOIN payment_audit a USING (site_id, gateway, payment_id)
), amounts AS (
  SELECT *,
    CASE WHEN gateway = 'stripe' AND json_extract(details, '$.refunds') IS NOT NULL
      THEN MIN(charged_cents, json_extract(details, '$.refunds'))
      WHEN status = 'refunded' THEN charged_cents ELSE 0 END AS refunded_cents,
    CASE WHEN charged_cents = json_extract(details, '$.captured') THEN json_extract(details, '$.charge_fees') END AS stripe_fee
  FROM activity
), adjusted AS (
  SELECT *,
    CASE WHEN refunded_cents > 0 THEN gross_amount_cents - CAST(ROUND(gross_amount_cents * 1.0 * refunded_cents / charged_cents) AS INTEGER)
      WHEN status = 'refunded' AND json_extract(details, '$.refunds') IS NULL THEN 0 ELSE gross_amount_cents END AS reported_gross,
    CASE WHEN status = 'refunded' AND (gateway != 'stripe' OR (json_extract(details, '$.refunds') IS NULL AND stripe_fee IS NULL)) THEN 0 ELSE
      COALESCE(stripe_fee, fee_amount_cents) + COALESCE(json_extract(details, '$.refund_fees'), 0) END AS reported_fee,
    CASE WHEN (refunded_cents > 0 AND refunded_cents = charged_cents)
      OR (status = 'refunded' AND json_extract(details, '$.refunds') IS NULL)
      THEN 'refunded' WHEN status = 'refunded' THEN 'succeeded' ELSE status END AS reported_status
  FROM amounts
)
SELECT *, reported_gross - reported_fee AS reported_net,
  CASE WHEN stripe_fee IS NOT NULL AND refunded_cents = COALESCE(json_extract(details, '$.refund_fees_verified'), 0) THEN 'processor'
    WHEN gateway != 'stripe' AND fee_reported = 1 THEN 'processor'
    WHEN fee_reported = 0 OR gateway = 'stripe' THEN 'estimated' ELSE 'unknown' END AS fee_source,
  CASE WHEN first_touch_source = 'Unattributed' THEN
    CASE WHEN visitor_id IS NOT NULL THEN 'visitor_not_found'
      WHEN customer_email_hash IS NOT NULL THEN 'buyer_not_matched' ELSE 'no_visitor_id' END END AS attribution_reason
FROM adjusted;
`;

export const MIGRATION_017_RETENTION_CURSOR = `
CREATE TABLE IF NOT EXISTS retention_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  site_id TEXT NOT NULL
);
`;

export const MIGRATION_018_FX_FUNNELS = `
CREATE TABLE IF NOT EXISTS fx_rates (
  currency TEXT PRIMARY KEY,
  usd_rate REAL NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS site_funnels (
  site_id TEXT PRIMARY KEY,
  steps_json TEXT NOT NULL
) STRICT, WITHOUT ROWID;
`;

export const MIGRATION_019_RECEIPTS_INDEX = `
CREATE INDEX IF NOT EXISTS idx_processed_messages_at ON processed_messages(processed_at);
`;

/** Sprint 1: subscription renewal tracking, Payments REST API write keys, and real-time/digest alerts. */
export const MIGRATION_020_SPRINT1_CORE = `
CREATE TABLE IF NOT EXISTS gateway_subscriptions (
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  first_payment_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, gateway, subscription_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS site_write_keys (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  suffix TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'payments,ai_cost',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_used_at INTEGER
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_site_write_keys_site ON site_write_keys(site_id);

CREATE TABLE IF NOT EXISTS site_alerts (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('slack', 'telegram', 'discord', 'email', 'webhook')),
  name TEXT NOT NULL,
  target_masked TEXT NOT NULL,
  events_csv TEXT NOT NULL DEFAULT 'sale,refund,digest',
  min_amount_cents INTEGER NOT NULL DEFAULT 0,
  digest_weekday INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_site_alerts_site ON site_alerts(site_id);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  dedup_key TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  alert_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  http_status INTEGER,
  sent_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_sent ON alert_deliveries(sent_at);
`;

/** Sprint 1.4: ad click IDs, hashed cross-device visitor identities, and multiple named funnels per site. */
export const MIGRATION_021_ATTRIBUTION_AND_FUNNELS = `
CREATE TABLE IF NOT EXISTS visitor_click_ids (
  site_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  network TEXT NOT NULL,
  click_id TEXT NOT NULL,
  utm_content TEXT,
  utm_term TEXT,
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, visitor_id, network)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_visitor_click_ids_vid ON visitor_click_ids(site_id, visitor_id);

CREATE TABLE IF NOT EXISTS visitor_identities (
  site_id TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  linked_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, identity_hash, visitor_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_visitor_identities_vid ON visitor_identities(site_id, visitor_id);

CREATE TABLE IF NOT EXISTS site_funnels_v2 (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_site_funnels_v2_site ON site_funnels_v2(site_id);
`;

/** Sprint 3: autonomous anomaly incidents, LLM token COGS ledger, and Google Search Console keyword metrics. */
export const MIGRATION_022_SPRINT3 = `
CREATE TABLE IF NOT EXISTS anomaly_incidents (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('net_revenue', 'conversion_rate', 'visitors', 'rage_clicks', 'ai_cogs')),
  direction TEXT NOT NULL CHECK (direction IN ('drop', 'spike')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'critical')),
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  baseline_value REAL NOT NULL,
  observed_value REAL NOT NULL,
  z_score REAL NOT NULL,
  est_impact_cents INTEGER NOT NULL DEFAULT 0,
  diagnosis TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_anomaly_site_created ON anomaly_incidents(site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_costs (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  visitor_id TEXT,
  customer_email_hash TEXT,
  feature TEXT NOT NULL DEFAULT 'default',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd INTEGER NOT NULL,
  latency_ms INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ai_costs_site_time ON ai_costs(site_id, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_costs_visitor ON ai_costs(site_id, visitor_id) WHERE visitor_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS gsc_daily_queries (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  query TEXT NOT NULL,
  page TEXT NOT NULL,
  clicks INTEGER NOT NULL,
  impressions INTEGER NOT NULL,
  position_sum REAL NOT NULL,
  PRIMARY KEY (site_id, day, query, page)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_gsc_site_day ON gsc_daily_queries(site_id, day);
`;

/** Sprint 4: daily rollups, purchase-date FX locks, multi-gateway partial refunds, and external integrations. */
export const MIGRATION_023_SPRINT4_ROLLUPS_FX = `
CREATE TABLE IF NOT EXISTS daily_site_rollups (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  visitors_count INTEGER NOT NULL DEFAULT 0,
  sessions_count INTEGER NOT NULL DEFAULT 0,
  bounces_count INTEGER NOT NULL DEFAULT 0,
  pageviews_count INTEGER NOT NULL DEFAULT 0,
  goals_count INTEGER NOT NULL DEFAULT 0,
  rage_clicks_count INTEGER NOT NULL DEFAULT 0,
  read_sec_sum INTEGER NOT NULL DEFAULT 0,
  sales_count INTEGER NOT NULL DEFAULT 0,
  gross_cents INTEGER NOT NULL DEFAULT 0,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  net_cents INTEGER NOT NULL DEFAULT 0,
  ai_cogs_micro_usd INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, day)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_source_rollups (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  category TEXT NOT NULL,
  visitors_count INTEGER NOT NULL DEFAULT 0,
  sessions_count INTEGER NOT NULL DEFAULT 0,
  pageviews_count INTEGER NOT NULL DEFAULT 0,
  read_sec_sum INTEGER NOT NULL DEFAULT 0,
  scroll_pct_sum INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, day, source)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS payment_fx_rates (
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  reporting_currency TEXT NOT NULL,
  minor_fx_rate REAL NOT NULL,
  captured_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, gateway, payment_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS payment_partial_refunds (
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  refund_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  refunded_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, gateway, refund_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_payment_partial_refunds_pay ON payment_partial_refunds(site_id, gateway, payment_id);
CREATE INDEX IF NOT EXISTS idx_payment_partial_refunds_site_at ON payment_partial_refunds(site_id, refunded_at);

CREATE TABLE IF NOT EXISTS site_integrations (
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('gsc', 'google_ads', 'meta_ads', 'meta_capi', 'google_capi')),
  account_label TEXT,
  config_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at INTEGER,
  last_status TEXT,
  last_error TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_id, provider)
) STRICT, WITHOUT ROWID;

DROP VIEW IF EXISTS reported_payments;
CREATE VIEW reported_payments AS
WITH activity AS (
  SELECT p.*, a.fee_reported, COALESCE(a.charged_cents, p.gross_amount_cents) AS charged_cents,
    CASE WHEN p.gateway = 'stripe' THEN (
      WITH refs AS (
        SELECT p.payment_id AS id UNION SELECT reference_id FROM payment_references
        WHERE site_id = p.site_id AND gateway = p.gateway AND payment_id = p.payment_id
      ), matched AS (
        SELECT x.stripe_id, x.charge_id, x.kind, x.amount_cents, x.fee_cents
        FROM refs CROSS JOIN stripe_activity x INDEXED BY idx_stripe_activity_reference
        WHERE x.site_id = p.site_id AND x.reference_id = refs.id AND x.currency = lower(p.currency)
        UNION
        SELECT x.stripe_id, x.charge_id, x.kind, x.amount_cents, x.fee_cents
        FROM refs CROSS JOIN stripe_activity x INDEXED BY idx_stripe_activity_charge
        WHERE x.site_id = p.site_id AND x.charge_id = refs.id AND x.currency = lower(p.currency)
      )
      SELECT json_object(
        'charge_ids', group_concat(CASE WHEN x.kind = 'charge' THEN x.stripe_id END),
        'refund_ids', group_concat(CASE WHEN x.kind = 'refund' AND x.amount_cents > 0 THEN x.stripe_id END),
        'refunds', SUM(CASE WHEN x.kind = 'refund' OR (x.kind = 'snapshot' AND NOT EXISTS (
          SELECT 1 FROM matched y WHERE y.kind = 'refund' AND y.charge_id = x.charge_id
        )) THEN x.amount_cents END),
        'captured', SUM(CASE WHEN x.kind = 'charge' THEN x.amount_cents END),
        'charge_fees', CASE WHEN COUNT(CASE WHEN x.kind = 'charge' AND x.fee_cents IS NULL THEN 1 END) = 0 THEN SUM(CASE WHEN x.kind = 'charge' THEN x.fee_cents END) END,
        'refund_fees', SUM(CASE WHEN x.kind = 'refund' AND x.amount_cents > 0 THEN x.fee_cents END),
        'refund_fees_verified', SUM(CASE WHEN x.kind = 'refund' AND x.fee_cents IS NOT NULL THEN x.amount_cents ELSE 0 END)
      ) FROM matched x
    ) END AS details,
    CASE WHEN p.gateway != 'stripe' THEN (
      SELECT SUM(pr.amount_cents) FROM payment_partial_refunds pr
      WHERE pr.site_id = p.site_id AND pr.gateway = p.gateway AND pr.payment_id = p.payment_id
    ) END AS partial_refunds
  FROM payment_records p LEFT JOIN payment_audit a USING (site_id, gateway, payment_id)
), amounts AS (
  SELECT *,
    CASE WHEN gateway = 'stripe' AND json_extract(details, '$.refunds') IS NOT NULL
      THEN MIN(charged_cents, json_extract(details, '$.refunds'))
      -- 'refunded' means the whole payment: the provider said so, or the partial refunds add up to it.
      WHEN gateway != 'stripe' AND partial_refunds IS NOT NULL AND status != 'refunded'
      THEN MIN(charged_cents, partial_refunds)
      WHEN status = 'refunded' THEN charged_cents ELSE 0 END AS refunded_cents,
    CASE WHEN charged_cents = json_extract(details, '$.captured') THEN json_extract(details, '$.charge_fees') END AS stripe_fee
  FROM activity
), adjusted AS (
  SELECT *,
    CASE WHEN refunded_cents > 0 THEN gross_amount_cents - CAST(ROUND(gross_amount_cents * 1.0 * refunded_cents / charged_cents) AS INTEGER)
      WHEN status = 'refunded' AND json_extract(details, '$.refunds') IS NULL AND partial_refunds IS NULL THEN 0 ELSE gross_amount_cents END AS reported_gross,
    CASE WHEN status = 'refunded' AND (gateway != 'stripe' OR (json_extract(details, '$.refunds') IS NULL AND stripe_fee IS NULL)) THEN 0 ELSE
      COALESCE(stripe_fee, fee_amount_cents) + COALESCE(json_extract(details, '$.refund_fees'), 0) END AS reported_fee,
    CASE WHEN (refunded_cents > 0 AND refunded_cents >= charged_cents)
      OR (status = 'refunded' AND json_extract(details, '$.refunds') IS NULL AND partial_refunds IS NULL)
      THEN 'refunded' WHEN status = 'refunded' THEN 'succeeded' ELSE status END AS reported_status
  FROM amounts
)
SELECT *, reported_gross - reported_fee AS reported_net,
  CASE WHEN stripe_fee IS NOT NULL AND refunded_cents = COALESCE(json_extract(details, '$.refund_fees_verified'), 0) THEN 'processor'
    WHEN gateway != 'stripe' AND fee_reported = 1 THEN 'processor'
    WHEN fee_reported = 0 OR gateway = 'stripe' THEN 'estimated' ELSE 'unknown' END AS fee_source,
  CASE WHEN first_touch_source = 'Unattributed' THEN
    CASE WHEN visitor_id IS NOT NULL THEN 'visitor_not_found'
      WHEN customer_email_hash IS NOT NULL THEN 'buyer_not_matched' ELSE 'no_visitor_id' END END AS attribution_reason
FROM adjusted;
`;

/** Last verified webhook and last failure per payment provider, shown in Settings → Payments. */
export const MIGRATION_024_WEBHOOK_HEALTH = `
CREATE TABLE IF NOT EXISTS webhook_health (
  site_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  last_event_at INTEGER,
  last_event TEXT,
  last_error_at INTEGER,
  last_error TEXT,
  PRIMARY KEY (site_id, gateway)
) STRICT, WITHOUT ROWID;
`;

export const ALL_MIGRATIONS = MIGRATION_001_INIT + MIGRATION_002_ANNOTATIONS + MIGRATION_003_WAITLIST + MIGRATION_004_REFUNDS + MIGRATION_005_DELIVERY_RECEIPTS + MIGRATION_006_API_TOKENS + MIGRATION_007_OWNER_LOGIN + MIGRATION_008_CLOUD + MIGRATION_009_LICENSES + MIGRATION_010_AI_CRAWLS + MIGRATION_011_SECRETS + MIGRATION_012_FOOTER + MIGRATION_013_RETENTION + MIGRATION_014_SECURITY + MIGRATION_015_FOOTER_OUTAGES + MIGRATION_016_REVENUE_AUDIT + MIGRATION_017_RETENTION_CURSOR + MIGRATION_018_FX_FUNNELS + MIGRATION_019_RECEIPTS_INDEX + MIGRATION_020_SPRINT1_CORE + MIGRATION_021_ATTRIBUTION_AND_FUNNELS + MIGRATION_022_SPRINT3 + MIGRATION_023_SPRINT4_ROLLUPS_FX + MIGRATION_024_WEBHOOK_HEALTH;
