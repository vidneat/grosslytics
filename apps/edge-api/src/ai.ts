import { queryDashboard, siteRange } from '@grosslytics/db-d1';
import type { DashCustomRange, DashFilter, DashMode, DashModel, DashRange } from '@grosslytics/shared/dashboard';
import { formatMoney } from '@grosslytics/shared/money';
import { isPublicHostname, resolvesPublicly } from './domains.js';
import type { Bindings } from './env.js';
import { decryptSiteSecret } from './site-secrets.js';

export const AI_PROVIDERS = ['openai', 'anthropic', 'gemini', 'workers-ai'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export interface AiConfig {
	provider: AiProvider;
	model: string;
	apiKey?: string;
	baseUrl?: string;
}

export interface AskRequest {
	question: string;
	range: DashRange;
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
	filters: DashFilter[];
}

export interface AskReceipt {
	range: DashRange;
	model: DashModel;
	mode: DashMode;
	currency: string;
	visitors: number;
	sales: number;
	keptCents: number;
	aiCogsCents: number;
	provider: string;
}

export interface AskResponse {
	answer: string;
	chart?: { title: string; rows: Array<{ label: string; value: number; formatted: string }> };
	receipt: AskReceipt;
}

const DEFAULT_MODEL: Record<AiProvider, string> = {
	openai: 'gpt-4o-mini',
	anthropic: 'claude-3-5-haiku-latest',
	gemini: 'gemini-2.5-flash',
	'workers-ai': '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
};

export function validateAiBaseUrl(raw?: string): string | null {
	if (!raw?.trim()) return '';
	try {
		const trimmed = raw.trim();
		if (/[?#]/.test(trimmed)) return null;
		const u = new URL(trimmed);
		if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash || !isPublicHostname(u.hostname)) return null;
		return `${u.origin}${u.pathname}`.replace(/\/$/, '');
	} catch {
		return null;
	}
}

async function readJsonBounded<T>(res: Response, maxBytes = 256 * 1024): Promise<T | null> {
	if (!res.body) return null;
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error('Upstream LLM response exceeded size limit.');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const buf = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		buf.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder().decode(buf)) as T;
	} catch {
		return null;
	}
}

export async function resolveAiConfig(env: Bindings, siteId: string): Promise<AiConfig | null> {
	const row = await env.DB.prepare("SELECT secret FROM site_secrets WHERE site_id = ? AND gateway = 'ai:config'")
		.bind(siteId)
		.first<{ secret: string }>()
		.catch(() => null);
	if (row) {
		try {
			const parsed = JSON.parse(await decryptSiteSecret(env, siteId, 'ai:config', row.secret)) as Partial<AiConfig>;
			if (parsed.provider && (AI_PROVIDERS as readonly string[]).includes(parsed.provider)) {
				return {
					provider: parsed.provider,
					model: parsed.model?.trim() || DEFAULT_MODEL[parsed.provider],
					apiKey: parsed.apiKey,
					baseUrl: parsed.baseUrl,
				};
			}
		} catch {}
	}
	if (env.AI_PROVIDER && (env.AI_API_KEY || (env.AI_PROVIDER === 'workers-ai' && env.AI))) {
		return {
			provider: env.AI_PROVIDER,
			model: env.AI_MODEL || DEFAULT_MODEL[env.AI_PROVIDER],
			apiKey: env.AI_API_KEY,
			baseUrl: env.AI_BASE_URL,
		};
	}
	if (env.AI) return { provider: 'workers-ai', model: env.AI_MODEL || DEFAULT_MODEL['workers-ai'] };
	return null;
}

export async function callLlm(
	env: Bindings,
	cfg: AiConfig,
	system: string,
	user: string,
	fetchImpl: typeof fetch = fetch,
): Promise<string> {
	if (cfg.provider === 'workers-ai') {
		if (!env.AI) throw new Error('Workers AI binding is not configured.');
		const out = (await env.AI.run(cfg.model, {
			messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
			max_tokens: 600,
		})) as { response?: string };
		if (!out?.response) throw new Error('Empty response from Workers AI.');
		return out.response.trim();
	}

	if (!cfg.apiKey) throw new Error(`Missing API key for ${cfg.provider}.`);

	if (cfg.provider === 'anthropic') {
		const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(20_000),
			headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
			body: JSON.stringify({ model: cfg.model, max_tokens: 600, system, messages: [{ role: 'user', content: user }] }),
		});
		const data = await readJsonBounded<{ content?: Array<{ text?: string }> }>(res);
		if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
		return (data?.content?.[0]?.text ?? '').trim();
	}

	if (cfg.provider === 'gemini') {
		const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
		const res = await fetchImpl(url, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(20_000),
			headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
			body: JSON.stringify({
				systemInstruction: { parts: [{ text: system }] },
				contents: [{ role: 'user', parts: [{ text: user }] }],
				generationConfig: { maxOutputTokens: 600, temperature: 0.2 },
			}),
		});
		const data = await readJsonBounded<{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }>(res);
		if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
		return (data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '').trim();
	}

	// OpenAI-compatible (/v1/chat/completions)
	const base = cfg.baseUrl ? validateAiBaseUrl(cfg.baseUrl) : 'https://api.openai.com/v1';
	if (!base) throw new Error('Invalid custom AI base URL.');
	if (cfg.baseUrl && env.ENVIRONMENT === 'production' && !(await resolvesPublicly(new URL(base).hostname))) {
		throw new Error('Custom AI base URL must resolve to a public address.');
	}
	const res = await fetchImpl(`${base}/chat/completions`, {
		method: 'POST',
		redirect: 'manual',
		signal: AbortSignal.timeout(20_000),
		headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
		body: JSON.stringify({
			model: cfg.model,
			temperature: 0.2,
			max_tokens: 600,
			messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
		}),
	});
	const data = await readJsonBounded<{ choices?: Array<{ message?: { content?: string } }> }>(res);
	if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
	return (data?.choices?.[0]?.message?.content ?? '').trim();
}

/** Answers a natural-language analytics question strictly grounded in siteId-scoped D1 data. */
export async function askProfitAnalyst(
	env: Bindings,
	siteId: string,
	req: AskRequest,
	fetchImpl: typeof fetch = fetch,
): Promise<AskResponse> {
	const [d, { start, end }, cfg] = await Promise.all([
		queryDashboard(env.DB, siteId, { range: req.range, custom: req.custom, model: req.model, mode: req.mode, filters: req.filters }),
		siteRange(env.DB, siteId, req.range, undefined, req.custom),
		resolveAiConfig(env, siteId),
	]);

	const [anomaliesRes, aiModelsRes] = await env.DB.batch([
		env.DB.prepare("SELECT metric, direction, severity, diagnosis, est_impact_cents FROM anomaly_incidents WHERE site_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 5").bind(siteId),
		env.DB.prepare('SELECT provider, model, COUNT(*) AS calls, SUM(cost_micro_usd) AS costMicroUsd FROM ai_costs WHERE site_id = ?1 AND created_at >= ?2 AND created_at < ?3 GROUP BY provider, model ORDER BY costMicroUsd DESC LIMIT 5').bind(siteId, start, end),
	]);

	const cur = d.currency;
	const topSources = [...d.sources].sort((a, b) => b.revenue - a.revenue || b.visitors - a.visitors).slice(0, 8);
	const chart = topSources.length
		? {
			title: `Top channels (${req.mode}, ${req.range})`,
			rows: topSources.slice(0, 5).map((s) => ({ label: s.label, value: s.revenue, formatted: formatMoney(s.revenue, cur, 2) })),
		}
		: undefined;

	const receipt: AskReceipt = {
		range: req.range,
		model: req.model,
		mode: req.mode,
		currency: cur,
		visitors: d.totals.visitors,
		sales: d.totals.sales,
		keptCents: d.totals.revenue,
		aiCogsCents: d.totals.aiCogs ?? 0,
		provider: cfg ? `${cfg.provider}:${cfg.model}` : 'local-summary',
	};

	if (!cfg) {
		const top = topSources[0];
		const aiRev = d.sources.filter((s) => s.cat === 'AI Search').reduce((s, r) => s + r.revenue, 0);
		const delta = d.prev.revenue > 0 ? `${Math.round(((d.totals.revenue - d.prev.revenue) / d.prev.revenue) * 100)}% vs prior period` : 'no prior baseline';
		const parts = [
			`In ${req.range} (${req.mode}, ${req.model}): **${formatMoney(d.totals.revenue, cur, 2)}** kept from **${d.totals.sales}** sales and **${d.totals.visitors.toLocaleString('en-US')}** visitors (${delta}).`,
			`Gross ${formatMoney(d.totals.gross, cur, 2)} − fees ${formatMoney(d.totals.fee, cur, 2)} − ads ${formatMoney(d.totals.ad, cur, 2)}${d.totals.aiCogs ? ` − AI COGS ${formatMoney(d.totals.aiCogs, cur, 2)}` : ''}.`,
			top ? `Top channel: **${top.label}** (${formatMoney(top.revenue, cur, 2)}, ${top.visitors} visitors).` : 'No attributed channel revenue yet.',
			aiRev > 0 ? `AI Search contributed **${formatMoney(aiRev, cur, 2)}**.` : '',
			'Add an OpenAI, Anthropic, Gemini, or Cloudflare Workers AI key in Settings → AI Analyst for open-ended LLM answers.',
		].filter(Boolean);
		return { answer: parts.join(' '), chart, receipt };
	}

	const context = {
		currency: cur,
		range: req.range,
		model: req.model,
		mode: req.mode,
		totals: d.totals,
		previousPeriod: d.prev,
		topSources: topSources.map((s) => ({ source: s.label, cat: s.cat, visitors: s.visitors, sales: s.sales, gross: s.gross, fee: s.fee, ad: s.ad, aiCogs: s.aiCogs ?? 0, kept: s.revenue })),
		topPages: d.pages.slice(0, 8).map((p) => ({ page: p.label, visitors: p.visitors, sales: p.sales, revenue: p.revenue })),
		funnel: d.funnel,
		goals: d.goals.slice(0, 8),
		openAnomalies: anomaliesRes?.results ?? [],
		aiModelCosts: aiModelsRes?.results ?? [],
	};
	const system =
		'You are Grosslytics AI Profit Analyst. Answer strictly from the provided verified JSON data (money values are in minor units, e.g. cents for USD). Never invent numbers. Be concise (max 5 bullet points or 1 short paragraph) and quantify profit impact in the site currency.';
	const answer = await callLlm(env, cfg, system, `Question: ${req.question}\n\nVerified data:\n${JSON.stringify(context)}`, fetchImpl);
	return { answer, chart, receipt };
}
