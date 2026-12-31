import { convertMinor, formatMinorDecimal, reportingCurrency } from '@grosslytics/shared/money';
import { analyticsPath } from '@grosslytics/shared/privacy';
import { loadUsdRates } from '@grosslytics/db-d1';
import type { Bindings } from './env.js';
import { decryptSiteSecret, encryptSiteSecret, hasSiteSecretsKey, type SiteSecretScope } from './site-secrets.js';

export const INTEGRATION_PROVIDERS = ['gsc', 'google_ads', 'meta_ads', 'meta_capi', 'google_capi'] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];
export const OAUTH_NONCE_COOKIE = 'gl_oauth_nonce';

const SECRET_SCOPE: Record<IntegrationProvider, SiteSecretScope> = {
	gsc: 'gsc:token',
	google_ads: 'ads:google',
	meta_ads: 'ads:meta',
	meta_capi: 'capi:meta',
	google_capi: 'capi:google',
};

const OAUTH_SCOPES: Partial<Record<IntegrationProvider, string>> = {
	gsc: 'https://www.googleapis.com/auth/webmasters.readonly',
	google_ads: 'https://www.googleapis.com/auth/adwords',
	google_capi: 'https://www.googleapis.com/auth/adwords',
	meta_ads: 'ads_read',
};

export interface IntegrationConfig {
	propertyUrl?: string;
	customerId?: string;
	adAccountId?: string;
	pixelId?: string;
	conversionAction?: string;
	sourceLabel?: string;
	accountCurrency?: string;
}

export interface IntegrationSecrets {
	clientId?: string;
	clientSecret?: string;
	refreshToken?: string;
	accessToken?: string;
	developerToken?: string;
}

export interface IntegrationRow {
	provider: IntegrationProvider;
	accountLabel: string | null;
	config: IntegrationConfig;
	enabled: boolean;
	lastSyncedAt: number | null;
	lastStatus: string | null;
	lastError: string | null;
	updatedAt: number;
	oauthReady: boolean;
	hasSecret: boolean;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array {
	const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function safeHexEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export const safeNonceEqual = safeHexEqual;

async function stateHmac(secretKey: string, payloadB64: string): Promise<string> {
	const root = Uint8Array.from(secretKey.match(/../g)!, (b) => Number.parseInt(b, 16));
	const key = await crypto.subtle.importKey('raw', root, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`grosslytics:oauth-state:v1:${payloadB64}`)));
	return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function signOAuthState(
	env: Bindings,
	data: { siteId: string; provider: IntegrationProvider; exp?: number; nonce?: string },
): Promise<{ state: string; nonce: string }> {
	if (!hasSiteSecretsKey(env.SITE_SECRETS_KEY)) throw new Error('SITE_SECRETS_KEY is required to sign OAuth state.');
	const nonce = data.nonce || toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
	const payload = {
		siteId: data.siteId,
		provider: data.provider,
		exp: data.exp ?? Math.floor(Date.now() / 1000) + 600,
		nonce,
	};
	const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payload)));
	const sig = await stateHmac(env.SITE_SECRETS_KEY!, payloadB64);
	return { state: `${payloadB64}.${sig}`, nonce };
}

export async function verifyOAuthState(
	env: Bindings,
	token: string,
	now = Math.floor(Date.now() / 1000),
): Promise<{ siteId: string; provider: IntegrationProvider; nonce: string } | null> {
	if (!hasSiteSecretsKey(env.SITE_SECRETS_KEY)) return null;
	const dot = token.indexOf('.');
	if (dot <= 0) return null;
	const payloadB64 = token.slice(0, dot);
	const sig = token.slice(dot + 1);
	if (!/^[a-f0-9]{64}$/.test(sig)) return null;
	const expected = await stateHmac(env.SITE_SECRETS_KEY!, payloadB64);
	if (!safeHexEqual(sig, expected)) return null;
	try {
		const parsed = JSON.parse(dec.decode(fromBase64Url(payloadB64))) as {
			siteId?: unknown;
			provider?: unknown;
			exp?: unknown;
			nonce?: unknown;
		};
		if (
			typeof parsed.siteId !== 'string' || !parsed.siteId
			|| typeof parsed.provider !== 'string' || !(INTEGRATION_PROVIDERS as readonly string[]).includes(parsed.provider)
			|| typeof parsed.exp !== 'number' || parsed.exp < now
			|| typeof parsed.nonce !== 'string' || parsed.nonce.length < 16
		) return null;
		return { siteId: parsed.siteId, provider: parsed.provider as IntegrationProvider, nonce: parsed.nonce };
	} catch {
		return null;
	}
}

export async function readIntegrationSecret(
	env: Bindings,
	db: D1Database,
	siteId: string,
	provider: IntegrationProvider,
): Promise<IntegrationSecrets> {
	const row = await db.prepare('SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = ?')
		.bind(siteId, SECRET_SCOPE[provider])
		.first<{ secret: string }>();
	if (!row) return {};
	try {
		return JSON.parse(await decryptSiteSecret(env, siteId, SECRET_SCOPE[provider], row.secret)) as IntegrationSecrets;
	} catch {
		return {};
	}
}

export async function saveIntegrationSecret(
	env: Bindings,
	db: D1Database,
	siteId: string,
	provider: IntegrationProvider,
	secrets: IntegrationSecrets,
): Promise<void> {
	if (!hasSiteSecretsKey(env.SITE_SECRETS_KEY)) throw new Error('SITE_SECRETS_KEY is required to encrypt integration credentials.');
	const encrypted = await encryptSiteSecret(env, siteId, SECRET_SCOPE[provider], JSON.stringify(secrets));
	await db.prepare(
		'INSERT INTO site_secrets (site_id, gateway, secret) VALUES (?, ?, ?) ON CONFLICT (site_id, gateway) DO UPDATE SET secret = excluded.secret',
	).bind(siteId, SECRET_SCOPE[provider], encrypted).run();
}

function parseConfig(raw: string | null | undefined): IntegrationConfig {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as IntegrationConfig : {};
	} catch {
		return {};
	}
}

function resolveOAuthApp(env: Bindings, provider: IntegrationProvider, secrets: IntegrationSecrets): { clientId: string; clientSecret: string } | null {
	// Resolve tenant vs. operator OAuth app credentials as atomic pairs so one side cannot borrow the other's secret.
	if (secrets.clientId || secrets.clientSecret) {
		return secrets.clientId && secrets.clientSecret ? { clientId: secrets.clientId, clientSecret: secrets.clientSecret } : null;
	}
	if (provider === 'meta_ads') {
		return env.META_OAUTH_APP_ID && env.META_OAUTH_APP_SECRET ? { clientId: env.META_OAUTH_APP_ID, clientSecret: env.META_OAUTH_APP_SECRET } : null;
	}
	if (provider === 'gsc' || provider === 'google_ads' || provider === 'google_capi') {
		return env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET ? { clientId: env.GOOGLE_OAUTH_CLIENT_ID, clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET } : null;
	}
	return null;
}

export async function listSiteIntegrations(env: Bindings, db: D1Database, siteId: string): Promise<IntegrationRow[]> {
	const [intRes, secRes] = await db.batch([
		db.prepare(
			'SELECT provider, account_label, config_json, enabled, last_synced_at, last_status, last_error, updated_at FROM site_integrations WHERE site_id = ?',
		).bind(siteId),
		db.prepare("SELECT gateway FROM site_secrets WHERE site_id = ? AND gateway IN ('gsc:token', 'ads:google', 'ads:meta', 'capi:meta', 'capi:google')").bind(siteId),
	]);
	const byProvider = new Map(
		((intRes?.results ?? []) as Array<{
			provider: IntegrationProvider;
			account_label: string | null;
			config_json: string | null;
			enabled: number;
			last_synced_at: number | null;
			last_status: string | null;
			last_error: string | null;
			updated_at: number;
		}>).map((r) => [r.provider, r]),
	);
	const scopes = new Set(((secRes?.results ?? []) as Array<{ gateway: string }>).map((r) => r.gateway));

	return Promise.all(
		INTEGRATION_PROVIDERS.map(async (provider): Promise<IntegrationRow> => {
			const row = byProvider.get(provider);
			const hasSecret = scopes.has(SECRET_SCOPE[provider]);
			const secrets = hasSecret ? await readIntegrationSecret(env, db, siteId, provider) : {};
			return {
				provider,
				accountLabel: row?.account_label ?? null,
				config: parseConfig(row?.config_json),
				enabled: row ? Boolean(row.enabled) : false,
				lastSyncedAt: row?.last_synced_at ?? null,
				lastStatus: row?.last_status ?? null,
				lastError: row?.last_error ?? null,
				updatedAt: row?.updated_at ?? 0,
				oauthReady: Boolean(resolveOAuthApp(env, provider, secrets)),
				hasSecret,
			};
		}),
	);
}

export async function upsertIntegrationConfig(
	env: Bindings,
	db: D1Database,
	siteId: string,
	provider: IntegrationProvider,
	input: {
		accountLabel?: string;
		config?: IntegrationConfig;
		enabled?: boolean;
		secrets?: IntegrationSecrets;
		disconnect?: boolean;
	},
): Promise<{ ok: true }> {
	if (input.disconnect) {
		await db.batch([
			db.prepare('DELETE FROM site_integrations WHERE site_id = ? AND provider = ?').bind(siteId, provider),
			db.prepare('DELETE FROM site_secrets WHERE site_id = ? AND gateway = ?').bind(siteId, SECRET_SCOPE[provider]),
		]);
		return { ok: true };
	}

	const existing = await db.prepare('SELECT account_label, config_json, enabled FROM site_integrations WHERE site_id = ? AND provider = ?')
		.bind(siteId, provider)
		.first<{ account_label: string | null; config_json: string | null; enabled: number }>();
	const mergedConfig: IntegrationConfig = { ...parseConfig(existing?.config_json), ...(input.config ?? {}) };
	const label = input.accountLabel !== undefined ? input.accountLabel.trim().slice(0, 120) : (existing?.account_label ?? null);
	const enabled = input.enabled !== undefined ? Number(input.enabled) : (existing ? existing.enabled : 1);

	let hasNewSecret = false;
	if (input.secrets && Object.values(input.secrets).some((v) => typeof v === 'string' && v.trim().length > 0)) {
		const prev = await readIntegrationSecret(env, db, siteId, provider);
		const next: IntegrationSecrets = { ...prev };
		for (const k of ['clientId', 'clientSecret', 'refreshToken', 'accessToken', 'developerToken'] as const) {
			const val = input.secrets[k];
			if (typeof val === 'string' && val.trim()) next[k] = val.trim();
		}
		await saveIntegrationSecret(env, db, siteId, provider, next);
		hasNewSecret = true;
	}

	await db.prepare(
		`INSERT INTO site_integrations (site_id, provider, account_label, config_json, enabled, last_status, last_error, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, NULL, unixepoch())
		 ON CONFLICT (site_id, provider) DO UPDATE SET
		   account_label = excluded.account_label,
		   config_json = excluded.config_json,
		   enabled = excluded.enabled,
		   last_status = COALESCE(excluded.last_status, site_integrations.last_status),
		   last_error = NULL,
		   updated_at = unixepoch()`,
	).bind(siteId, provider, label, JSON.stringify(mergedConfig), enabled, hasNewSecret ? 'configured' : null).run();

	return { ok: true };
}

export async function buildOAuthStartUrl(
	env: Bindings,
	db: D1Database,
	origin: string,
	siteId: string,
	provider: IntegrationProvider,
): Promise<{ url: string; nonce: string }> {
	const scope = OAUTH_SCOPES[provider];
	if (!scope) throw new Error(`${provider} does not support OAuth redirect setup.`);
	const secrets = await readIntegrationSecret(env, db, siteId, provider);
	const app = resolveOAuthApp(env, provider, secrets);
	if (!app) {
		throw new Error(`OAuth app credentials are not configured for ${provider}. Save a client ID/secret or paste a token directly.`);
	}
	const redirectUri = `${origin.replace(/\/$/, '')}/api/integrations/oauth/callback/${provider}`;
	const { state, nonce } = await signOAuthState(env, { siteId, provider });

	if (provider === 'meta_ads') {
		const url = new URL('https://www.facebook.com/v21.0/dialog/oauth');
		url.searchParams.set('client_id', app.clientId);
		url.searchParams.set('redirect_uri', redirectUri);
		url.searchParams.set('state', state);
		url.searchParams.set('scope', scope);
		url.searchParams.set('response_type', 'code');
		return { url: url.href, nonce };
	}

	const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
	url.searchParams.set('client_id', app.clientId);
	url.searchParams.set('redirect_uri', redirectUri);
	url.searchParams.set('response_type', 'code');
	url.searchParams.set('scope', scope);
	url.searchParams.set('access_type', 'offline');
	url.searchParams.set('prompt', 'consent');
	url.searchParams.set('state', state);
	return { url: url.href, nonce };
}

export async function completeOAuthCallback(
	env: Bindings,
	db: D1Database,
	origin: string,
	provider: IntegrationProvider,
	code: string,
	verifiedSiteId: string,
	fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true }> {
	const prev = await readIntegrationSecret(env, db, verifiedSiteId, provider);
	const app = resolveOAuthApp(env, provider, prev);
	if (!app) throw new Error(`OAuth app credentials missing for ${provider}.`);
	const redirectUri = `${origin.replace(/\/$/, '')}/api/integrations/oauth/callback/${provider}`;

	if (provider === 'meta_ads') {
		const res = await fetchImpl('https://graph.facebook.com/v21.0/oauth/access_token', {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: app.clientId,
				client_secret: app.clientSecret,
				redirect_uri: redirectUri,
				code,
			}),
		});
		const data = (await res.json().catch(() => null)) as { access_token?: string } | null;
		if (!res.ok || !data?.access_token) throw new Error(`Meta OAuth failed (HTTP ${res.status}).`);

		// Exchange short-lived token for a 60-day long-lived user token when available.
		const llRes = await fetchImpl('https://graph.facebook.com/v21.0/oauth/access_token', {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'fb_exchange_token',
				client_id: app.clientId,
				client_secret: app.clientSecret,
				fb_exchange_token: data.access_token,
			}),
		});
		const llData = (await llRes.json().catch(() => null)) as { access_token?: string } | null;
		await saveIntegrationSecret(env, db, verifiedSiteId, provider, {
			...prev,
			accessToken: llRes.ok && llData?.access_token ? llData.access_token : data.access_token,
		});
	} else {
		const res = await fetchImpl('https://oauth2.googleapis.com/token', {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				code,
				client_id: app.clientId,
				client_secret: app.clientSecret,
				redirect_uri: redirectUri,
				grant_type: 'authorization_code',
			}),
		});
		const data = (await res.json().catch(() => null)) as { refresh_token?: string; access_token?: string } | null;
		if (!res.ok || (!data?.refresh_token && !data?.access_token)) {
			throw new Error(`Google OAuth failed (HTTP ${res.status}).`);
		}
		await saveIntegrationSecret(env, db, verifiedSiteId, provider, {
			...prev,
			...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
			...(data.access_token ? { accessToken: data.access_token } : {}),
		});
	}

	await db.prepare(
		`INSERT INTO site_integrations (site_id, provider, enabled, last_status, last_error, updated_at)
		 VALUES (?, ?, 1, 'connected', NULL, unixepoch())
		 ON CONFLICT (site_id, provider) DO UPDATE SET enabled = 1, last_status = 'connected', last_error = NULL, updated_at = unixepoch()`,
	).bind(verifiedSiteId, provider).run();
	return { ok: true };
}

async function getGoogleAccessToken(
	env: Bindings,
	provider: IntegrationProvider,
	secrets: IntegrationSecrets,
	fetchImpl: typeof fetch,
): Promise<string> {
	if (secrets.refreshToken) {
		const app = resolveOAuthApp(env, provider, secrets);
		if (app) {
			const res = await fetchImpl('https://oauth2.googleapis.com/token', {
				method: 'POST',
				redirect: 'manual',
				signal: AbortSignal.timeout(15_000),
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					grant_type: 'refresh_token',
					refresh_token: secrets.refreshToken,
					client_id: app.clientId,
					client_secret: app.clientSecret,
				}),
			});
			const data = (await res.json().catch(() => null)) as { access_token?: string; error_description?: string } | null;
			if (!res.ok || !data?.access_token) throw new Error(`Google token refresh failed (HTTP ${res.status}).`);
			return data.access_token;
		}
	}
	if (secrets.accessToken) return secrets.accessToken;
	throw new Error('Missing Google OAuth token.');
}

async function markSyncStatus(db: D1Database, siteId: string, provider: IntegrationProvider, ok: boolean, errMsg?: string) {
	await db.prepare(
		'UPDATE site_integrations SET last_synced_at = unixepoch(), last_status = ?, last_error = ?, updated_at = unixepoch() WHERE site_id = ? AND provider = ?',
	).bind(ok ? 'ok' : 'error', ok ? null : (errMsg || 'Sync failed').slice(0, 300), siteId, provider).run();
}

function dateWindow(days: number, now = Math.floor(Date.now() / 1000)) {
	const d = Math.max(1, Math.min(90, Math.floor(days)));
	const end = new Date(now * 1000).toISOString().slice(0, 10);
	const start = new Date((now - d * 86_400) * 1000).toISOString().slice(0, 10);
	return { start, end };
}

function normalizeGscPage(raw: string): string {
	try {
		if (/^https?:\/\//i.test(raw)) return analyticsPath(new URL(raw).pathname).slice(0, 300);
	} catch {}
	return analyticsPath(raw.startsWith('/') ? raw : `/${raw}`).slice(0, 300);
}

export async function syncGscSite(
	env: Bindings,
	db: D1Database,
	siteId: string,
	days = 7,
	fetchImpl: typeof fetch = fetch,
): Promise<{ synced: number }> {
	const row = await db.prepare("SELECT config_json FROM site_integrations WHERE site_id = ? AND provider = 'gsc'")
		.bind(siteId).first<{ config_json: string | null }>();
	const cfg = parseConfig(row?.config_json);
	if (!cfg.propertyUrl) {
		await markSyncStatus(db, siteId, 'gsc', false, 'Missing Search Console property URL.');
		throw new Error('Missing Search Console property URL.');
	}
	try {
		const secrets = await readIntegrationSecret(env, db, siteId, 'gsc');
		const accessToken = await getGoogleAccessToken(env, 'gsc', secrets, fetchImpl);
		const { start, end } = dateWindow(days);
		const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(cfg.propertyUrl)}/searchAnalytics/query`;
		const res = await fetchImpl(url, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
			body: JSON.stringify({
				startDate: start,
				endDate: end,
				dimensions: ['date', 'query', 'page'],
				rowLimit: 2000,
			}),
		});
		const data = (await res.json().catch(() => null)) as {
			rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number; position?: number }>;
			error?: { message?: string };
		} | null;
		if (!res.ok) throw new Error(`GSC sync failed (HTTP ${res.status}).`);

		const rows = (data?.rows ?? []).filter((r) => r.keys && r.keys.length >= 3);
		const stmt = db.prepare(
			'INSERT INTO gsc_daily_queries (site_id, day, query, page, clicks, impressions, position_sum) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (site_id, day, query, page) DO UPDATE SET clicks = excluded.clicks, impressions = excluded.impressions, position_sum = excluded.position_sum',
		);
		for (let i = 0; i < rows.length; i += 200) {
			await db.batch(
				rows.slice(i, i + 200).map((r) => {
					const clicks = Math.max(0, Math.round(Number(r.clicks ?? 0)));
					const impressions = Math.max(0, Math.round(Number(r.impressions ?? 0)));
					const pos = Math.max(0, Number(r.position ?? 0));
					return stmt.bind(siteId, r.keys![0]!, r.keys![1]!.slice(0, 256), normalizeGscPage(r.keys![2]!), clicks, impressions, pos * Math.max(1, impressions));
				}),
			);
		}
		await markSyncStatus(db, siteId, 'gsc', true);
		return { synced: rows.length };
	} catch (err) {
		await markSyncStatus(db, siteId, 'gsc', false, err instanceof Error ? err.message : 'GSC sync failed');
		throw err;
	}
}

export async function syncGoogleAdsSpend(
	env: Bindings,
	db: D1Database,
	siteId: string,
	days = 7,
	fetchImpl: typeof fetch = fetch,
): Promise<{ synced: number }> {
	const [row, site] = await Promise.all([
		db.prepare("SELECT config_json FROM site_integrations WHERE site_id = ? AND provider = 'google_ads'").bind(siteId).first<{ config_json: string | null }>(),
		db.prepare('SELECT currency FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string | null }>(),
	]);
	const cfg = parseConfig(row?.config_json);
	const customerId = (cfg.customerId || '').replace(/-/g, '');
	if (!/^\d{6,14}$/.test(customerId)) {
		await markSyncStatus(db, siteId, 'google_ads', false, 'Missing valid Google Ads customer ID.');
		throw new Error('Missing valid Google Ads customer ID.');
	}
	try {
		const secrets = await readIntegrationSecret(env, db, siteId, 'google_ads');
		const devToken = secrets.developerToken || env.GOOGLE_ADS_DEVELOPER_TOKEN || '';
		if (!devToken) throw new Error('Missing Google Ads developer token.');
		const accessToken = await getGoogleAccessToken(env, 'google_ads', secrets, fetchImpl);
		const { start, end } = dateWindow(days);
		const res = await fetchImpl(`https://googleads.googleapis.com/v18/customers/${customerId}/googleAds:searchStream`, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: {
				authorization: `Bearer ${accessToken}`,
				'developer-token': devToken,
				'content-type': 'application/json',
			},
			body: JSON.stringify({
				query: `SELECT segments.date, metrics.cost_micros, customer.currency_code FROM customer WHERE segments.date BETWEEN '${start}' AND '${end}'`,
			}),
		});
		const data = (await res.json().catch(() => null)) as Array<{
			results?: Array<{ segments?: { date?: string }; metrics?: { costMicros?: string | number }; customer?: { currencyCode?: string } }>;
		}> | { error?: { message?: string } } | null;
		if (!res.ok) throw new Error(`Google Ads sync failed (HTTP ${res.status}).`);

		const targetCur = reportingCurrency(site?.currency ?? 'USD');
		const usdRates = await loadUsdRates(db);
		const sourceLabel = (cfg.sourceLabel || 'google.com').trim().slice(0, 120);
		const byDay = new Map<string, number>();
		for (const chunk of Array.isArray(data) ? data : []) {
			for (const item of chunk.results ?? []) {
				const day = item.segments?.date;
				if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
				const costMicros = Number(item.metrics?.costMicros ?? 0);
				if (!Number.isFinite(costMicros) || costMicros < 0) continue;
				const acctCur = (item.customer?.currencyCode || cfg.accountCurrency || targetCur).toUpperCase();
				const acctMinor = Math.round(costMicros / 10_000);
				const siteMinor = acctCur === targetCur ? acctMinor : convertMinor(acctMinor, acctCur, targetCur, usdRates);
				byDay.set(day, (byDay.get(day) ?? 0) + siteMinor);
			}
		}

		if (byDay.size) {
			const stmt = db.prepare(
				'INSERT INTO ad_spend (site_id, source, spend_date, amount_cents) VALUES (?, ?, ?, ?) ON CONFLICT (site_id, source, spend_date) DO UPDATE SET amount_cents = excluded.amount_cents',
			);
			await db.batch([...byDay.entries()].map(([day, cents]) => stmt.bind(siteId, sourceLabel, day, cents)));
		}
		await markSyncStatus(db, siteId, 'google_ads', true);
		return { synced: byDay.size };
	} catch (err) {
		await markSyncStatus(db, siteId, 'google_ads', false, err instanceof Error ? err.message : 'Google Ads sync failed');
		throw err;
	}
}

export async function syncMetaAdsSpend(
	env: Bindings,
	db: D1Database,
	siteId: string,
	days = 7,
	fetchImpl: typeof fetch = fetch,
): Promise<{ synced: number }> {
	const [row, site] = await Promise.all([
		db.prepare("SELECT config_json FROM site_integrations WHERE site_id = ? AND provider = 'meta_ads'").bind(siteId).first<{ config_json: string | null }>(),
		db.prepare('SELECT currency FROM sites WHERE site_id = ?').bind(siteId).first<{ currency: string | null }>(),
	]);
	const cfg = parseConfig(row?.config_json);
	const acctId = (cfg.adAccountId || '').replace(/^act_/, '');
	if (!/^\d{4,24}$/.test(acctId)) {
		await markSyncStatus(db, siteId, 'meta_ads', false, 'Missing valid Meta ad account ID.');
		throw new Error('Missing valid Meta ad account ID.');
	}
	try {
		const secrets = await readIntegrationSecret(env, db, siteId, 'meta_ads');
		if (!secrets.accessToken) throw new Error('Missing Meta Marketing API access token.');
		const { start, end } = dateWindow(days);
		const url = new URL(`https://graph.facebook.com/v21.0/act_${acctId}/insights`);
		url.searchParams.set('fields', 'spend,account_currency');
		url.searchParams.set('time_increment', '1');
		url.searchParams.set('time_range', JSON.stringify({ since: start, until: end }));
		url.searchParams.set('limit', '100');
		const res = await fetchImpl(url.href, {
			redirect: 'manual',
			signal: AbortSignal.timeout(15_000),
			headers: { authorization: `Bearer ${secrets.accessToken}` },
		});
		const data = (await res.json().catch(() => null)) as {
			data?: Array<{ date_start?: string; spend?: string; account_currency?: string }>;
		} | null;
		if (!res.ok) throw new Error(`Meta Ads sync failed (HTTP ${res.status}).`);

		const targetCur = reportingCurrency(site?.currency ?? 'USD');
		const usdRates = await loadUsdRates(db);
		const sourceLabel = (cfg.sourceLabel || 'facebook.com').trim().slice(0, 120);
		const rows = (data?.data ?? []).filter((r) => r.date_start && /^\d{4}-\d{2}-\d{2}$/.test(r.date_start));
		if (rows.length) {
			const stmt = db.prepare(
				'INSERT INTO ad_spend (site_id, source, spend_date, amount_cents) VALUES (?, ?, ?, ?) ON CONFLICT (site_id, source, spend_date) DO UPDATE SET amount_cents = excluded.amount_cents',
			);
			await db.batch(
				rows.map((r) => {
					const acctCur = (r.account_currency || cfg.accountCurrency || targetCur).toUpperCase();
					const acctMinor = Math.max(0, Math.round(Number(r.spend ?? 0) * 100));
					const siteMinor = acctCur === targetCur ? acctMinor : convertMinor(acctMinor, acctCur, targetCur, usdRates);
					return stmt.bind(siteId, sourceLabel, r.date_start!, siteMinor);
				}),
			);
		}
		await markSyncStatus(db, siteId, 'meta_ads', true);
		return { synced: rows.length };
	} catch (err) {
		await markSyncStatus(db, siteId, 'meta_ads', false, err instanceof Error ? err.message : 'Meta Ads sync failed');
		throw err;
	}
}

export async function syncIntegration(
	env: Bindings,
	db: D1Database,
	siteId: string,
	provider: IntegrationProvider,
	days = 7,
	fetchImpl: typeof fetch = fetch,
): Promise<{ synced: number }> {
	if (provider === 'gsc') return syncGscSite(env, db, siteId, days, fetchImpl);
	if (provider === 'google_ads') return syncGoogleAdsSpend(env, db, siteId, days, fetchImpl);
	if (provider === 'meta_ads') return syncMetaAdsSpend(env, db, siteId, days, fetchImpl);
	throw new Error(`${provider} sends real-time conversion events automatically and does not need manual sync.`);
}

/** Daily cron sweep across enabled GSC, Google Ads, and Meta Ads integrations, prioritizing least-recently-synced. */
export async function runIntegrationSyncs(
	env: Bindings,
	db: D1Database = env.DB,
	fetchImpl: typeof fetch = fetch,
	allowedSiteIds?: ReadonlySet<string>,
): Promise<number> {
	const { results } = await db
		.prepare(
			"SELECT site_id, provider FROM site_integrations WHERE enabled = 1 AND provider IN ('gsc', 'google_ads', 'meta_ads') ORDER BY COALESCE(last_synced_at, 0) ASC, site_id ASC LIMIT 100",
		)
		.all<{ site_id: string; provider: IntegrationProvider }>();
	// shortcut: cap external integration syncs at 25 per cron run to fit Workers Free's 50-subrequest limit; fan out via queue at scale.
	const MAX_SYNCS_PER_RUN = 25;
	let ok = 0;
	let attempted = 0;
	for (const row of results) {
		if (allowedSiteIds && !allowedSiteIds.has(row.site_id)) continue;
		if (attempted >= MAX_SYNCS_PER_RUN) break;
		attempted++;
		try {
			await syncIntegration(env, db, row.site_id, row.provider, 7, fetchImpl);
			ok++;
		} catch {}
	}
	return ok;
}

function formatGoogleConversionTime(unixSec: number): string {
	// Google Ads format: yyyy-mm-dd hh:mm:ss+00:00
	return `${new Date(unixSec * 1000).toISOString().slice(0, 19).replace('T', ' ')}+00:00`;
}

/** Best-effort server-side Purchase conversion upload to Meta CAPI and Google Ads Offline Conversions. */
export async function dispatchConversionApis(
	env: Bindings,
	db: D1Database,
	siteId: string,
	sale: {
		paymentId: string;
		visitorId?: string;
		emailHash?: string;
		grossCents: number;
		currency: string;
		createdAt: number;
	},
	fetchImpl: typeof fetch = fetch,
): Promise<number> {
	const { results: rows } = await db
		.prepare("SELECT provider, config_json FROM site_integrations WHERE site_id = ? AND enabled = 1 AND provider IN ('meta_capi', 'google_capi')")
		.bind(siteId)
		.all<{ provider: 'meta_capi' | 'google_capi'; config_json: string | null }>();
	if (!rows.length) return 0;

	const clicks = sale.visitorId
		? (await db.prepare('SELECT network, click_id, captured_at FROM visitor_click_ids WHERE site_id = ? AND visitor_id = ?')
			.bind(siteId, sale.visitorId)
			.all<{ network: string; click_id: string; captured_at: number }>()).results
		: [];
	const clickByNet = new Map(clicks.map((c) => [c.network, c]));
	const value = Number(formatMinorDecimal(sale.grossCents, sale.currency));
	const currency = sale.currency.toUpperCase();
	let sent = 0;

	for (const row of rows) {
		const cfg = parseConfig(row.config_json);
		const dedupKey = `capi:${siteId}:${row.provider}:${sale.paymentId}`;
		if (row.provider === 'meta_capi') {
			if (!cfg.pixelId || (!sale.emailHash && !clickByNet.has('fbclid'))) continue;
			const claimed = await db.prepare(
				"INSERT INTO alert_deliveries (dedup_key, site_id, alert_id, status, http_status) VALUES (?, ?, ?, 'failed', 0) ON CONFLICT DO NOTHING",
			).bind(dedupKey, siteId, 'meta_capi').run();
			if (!claimed.meta.changes) continue;

			try {
				const secrets = await readIntegrationSecret(env, db, siteId, 'meta_capi');
				if (!secrets.accessToken) continue;
				const fb = clickByNet.get('fbclid');
				const userData: Record<string, unknown> = {};
				if (sale.emailHash) userData.em = [sale.emailHash];
				if (fb) userData.fbc = `fb.1.${fb.captured_at}.${fb.click_id}`;
				const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.pixelId)}/events`;
				const res = await fetchImpl(url, {
					method: 'POST',
					redirect: 'manual',
					signal: AbortSignal.timeout(10_000),
					headers: { authorization: `Bearer ${secrets.accessToken}`, 'content-type': 'application/json' },
					body: JSON.stringify({
						data: [{
							event_name: 'Purchase',
							event_time: sale.createdAt,
							event_id: sale.paymentId,
							action_source: 'website',
							user_data: userData,
							custom_data: { value, currency },
						}],
					}),
				});
				const status = res.status;
				await res.body?.cancel();
				await db.prepare('UPDATE alert_deliveries SET status = ?, http_status = ? WHERE dedup_key = ? AND site_id = ?')
					.bind(res.ok ? 'sent' : 'failed', status, dedupKey, siteId).run();
				if (res.ok) sent++;
			} catch {}
		} else if (row.provider === 'google_capi') {
			const gclid = clickByNet.get('gclid')?.click_id;
			const customerId = (cfg.customerId || '').replace(/-/g, '');
			if (!gclid || !/^\d{6,14}$/.test(customerId) || !cfg.conversionAction) continue;
			const claimed = await db.prepare(
				"INSERT INTO alert_deliveries (dedup_key, site_id, alert_id, status, http_status) VALUES (?, ?, ?, 'failed', 0) ON CONFLICT DO NOTHING",
			).bind(dedupKey, siteId, 'google_capi').run();
			if (!claimed.meta.changes) continue;

			try {
				const secrets = await readIntegrationSecret(env, db, siteId, 'google_capi');
				const devToken = secrets.developerToken || env.GOOGLE_ADS_DEVELOPER_TOKEN || '';
				if (!devToken) continue;
				const accessToken = await getGoogleAccessToken(env, 'google_capi', secrets, fetchImpl);
				const res = await fetchImpl(`https://googleads.googleapis.com/v18/customers/${customerId}:uploadClickConversions`, {
					method: 'POST',
					redirect: 'manual',
					signal: AbortSignal.timeout(10_000),
					headers: {
						authorization: `Bearer ${accessToken}`,
						'developer-token': devToken,
						'content-type': 'application/json',
					},
					body: JSON.stringify({
						conversions: [{
							gclid,
							conversionAction: cfg.conversionAction,
							conversionDateTime: formatGoogleConversionTime(sale.createdAt),
							conversionValue: value,
							currencyCode: currency,
							orderId: sale.paymentId,
						}],
						partialFailure: true,
					}),
				});
				const status = res.status;
				await res.body?.cancel();
				await db.prepare('UPDATE alert_deliveries SET status = ?, http_status = ? WHERE dedup_key = ? AND site_id = ?')
					.bind(res.ok ? 'sent' : 'failed', status, dedupKey, siteId).run();
				if (res.ok) sent++;
			} catch {}
		}
	}
	return sent;
}
