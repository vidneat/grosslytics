import type { DashboardData, DashCustomRange, DashMode, DashModel, DashRange, DashSource } from '@grosslytics/shared/dashboard';
import { formatMoney } from '@grosslytics/shared/money';

export interface ChannelMeta {
	key: string;
	name: string;
	detail: string;
	isAi: boolean;
}

const KNOWN_CHANNELS: Record<string, { name: string; detail?: string }> = {
	'chatgpt.com': { name: 'ChatGPT', detail: 'chatgpt.com' },
	'chat.openai.com': { name: 'ChatGPT', detail: 'chat.openai.com' },
	'perplexity.ai': { name: 'Perplexity', detail: 'perplexity.ai' },
	'claude.ai': { name: 'Claude', detail: 'claude.ai' },
	'gemini.google.com': { name: 'Gemini', detail: 'gemini.google.com' },
	'copilot.microsoft.com': { name: 'Copilot', detail: 'copilot.microsoft.com' },
	'grok.com': { name: 'Grok', detail: 'grok.com' },
	'x.ai': { name: 'Grok', detail: 'x.ai' },
	'deepseek.com': { name: 'DeepSeek', detail: 'deepseek.com' },
	'chat.deepseek.com': { name: 'DeepSeek', detail: 'chat.deepseek.com' },
	'meta.ai': { name: 'Meta AI', detail: 'meta.ai' },
	'poe.com': { name: 'Poe', detail: 'poe.com' },
	'you.com': { name: 'You.com', detail: 'you.com' },
	'kagi.com': { name: 'Kagi', detail: 'kagi.com' },
	'phind.com': { name: 'Phind', detail: 'phind.com' },
	'chat.mistral.ai': { name: 'Mistral', detail: 'chat.mistral.ai' },
	'mistral.ai': { name: 'Mistral', detail: 'mistral.ai' },
	'notebooklm.google.com': { name: 'NotebookLM', detail: 'notebooklm.google.com' },
	'x.com': { name: 'X', detail: 'x.com' },
	'twitter.com': { name: 'X', detail: 'twitter.com' },
	'linkedin.com': { name: 'LinkedIn', detail: 'linkedin.com' },
	'instagram.com': { name: 'Instagram', detail: 'instagram.com' },
	'tiktok.com': { name: 'TikTok', detail: 'tiktok.com' },
	'news.ycombinator.com': { name: 'Hacker News', detail: 'news.ycombinator.com' },
	'google.com': { name: 'Google', detail: 'google.com' },
	'reddit.com': { name: 'Reddit', detail: 'reddit.com' },
	'youtube.com': { name: 'YouTube', detail: 'youtube.com' },
	'github.com': { name: 'GitHub', detail: 'github.com' },
	'producthunt.com': { name: 'Product Hunt', detail: 'producthunt.com' },
};

export function isAiCategory(cat?: string): boolean {
	return !!cat && /^ai\s+search$/i.test(cat.trim());
}

/** Human-friendly display name for a source key such as `chatgpt.com (AI)` -> `ChatGPT`. */
export function describeChannel(sourceKey: string, category?: string): ChannelMeta {
	const raw = sourceKey.trim();
	const tagMatch = raw.match(/\s*\(([^)]+)\)$/);
	const tag = tagMatch?.[1];
	const base = raw.replace(/\s*\([^)]+\)$/, '').trim();
	const lower = base.toLowerCase();
	const known = KNOWN_CHANNELS[lower];
	const isAi = isAiCategory(category) || /\(ai\)/i.test(raw) || ['chatgpt.com', 'chat.openai.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com', 'grok.com', 'x.ai', 'deepseek.com', 'chat.deepseek.com', 'meta.ai', 'poe.com', 'you.com', 'kagi.com', 'phind.com', 'chat.mistral.ai', 'mistral.ai', 'notebooklm.google.com'].includes(lower);
	if (known) {
		const parts = [known.detail];
		if (tag && tag.toLowerCase() === 'in-app') parts.push('in-app');
		else if (isAi) parts.push('AI search');
		else if (category) parts.push(category);
		return { key: raw, name: known.name, detail: parts.filter(Boolean).join(' · '), isAi };
	}
	if (/^direct/i.test(raw)) {
		return { key: raw, name: raw, detail: 'Direct traffic', isAi: false };
	}
	return {
		key: raw,
		name: base || raw,
		detail: [tag && tag.toLowerCase() === 'in-app' ? 'in-app' : undefined, category].filter(Boolean).join(' · '),
		isAi,
	};
}

export function rangePhrase(range: DashRange, custom?: DashCustomRange): string {
	if (range === '24h') return 'in the last 24 hours';
	if (range === '7d') return 'in the last 7 days';
	if (range === '30d') return 'this month';
	if (range === '90d') return 'this quarter';
	if (range === '12m') return 'in the last 12 months';
	if (range === 'custom' && custom) {
		const fmt = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
		return `from ${fmt(custom.from)} to ${fmt(custom.to)}`;
	}
	return 'this period';
}

export function rangeStamp(range: DashRange, custom?: DashCustomRange): string {
	if (range === '24h') return 'LAST 24 HOURS';
	if (range === '7d') return 'LAST 7 DAYS';
	if (range === '30d') return 'LAST 30 DAYS';
	if (range === '90d') return 'LAST 90 DAYS';
	if (range === '12m') return 'LAST 12 MONTHS';
	if (range === 'custom' && custom) {
		const fmt = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).toUpperCase();
		return `${fmt(custom.from)} – ${fmt(custom.to)}`;
	}
	return 'SELECTED PERIOD';
}

export function modeNoun(mode: DashMode, adSpendAvailable = true, hasAdSpend = false): string {
	if (mode === 'gross') return 'gross revenue';
	if (mode === 'profit' && adSpendAvailable && hasAdSpend) return 'net profit';
	if (mode === 'profit' && adSpendAvailable) return 'net revenue';
	return 'net revenue';
}

export function modeStamp(mode: DashMode, adSpendAvailable = true, hasAdSpend = false): string {
	if (mode === 'gross') return 'GROSS REVENUE';
	if (mode === 'profit' && adSpendAvailable && hasAdSpend) return 'NET AFTER FEES & ADS';
	return 'NET AFTER FEES';
}

export function modelStamp(model: DashModel): string {
	if (model === 'first') return 'FIRST TOUCH';
	if (model === 'last') return 'LAST TOUCH';
	if (model === 'last_non_direct') return 'LAST NON-DIRECT';
	if (model === 'time_decay') return 'TIME DECAY';
	return 'LINEAR 50/50';
}

export function keepRatePct(gross: number, kept: number): number | null {
	if (gross <= 0) return null;
	return Math.round((kept / gross) * 1000) / 10;
}

export interface AttributionSpotlightData {
	source: DashSource;
	channel: ChannelMeta;
	amountText: string;
	modeText: string;
	periodText: string;
	sharePct: number;
	rpvText: string;
	rpvLift: number | null;
	sales: number;
	visitors: number;
	headline: string;
}

/** Picks the sharpest revenue-attribution story for the current dataset and optional source filter. */
export function buildChannelStory(
	data: DashboardData,
	source: DashSource,
	range: DashRange,
	mode: DashMode,
	custom?: DashCustomRange,
): AttributionSpotlightData {
	const channel = describeChannel(source.key, source.cat);
	const positiveTotal = data.sources.reduce((sum, s) => sum + Math.max(0, s.revenue), 0);
	const sharePct = positiveTotal > 0 ? Math.round((Math.max(0, source.revenue) / positiveTotal) * 1000) / 10 : 0;
	const siteRpv = data.totals.visitors > 0 ? data.totals.revenue / data.totals.visitors : 0;
	const srcRpv = source.visitors > 0 ? source.revenue / source.visitors : 0;
	const rpvLift = siteRpv > 0 && srcRpv > 0 ? Math.round((srcRpv / siteRpv) * 10) / 10 : null;
	const amountText = formatMoney(source.revenue, data.currency);
	const modeText = modeNoun(mode, data.adSpendAvailable, source.ad > 0 || data.totals.ad > 0);
	const periodText = rangePhrase(range, custom);
	return {
		source,
		channel,
		amountText,
		modeText,
		periodText,
		sharePct,
		rpvText: formatMoney(srcRpv, data.currency, 2),
		rpvLift,
		sales: Math.round(source.sales),
		visitors: source.visitors,
		headline: `${channel.name} brought ${amountText} in ${modeText} ${periodText}`,
	};
}

/**
 * Selects the default spotlight channel:
 * 1. Explicit active source filter (if present in sources)
 * 2. Top AI Search channel if it contributes >= 10% of positive revenue (high-signal founder story)
 * 3. Highest-revenue channel overall
 */
export function pickDefaultSpotlight(data: DashboardData, activeSourceKey?: string): DashSource | null {
	const ranked = [...data.sources].filter((s) => s.revenue > 0).sort((a, b) => b.revenue - a.revenue);
	if (ranked.length === 0) return null;
	if (activeSourceKey) {
		const exact = data.sources.find((s) => s.key === activeSourceKey);
		if (exact) return exact;
	}
	const totalRev = ranked.reduce((sum, s) => sum + s.revenue, 0);
	const topAi = ranked.find((s) => isAiCategory(s.cat) || describeChannel(s.key, s.cat).isAi);
	if (topAi && totalRev > 0 && topAi.revenue / totalRev >= 0.1) return topAi;
	return ranked[0] ?? null;
}

export interface AiSearchSummary {
	sources: DashSource[];
	revenue: number;
	visitors: number;
	sales: number;
	revenueSharePct: number;
	visitorSharePct: number;
	rpv: number;
	rpvLift: number | null;
}

export function summarizeAiSearch(data: DashboardData): AiSearchSummary | null {
	const aiSources = data.sources.filter((s) => isAiCategory(s.cat) || describeChannel(s.key, s.cat).isAi).sort((a, b) => b.revenue - a.revenue);
	if (aiSources.length === 0) return null;
	const revenue = aiSources.reduce((sum, s) => sum + s.revenue, 0);
	const visitors = aiSources.reduce((sum, s) => sum + s.visitors, 0);
	const sales = Math.round(aiSources.reduce((sum, s) => sum + s.sales, 0));
	if (revenue <= 0 && visitors <= 0) return null;
	const totalRev = data.sources.reduce((sum, s) => sum + Math.max(0, s.revenue), 0);
	const totalVis = data.sources.reduce((sum, s) => sum + s.visitors, 0);
	const siteRpv = totalVis > 0 ? totalRev / totalVis : 0;
	const rpv = visitors > 0 ? revenue / visitors : 0;
	return {
		sources: aiSources,
		revenue,
		visitors,
		sales,
		revenueSharePct: totalRev > 0 ? Math.round((Math.max(0, revenue) / totalRev) * 1000) / 10 : 0,
		visitorSharePct: totalVis > 0 ? Math.round((visitors / totalVis) * 1000) / 10 : 0,
		rpv,
		rpvLift: siteRpv > 0 && rpv > 0 ? Math.round((rpv / siteRpv) * 10) / 10 : null,
	};
}

/** Builds a clean deep-linked share URL for a site and active dashboard parameters. */
export function buildShareUrl(opts: {
	origin: string;
	domain: string;
	range: DashRange;
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
	source?: string;
}): string {
	const base = `${opts.origin.replace(/\/$/, '')}/share/${encodeURIComponent(opts.domain)}`;
	const p = new URLSearchParams();
	if (opts.range !== '30d') p.set('range', opts.range);
	if (opts.range === 'custom' && opts.custom) {
		p.set('from', opts.custom.from);
		p.set('to', opts.custom.to);
	}
	if (opts.model !== 'first') p.set('model', opts.model);
	if (opts.mode !== 'net') p.set('mode', opts.mode);
	if (opts.source) p.set('source', opts.source);
	const qs = p.toString();
	return qs ? `${base}?${qs}` : base;
}
