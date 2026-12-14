import type { DashboardData, DashCustomRange, DashMode, DashModel, DashRange, DashSource } from '@grosslytics/shared/dashboard';
import { formatMoney } from '@grosslytics/shared/money';
import {
	buildChannelStory,
	describeChannel,
	keepRatePct,
	modeNoun,
	modeStamp,
	modelStamp,
	pickDefaultSpotlight,
	rangePhrase,
	rangeStamp,
	summarizeAiSearch,
} from './attribution-story';

export type ShareCardPreset = 'channel' | 'ai' | 'channels' | 'overview';
export type ShareCardTheme = 'light' | 'dark';
export type ShareCardFormat = 'wide' | 'feed';

export interface ShareCardOptions {
	domain: string;
	isSample?: boolean;
	isPublicPage?: boolean;
	preset: ShareCardPreset;
	theme: ShareCardTheme;
	format: ShareCardFormat;
	range: DashRange;
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
	sourceKey?: string;
	showVisitors: boolean;
}

export interface HeadlineSegment {
	text: string;
	emphasis?: 'amount' | 'channel';
}

export interface CardStat {
	label: string;
	value: string;
	accent?: boolean;
}

export interface CardSeriesBar {
	label: string;
	value: number;
	prev?: number;
}

export interface CardRankRow {
	name: string;
	detail: string;
	value: number;
	amountText: string;
	shareText: string;
	rpvText: string;
	visitorsText: string;
	isAi: boolean;
}

export interface ShareCardModel {
	eyebrow: string;
	domainLabel: string;
	verifiedLabel: string;
	headline: HeadlineSegment[];
	plainHeadline: string;
	subline?: string;
	stats: CardStat[];
	visual:
		| {
				kind: 'bars';
				bars: CardSeriesBar[];
				formatY: (v: number) => string;
				peakText?: string;
				avgText?: string;
				bridge?: { gross: number; fee: number; ad: number; kept: number; keepPct: number | null; grossText: string; feeText: string; adText: string; keptText: string };
		  }
		| {
				kind: 'ranks';
				rows: CardRankRow[];
				callout?: { leftLabel: string; leftPct: number; rightLabel: string; rightPct: number };
		  };
	footerUrl: string;
	filename: string;
	tweetText: string;
}

const compactNum = (n: number) => n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const intNum = (n: number) => Math.round(n).toLocaleString('en-US');

const bucketLabel = (t: number, step: number, timeZone: string) =>
	step < 86400
		? new Date(t * 1000).toLocaleTimeString('en-US', { hour: 'numeric', timeZone })
		: new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone });

function slugify(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ledger';
}

/** Pure data projection for a shareable attribution card (tested without DOM/Canvas). */
export function buildShareCardModel(
	data: DashboardData,
	opts: ShareCardOptions,
	channelSeriesData?: DashboardData | null,
): ShareCardModel {
	const money = (v: number, digits = 0) => formatMoney(v, data.currency, digits);
	const effectiveMode: DashMode = opts.mode === 'profit' && !data.adSpendAvailable ? 'net' : opts.mode;
	const hasAd = data.totals.ad > 0;
	const noun = modeNoun(effectiveMode, data.adSpendAvailable, hasAd);
	const period = rangePhrase(opts.range, opts.custom);
	const tz = data.timezone || 'UTC';
	const verifiedLabel = opts.isSample ? 'SAMPLE LEDGER' : 'VERIFIED LEDGER';
	const eyebrow = `${verifiedLabel} · ${modelStamp(opts.model)} · ${modeStamp(effectiveMode, data.adSpendAvailable, hasAd)} · ${rangeStamp(opts.range, opts.custom)}`;
	const footerUrl = opts.isSample
		? 'grosslytics.com/share/demo'
		: opts.isPublicPage
			? `grosslytics.com/share/${opts.domain}`
			: 'grosslytics.com';

	const makeSeries = (srcData: DashboardData) => {
		const { n, start, step, revenue, prevRevenue } = srcData.series;
		const bars: CardSeriesBar[] = Array.from({ length: n }, (_, i) => ({
			label: bucketLabel(start + i * step, step, tz),
			value: revenue[i] ?? 0,
			prev: prevRevenue[i] ?? 0,
		}));
		const peakIdx = bars.reduce((best, b, i) => (b.value > (bars[best]?.value ?? -Infinity) ? i : best), 0);
		const avg = bars.reduce((sum, b) => sum + b.value, 0) / Math.max(1, bars.length);
		const unit = step < 86400 ? 'hr' : step > 86400 ? 'wk' : 'day';
		const peak = bars[peakIdx];
		return {
			bars,
			peakText: peak && peak.value > 0 ? `Peak ${peak.label} · ${money(peak.value)}` : undefined,
			avgText: avg > 0 ? `Avg ${money(avg)}/${unit}` : undefined,
		};
	};

	// 1. CHANNEL STORY ("ChatGPT brought $3,736 in net revenue this month.")
	if (opts.preset === 'channel') {
		const picked: DashSource | null =
			(opts.sourceKey ? data.sources.find((s) => s.key === opts.sourceKey) : null) ??
			pickDefaultSpotlight(data) ??
			data.sources[0] ??
			null;

		if (picked) {
			const story = buildChannelStory(data, picked, opts.range, effectiveMode, opts.custom);
			const headline: HeadlineSegment[] = [
				{ text: story.channel.name, emphasis: 'channel' },
				{ text: ' brought ' },
				{ text: story.amountText, emphasis: 'amount' },
				{ text: ` in ${story.modeText} ${story.periodText}.` },
			];
			const stats: CardStat[] = [
				{ label: effectiveMode === 'gross' ? 'GROSS' : effectiveMode === 'profit' && picked.ad > 0 ? 'NET PROFIT' : 'NET REVENUE', value: story.amountText, accent: true },
				{ label: 'SHARE OF TOTAL', value: `${story.sharePct.toFixed(1)}%` },
				{ label: 'REV / VISITOR', value: story.rpvText },
				...(opts.showVisitors
					? [{ label: 'VISITORS / SALES', value: `${compactNum(story.visitors)} · ${intNum(story.sales)}` }]
					: [{ label: 'SALES', value: intNum(story.sales) }]),
			];

			// Prefer exact filtered channel series when loaded; fall back cleanly to proportional daily shape from overview series
			let chartBars: CardSeriesBar[];
			let peakText: string | undefined;
			let avgText: string | undefined;
			if (channelSeriesData && channelSeriesData.series.n > 0) {
				const s = makeSeries(channelSeriesData);
				chartBars = s.bars;
				peakText = s.peakText;
				avgText = s.avgText;
			} else {
				const ratio = data.totals.revenue > 0 ? Math.max(0, picked.revenue) / data.totals.revenue : 0;
				const scaled = makeSeries(data);
				chartBars = scaled.bars.map((b) => ({
					label: b.label,
					value: Math.round(b.value * ratio),
					prev: Math.round((b.prev ?? 0) * ratio),
				}));
				const pIdx = chartBars.reduce((best, b, i) => (b.value > (chartBars[best]?.value ?? -Infinity) ? i : best), 0);
				const avg = chartBars.reduce((s, b) => s + b.value, 0) / Math.max(1, chartBars.length);
				const unit = data.series.step < 86400 ? 'hr' : data.series.step > 86400 ? 'wk' : 'day';
				peakText = chartBars[pIdx] && chartBars[pIdx]!.value > 0 ? `Est. peak ${chartBars[pIdx]!.label} · ${money(chartBars[pIdx]!.value)}` : undefined;
				avgText = avg > 0 ? `Avg ${money(avg)}/${unit}` : undefined;
			}

			const subline = [
				story.channel.detail,
				story.rpvLift && story.rpvLift >= 1.15 ? `${story.rpvLift}× site avg revenue/visitor` : undefined,
			]
				.filter(Boolean)
				.join(' · ');

			return {
				eyebrow,
				domainLabel: opts.domain,
				verifiedLabel,
				headline,
				plainHeadline: `${story.headline}.`,
				subline: subline || undefined,
				stats,
				visual: {
					kind: 'bars',
					bars: chartBars,
					formatY: (v) => money(v),
					peakText,
					avgText,
				},
				footerUrl,
				filename: `${slugify(opts.domain)}-${slugify(story.channel.name)}-${effectiveMode}-${opts.range}.png`,
				tweetText: `${story.headline} for ${opts.domain} (${story.rpvText}/visitor, ${story.sharePct.toFixed(1)}% of total).\n\nTracked with Grosslytics`,
			};
		}
	}

	// 2. AI SEARCH IMPACT
	if (opts.preset === 'ai') {
		const ai = summarizeAiSearch(data);
		if (ai) {
			const aiAmount = money(ai.revenue);
			const headline: HeadlineSegment[] = [
				{ text: 'AI search', emphasis: 'channel' },
				{ text: ' brought ' },
				{ text: aiAmount, emphasis: 'amount' },
				{ text: ` in ${noun} ${period}.` },
			];
			const totalRev = data.sources.reduce((s, x) => s + Math.max(0, x.revenue), 0);
			const rows: CardRankRow[] = ai.sources.slice(0, 5).map((s) => {
				const ch = describeChannel(s.key, s.cat);
				const share = totalRev > 0 ? (Math.max(0, s.revenue) / totalRev) * 100 : 0;
				return {
					name: ch.name,
					detail: ch.detail,
					value: Math.max(0, s.revenue),
					amountText: money(s.revenue),
					shareText: `${share.toFixed(1)}%`,
					rpvText: `${money(s.revenue / Math.max(1, s.visitors), 2)}/vis`,
					visitorsText: compactNum(s.visitors),
					isAi: true,
				};
			});
			const stats: CardStat[] = [
				{ label: 'AI REVENUE', value: aiAmount, accent: true },
				{ label: 'SHARE OF REVENUE', value: `${ai.revenueSharePct.toFixed(1)}%` },
				{ label: 'REV / VISITOR', value: money(ai.rpv, 2) },
				{ label: opts.showVisitors ? 'AI VISITORS / SALES' : 'AI SALES', value: opts.showVisitors ? `${compactNum(ai.visitors)} · ${intNum(ai.sales)}` : intNum(ai.sales) },
			];
			return {
				eyebrow,
				domainLabel: opts.domain,
				verifiedLabel,
				headline,
				plainHeadline: `AI search brought ${aiAmount} in ${noun} ${period}.`,
				subline: ai.rpvLift ? `${ai.revenueSharePct.toFixed(1)}% of revenue from ${ai.visitorSharePct.toFixed(1)}% of visitors · ${ai.rpvLift}× higher value per visitor` : undefined,
				stats,
				visual: {
					kind: 'ranks',
					rows,
					callout: {
						leftLabel: 'AI share of visitors',
						leftPct: ai.visitorSharePct,
						rightLabel: `AI share of ${noun}`,
						rightPct: ai.revenueSharePct,
					},
				},
				footerUrl,
				filename: `${slugify(opts.domain)}-ai-search-${effectiveMode}-${opts.range}.png`,
				tweetText: `AI search brought ${aiAmount} in ${noun} ${period} for ${opts.domain} — ${ai.revenueSharePct.toFixed(1)}% of revenue from ${ai.visitorSharePct.toFixed(1)}% of visitors.\n\nTracked with Grosslytics`,
			};
		}
	}

	// 3. TOP CHANNELS LEADERBOARD
	if (opts.preset === 'channels') {
		const totalRev = data.sources.reduce((s, x) => s + Math.max(0, x.revenue), 0);
		const ranked = [...data.sources].filter((s) => s.revenue > 0).sort((a, b) => b.revenue - a.revenue).slice(0, 5);
		const rows: CardRankRow[] = ranked.map((s) => {
			const ch = describeChannel(s.key, s.cat);
			const share = totalRev > 0 ? (Math.max(0, s.revenue) / totalRev) * 100 : 0;
			return {
				name: ch.name,
				detail: ch.detail,
				value: Math.max(0, s.revenue),
				amountText: money(s.revenue),
				shareText: `${share.toFixed(1)}%`,
				rpvText: `${money(s.revenue / Math.max(1, s.visitors), 2)}/vis`,
				visitorsText: compactNum(s.visitors),
				isAi: ch.isAi,
			};
		});
		const totalText = money(data.totals.revenue);
		const headline: HeadlineSegment[] = [
			{ text: 'Where ' },
			{ text: totalText, emphasis: 'amount' },
			{ text: ` in ${noun} came from ${period}.` },
		];
		const keepPct = keepRatePct(data.totals.gross, data.totals.revenue);
		const stats: CardStat[] = [
			{ label: effectiveMode === 'gross' ? 'GROSS REVENUE' : 'KEPT NET', value: totalText, accent: true },
			{ label: 'KEEP RATE', value: keepPct !== null ? `${keepPct.toFixed(1)}%` : '—' },
			{ label: 'SALES', value: intNum(data.totals.sales) },
			...(opts.showVisitors
				? [{ label: 'VISITORS', value: compactNum(data.totals.visitors) }]
				: [{ label: 'REV / VISITOR', value: money(data.totals.revenue / Math.max(1, data.totals.visitors), 2) }]),
		];
		return {
			eyebrow,
			domainLabel: opts.domain,
			verifiedLabel,
			headline,
			plainHeadline: `Where ${totalText} in ${noun} came from ${period}.`,
			subline: `${opts.domain} · Top revenue-attributed channels ranked by ${noun}`,
			stats,
			visual: { kind: 'ranks', rows },
			footerUrl,
			filename: `${slugify(opts.domain)}-top-channels-${effectiveMode}-${opts.range}.png`,
			tweetText: `Where ${totalText} in ${noun} came from ${period} for ${opts.domain}.\n\nTracked with Grosslytics`,
		};
	}

	// 4. FULL REVENUE LEDGER (OVERVIEW)
	const totalText = money(data.totals.revenue);
	const keepPct = keepRatePct(data.totals.gross, data.totals.revenue);
	const includeAdInBridge = effectiveMode === 'profit' && data.adSpendAvailable && data.totals.ad > 0;
	const bridgeFee = effectiveMode === 'gross' ? 0 : data.totals.fee;
	const bridgeAd = includeAdInBridge ? data.totals.ad : 0;
	const s = makeSeries(data);
	const headline: HeadlineSegment[] = [
		{ text: opts.domain, emphasis: 'channel' },
		{ text: effectiveMode === 'gross' ? ' generated ' : ' kept ' },
		{ text: totalText, emphasis: 'amount' },
		{ text: ` in ${noun} ${period}.` },
	];
	const stats: CardStat[] = [
		{ label: effectiveMode === 'gross' ? 'GROSS' : includeAdInBridge ? 'NET PROFIT' : 'NET KEPT', value: totalText, accent: true },
		{ label: 'KEEP RATE', value: keepPct !== null ? `${keepPct.toFixed(1)}%` : '—' },
		{ label: 'SALES', value: intNum(data.totals.sales) },
		...(opts.showVisitors
			? [{ label: 'VISITORS / RPV', value: `${compactNum(data.totals.visitors)} · ${money(data.totals.revenue / Math.max(1, data.totals.visitors), 2)}` }]
			: [{ label: 'REV / VISITOR', value: money(data.totals.revenue / Math.max(1, data.totals.visitors), 2) }]),
	];
	return {
		eyebrow,
		domainLabel: opts.domain,
		verifiedLabel,
		headline,
		plainHeadline: `${opts.domain} kept ${totalText} in ${noun} ${period}.`,
		subline:
			data.totals.gross > 0 && effectiveMode !== 'gross'
				? `Gross ${money(data.totals.gross)} − Fees ${money(bridgeFee)}${bridgeAd > 0 ? ` − Ad spend ${money(bridgeAd)}` : ''}`
				: undefined,
		stats,
		visual: {
			kind: 'bars',
			bars: s.bars,
			formatY: (v) => money(v),
			peakText: s.peakText,
			avgText: s.avgText,
			bridge:
				data.totals.gross > 0 && effectiveMode !== 'gross'
					? {
							gross: data.totals.gross,
							fee: bridgeFee,
							ad: bridgeAd,
							kept: data.totals.revenue,
							keepPct,
							grossText: money(data.totals.gross),
							feeText: money(bridgeFee),
							adText: money(bridgeAd),
							keptText: money(data.totals.revenue),
						}
					: undefined,
		},
		footerUrl,
		filename: `${slugify(opts.domain)}-ledger-${effectiveMode}-${opts.range}.png`,
		tweetText: `${opts.domain} kept ${totalText} in ${noun} ${period}${keepPct !== null ? ` (${keepPct.toFixed(1)}% of gross)` : ''}.\n\nTracked with Grosslytics`,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// High-DPI Editorial Ledger Canvas 2D Renderer (zero external image tainting)
// ─────────────────────────────────────────────────────────────────────────────

const PALETTE = {
	light: {
		outer: '#F2EDE4',
		sheet: '#FDFBF7',
		band: '#F4EFE6',
		ink: '#1A1613',
		ink2: '#565048',
		ink3: '#746D64',
		line: 'rgba(26, 22, 19, 0.12)',
		lineStrong: 'rgba(26, 22, 19, 0.24)',
		accent: '#80600F',
		accentSoft: 'rgba(128, 96, 15, 0.12)',
		grossBar: 'rgba(26, 22, 19, 0.13)',
		fee: '#C45718',
		pillBg: '#F3EAD4',
	},
	dark: {
		outer: '#110F0D',
		sheet: '#1B1815',
		band: '#24201C',
		ink: '#F3EFE9',
		ink2: '#B8B1A6',
		ink3: '#8D867C',
		line: 'rgba(243, 239, 233, 0.11)',
		lineStrong: 'rgba(243, 239, 233, 0.22)',
		accent: '#E6C568',
		accentSoft: 'rgba(230, 197, 104, 0.16)',
		grossBar: 'rgba(243, 239, 233, 0.12)',
		fee: '#E58D47',
		pillBg: 'rgba(230, 197, 104, 0.18)',
	},
} as const;

const SERIF = '"Newsreader Variable", Georgia, serif';
const SANS = '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, sans-serif';
const MONO = '"IBM Plex Mono", ui-monospace, monospace';

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
	const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
	ctx.beginPath();
	ctx.moveTo(x + radius, y);
	ctx.arcTo(x + w, y, x + w, y + h, radius);
	ctx.arcTo(x + w, y + h, x, y + h, radius);
	ctx.arcTo(x, y + h, x, y, radius);
	ctx.arcTo(x, y, x + w, y, radius);
	ctx.closePath();
}

function topRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
	if (h <= 0) return;
	const radius = Math.min(r, w / 2, h);
	ctx.beginPath();
	ctx.moveTo(x, y + h);
	ctx.lineTo(x, y + radius);
	ctx.quadraticCurveTo(x, y, x + radius, y);
	ctx.lineTo(x + w - radius, y);
	ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
	ctx.lineTo(x + w, y + h);
	ctx.closePath();
}

function niceCeil(v: number): number {
	if (v <= 0) return 1;
	const mag = 10 ** Math.floor(Math.log10(v));
	return [1, 2, 4, 5, 8, 10].map((m) => m * mag).find((x) => x >= v) ?? 10 * mag;
}

interface WordToken {
	text: string;
	font: string;
	color: string;
}

function drawRichHeadline(
	ctx: CanvasRenderingContext2D,
	segments: HeadlineSegment[],
	x: number,
	y: number,
	maxWidth: number,
	size: number,
	lineHeight: number,
	palette: (typeof PALETTE)['light'] | (typeof PALETTE)['dark'],
): number {
	const tokens: WordToken[] = [];
	for (const seg of segments) {
		const font =
			seg.emphasis === 'amount'
				? `italic 600 ${size}px ${SERIF}`
				: seg.emphasis === 'channel'
					? `600 ${size}px ${SERIF}`
					: `400 ${size}px ${SERIF}`;
		const color = seg.emphasis === 'amount' ? palette.accent : palette.ink;
		const parts = seg.text.split(/(\s+)/).filter(Boolean);
		for (const p of parts) tokens.push({ text: p, font, color });
	}

	const lines: WordToken[][] = [[]];
	let curWidth = 0;
	for (const tok of tokens) {
		ctx.font = tok.font;
		const w = ctx.measureText(tok.text).width;
		const isSpace = /^\s+$/.test(tok.text);
		if (lines.at(-1)!.length === 0 && isSpace) continue;
		if (curWidth + w > maxWidth && lines.at(-1)!.length > 0 && !isSpace) {
			lines.push([tok]);
			curWidth = w;
		} else {
			lines.at(-1)!.push(tok);
			curWidth += w;
		}
	}

	let curY = y;
	for (const line of lines.slice(0, 3)) {
		let curX = x;
		for (const tok of line) {
			ctx.font = tok.font;
			ctx.fillStyle = tok.color;
			ctx.fillText(tok.text, curX, curY);
			curX += ctx.measureText(tok.text).width;
		}
		curY += lineHeight;
	}
	return curY;
}

export function cardDimensions(format: ShareCardFormat): { width: number; height: number } {
	return format === 'wide' ? { width: 1200, height: 675 } : { width: 1080, height: 810 };
}

/** Draws the complete Editorial Financial Ledger attribution card at 2× Retina resolution onto a canvas. */
export function renderShareCardCanvas(canvas: HTMLCanvasElement, model: ShareCardModel, theme: ShareCardTheme, format: ShareCardFormat) {
	const { width: W, height: H } = cardDimensions(format);
	const dpr = 2;
	canvas.width = W * dpr;
	canvas.height = H * dpr;

	const ctx = canvas.getContext('2d');
	if (!ctx) return;
	ctx.save();
	ctx.scale(dpr, dpr);
	ctx.textBaseline = 'alphabetic';

	const p = PALETTE[theme];

	// Outer paper / carbon mat
	ctx.fillStyle = p.outer;
	ctx.fillRect(0, 0, W, H);

	// Subtle architectural corner ticks on the outer mat
	const pad = format === 'wide' ? 32 : 34;
	const sx = pad;
	const sy = pad;
	const sw = W - pad * 2;
	const sh = H - pad * 2;

	// Main ledger sheet
	roundRect(ctx, sx, sy, sw, sh, 16);
	ctx.fillStyle = p.sheet;
	ctx.fill();
	ctx.strokeStyle = p.lineStrong;
	ctx.lineWidth = 1;
	ctx.stroke();

	// Subtle top brass ledger stripe (3px inside top edge)
	ctx.save();
	roundRect(ctx, sx, sy, sw, sh, 16);
	ctx.clip();
	ctx.fillStyle = p.accent;
	ctx.fillRect(sx, sy, sw, 4);
	ctx.restore();

	const ix = sx + 48;
	const iw = sw - 96;

	// 1. Top verification masthead row
	const topY = sy + 46;
	ctx.fillStyle = p.accent;
	ctx.beginPath();
	ctx.arc(ix + 4, topY - 4, 4, 0, Math.PI * 2);
	ctx.fill();

	ctx.font = `500 12.5px ${MONO}`;
	ctx.fillStyle = p.ink3;
	ctx.fillText(model.eyebrow, ix + 16, topY);

	// Right-aligned domain stamp pill
	ctx.font = `500 13px ${MONO}`;
	const domW = ctx.measureText(model.domainLabel).width + 24;
	const domX = ix + iw - domW;
	roundRect(ctx, domX, topY - 18, domW, 26, 7);
	ctx.fillStyle = p.band;
	ctx.fill();
	ctx.strokeStyle = p.line;
	ctx.lineWidth = 1;
	ctx.stroke();
	ctx.fillStyle = p.ink;
	ctx.fillText(model.domainLabel, domX + 12, topY - 1);

	// Hairline below masthead
	ctx.strokeStyle = p.line;
	ctx.beginPath();
	ctx.moveTo(ix, topY + 18);
	ctx.lineTo(ix + iw, topY + 18);
	ctx.stroke();

	// 2. Editorial Headline
	const headlineSize = format === 'wide' ? 44 : 46;
	const headlineLH = format === 'wide' ? 52 : 55;
	const afterHeadlineY = drawRichHeadline(ctx, model.headline, ix, topY + 72, iw, headlineSize, headlineLH, p);

	let cursorY = afterHeadlineY - 6;
	if (model.subline) {
		ctx.font = `400 16px ${SANS}`;
		ctx.fillStyle = p.ink2;
		ctx.fillText(model.subline, ix, cursorY + 10);
		cursorY += 32;
	} else {
		cursorY += 12;
	}

	// 3. Compact 4-cell tabular stat strip
	const stripY = cursorY + 6;
	const stripH = 66;
	roundRect(ctx, ix, stripY, iw, stripH, 10);
	ctx.fillStyle = p.band;
	ctx.fill();
	ctx.strokeStyle = p.line;
	ctx.lineWidth = 1;
	ctx.stroke();

	const colW = iw / model.stats.length;
	model.stats.forEach((st, idx) => {
		const cx = ix + idx * colW;
		if (idx > 0) {
			ctx.strokeStyle = p.line;
			ctx.beginPath();
			ctx.moveTo(cx, stripY + 12);
			ctx.lineTo(cx, stripY + stripH - 12);
			ctx.stroke();
		}
		ctx.font = `500 10.5px ${MONO}`;
		ctx.fillStyle = p.ink3;
		ctx.fillText(st.label, cx + 18, stripY + 24);

		ctx.font = `600 22px ${SANS}`;
		ctx.fillStyle = st.accent ? p.accent : p.ink;
		ctx.fillText(st.value, cx + 18, stripY + 51);
	});

	// 4. Visual body (Bar chart OR Ranked channels)
	const footerY = sy + sh - 54;
	const bodyTop = stripY + stripH + 26;
	const bodyBottom = footerY - 24;
	const bodyH = Math.max(120, bodyBottom - bodyTop);

	if (model.visual.kind === 'bars') {
		const hasBridge = !!model.visual.bridge;
		const bridgeH = hasBridge ? 42 : 0;
		const chartTop = bodyTop + 18;
		const chartBottom = bodyBottom - bridgeH - 26;
		const chartH = Math.max(80, chartBottom - chartTop);
		const axisLeft = ix + 68;
		const chartW = iw - 74;

		const bars = model.visual.bars;
		const peakVal = Math.max(0, ...bars.map((b) => Math.max(b.value, (b.prev ?? 0) * 0.9)));
		const ceil = peakVal > 0 ? niceCeil(peakVal) : 1;
		const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * ceil);
		const yPos = (v: number) => chartTop + ((ceil - v) / ceil) * chartH;

		// Top summary caption (Avg + Peak)
		ctx.font = `500 11.5px ${MONO}`;
		ctx.fillStyle = p.ink3;
		const metaLeft = [model.visual.avgText, model.visual.peakText].filter(Boolean).join('  ·  ');
		if (metaLeft) ctx.fillText(metaLeft, axisLeft, bodyTop + 4);

		// Horizontal ledger gridlines
		for (const t of yTicks) {
			const yy = yPos(t);
			ctx.save();
			ctx.strokeStyle = t === 0 ? p.lineStrong : p.line;
			ctx.lineWidth = t === 0 ? 1.25 : 1;
			if (t > 0) ctx.setLineDash([3, 5]);
			ctx.beginPath();
			ctx.moveTo(axisLeft, yy);
			ctx.lineTo(ix + iw, yy);
			ctx.stroke();
			ctx.restore();

			ctx.font = `400 11.5px ${MONO}`;
			ctx.fillStyle = p.ink3;
			ctx.textAlign = 'right';
			ctx.fillText(model.visual.formatY(t), axisLeft - 12, yy + 4);
			ctx.textAlign = 'left';
		}

		// Bars
		const n = Math.max(1, bars.length);
		const step = chartW / n;
		const barW = Math.max(4, Math.min(26, step * 0.56));
		const ghostW = Math.min(step * 0.86, barW + Math.max(3, barW * 0.45));
		const peakIdx = bars.reduce((best, b, i) => (b.value > (bars[best]?.value ?? -Infinity) ? i : best), 0);

		bars.forEach((b, i) => {
			const cx = axisLeft + step * (i + 0.5);
			const base = yPos(0);
			// Previous subtle ghost bar
			if (b.prev && b.prev > 0) {
				const ph = base - yPos(b.prev);
				topRoundedRect(ctx, cx - ghostW / 2, yPos(b.prev), ghostW, ph, 2.5);
				ctx.fillStyle = p.grossBar;
				ctx.fill();
			}
			// Brass active bar
			if (b.value > 0) {
				const bh = base - yPos(b.value);
				topRoundedRect(ctx, cx - barW / 2, yPos(b.value), barW, bh, 3);
				ctx.fillStyle = p.accent;
				ctx.fill();
				if (i === peakIdx) {
					ctx.fillStyle = p.ink;
					ctx.globalAlpha = 0.3;
					ctx.fillRect(cx - barW / 2, yPos(b.value), barW, 3);
					ctx.globalAlpha = 1;
				}
			}
		});

		// X-axis date ticks (evenly spaced)
		const every = Math.max(1, Math.ceil(n / 7));
		ctx.font = `400 11.5px ${MONO}`;
		ctx.fillStyle = p.ink3;
		ctx.textAlign = 'center';
		bars.forEach((b, i) => {
			if (i % every === 0 || i === n - 1) {
				const cx = axisLeft + step * (i + 0.5);
				if (i === n - 1 && n - 1 - Math.floor((n - 1) / every) * every < every * 0.45 && i !== 0) return;
				ctx.fillText(b.label, cx, chartBottom + 18);
			}
		});
		ctx.textAlign = 'left';

		// Compact Gross → Fees → Net strip for Overview preset
		if (model.visual.bridge) {
			const br = model.visual.bridge;
			const by = bodyBottom - 26;
			const total = Math.max(1, br.gross);
			const keptW = Math.max(0, Math.min(1, br.kept / total)) * iw;
			const feeW = Math.max(0, Math.min(1, br.fee / total)) * iw;
			const adW = Math.max(0, Math.min(1, br.ad / total)) * iw;

			roundRect(ctx, ix, by, iw, 10, 5);
			ctx.fillStyle = p.band;
			ctx.fill();

			ctx.save();
			roundRect(ctx, ix, by, iw, 10, 5);
			ctx.clip();
			ctx.fillStyle = p.accent;
			ctx.fillRect(ix, by, keptW, 10);
			ctx.fillStyle = p.fee;
			ctx.fillRect(ix + keptW, by, feeW, 10);
			if (adW > 0) {
				ctx.globalAlpha = 0.65;
				ctx.fillRect(ix + keptW + feeW, by, adW, 10);
				ctx.globalAlpha = 1;
			}
			ctx.restore();

			ctx.font = `500 11.5px ${MONO}`;
			ctx.fillStyle = p.ink2;
			const legend = `KEPT ${br.keptText}${br.keepPct !== null ? ` (${br.keepPct.toFixed(1)}%)` : ''}   ·   FEES −${br.feeText}${br.ad > 0 ? `   ·   AD SPEND −${br.adText}` : ''}`;
			ctx.fillText(legend, ix, by + 26);
		}
	} else {
		// Ranked horizontal ledger rows (Top Channels or AI Search Impact)
		const rows = model.visual.rows;
		const callout = model.visual.callout;
		const calloutH = callout ? 62 : 0;
		const listTop = bodyTop + (callout ? calloutH + 14 : 6);
		const availH = Math.max(100, bodyBottom - listTop);
		const rowH = Math.min(54, availH / Math.max(1, rows.length));
		const maxVal = Math.max(1, ...rows.map((r) => r.value));

		if (callout) {
			roundRect(ctx, ix, bodyTop, iw, calloutH, 10);
			ctx.fillStyle = p.accentSoft;
			ctx.fill();
			ctx.strokeStyle = p.line;
			ctx.lineWidth = 1;
			ctx.stroke();

			const half = iw / 2;
			const drawBar = (ox: number, label: string, pct: number, accent: boolean) => {
				ctx.font = `500 11px ${MONO}`;
				ctx.fillStyle = p.ink2;
				ctx.fillText(label.toUpperCase(), ox + 18, bodyTop + 22);
				ctx.font = `600 16px ${SANS}`;
				ctx.fillStyle = accent ? p.accent : p.ink;
				ctx.textAlign = 'right';
				ctx.fillText(`${pct.toFixed(1)}%`, ox + half - 18, bodyTop + 23);
				ctx.textAlign = 'left';

				const trackW = half - 36;
				roundRect(ctx, ox + 18, bodyTop + 34, trackW, 10, 4);
				ctx.fillStyle = p.sheet;
				ctx.fill();
				const fillW = Math.max(8, (Math.min(100, pct) / 100) * trackW);
				roundRect(ctx, ox + 18, bodyTop + 34, fillW, 10, 4);
				ctx.fillStyle = accent ? p.accent : p.ink3;
				ctx.fill();
			};
			drawBar(ix, callout.leftLabel, callout.leftPct, false);
			drawBar(ix + half, callout.rightLabel, callout.rightPct, true);
		}

		rows.forEach((r, idx) => {
			const ry = listTop + idx * rowH;
			const bh = rowH - 8;
			const barFillW = Math.max(24, (r.value / maxVal) * (iw * 0.62));

			// Background track fill
			roundRect(ctx, ix, ry, barFillW, bh, 7);
			ctx.fillStyle = idx === 0 || r.isAi ? p.accentSoft : p.grossBar;
			ctx.fill();

			// Crisp 3px brass leading edge on revenue bars
			ctx.fillStyle = idx === 0 || r.isAi ? p.accent : p.ink3;
			ctx.fillRect(ix, ry + 4, 3, bh - 8);

			const textY = ry + bh / 2 + 5;
			ctx.font = `600 16px ${SANS}`;
			ctx.fillStyle = p.ink;
			ctx.fillText(r.name, ix + 16, textY);

			const nameW = ctx.measureText(r.name).width;
			if (r.isAi) {
				const bx = ix + 16 + nameW + 10;
				roundRect(ctx, bx, textY - 14, 30, 18, 4);
				ctx.fillStyle = p.pillBg;
				ctx.fill();
				ctx.font = `600 10.5px ${MONO}`;
				ctx.fillStyle = p.accent;
				ctx.fillText('AI', bx + 8, textY - 1);
			} else if (r.detail) {
				ctx.font = `400 12.5px ${MONO}`;
				ctx.fillStyle = p.ink3;
				ctx.fillText(r.detail, ix + 16 + nameW + 10, textY - 1);
			}

			// Right-aligned tabular figures: RPV · Share · Revenue
			ctx.textAlign = 'right';
			ctx.font = `600 17px ${SANS}`;
			ctx.fillStyle = p.ink;
			ctx.fillText(r.amountText, ix + iw - 4, textY);

			ctx.font = `500 12.5px ${MONO}`;
			ctx.fillStyle = p.accent;
			ctx.fillText(r.shareText, ix + iw - 118, textY - 1);

			ctx.font = `400 12.5px ${MONO}`;
			ctx.fillStyle = p.ink2;
			ctx.fillText(r.rpvText, ix + iw - 196, textY - 1);
			ctx.textAlign = 'left';
		});
	}

	// 5. Subtle Grosslytics signature ledger footer
	ctx.strokeStyle = p.line;
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.moveTo(ix, footerY);
	ctx.lineTo(ix + iw, footerY);
	ctx.stroke();

	const markY = footerY + 18;
	// Two-bar Grosslytics mark (muted gross bar over brass net bar)
	roundRect(ctx, ix, markY, 18, 5, 1.8);
	ctx.fillStyle = p.ink;
	ctx.globalAlpha = 0.28;
	ctx.fill();
	ctx.globalAlpha = 1;

	roundRect(ctx, ix, markY + 7.5, 12.5, 5, 1.8);
	ctx.fillStyle = p.accent;
	ctx.fill();

	ctx.font = `600 17px ${SERIF}`;
	ctx.fillStyle = p.ink;
	ctx.fillText('Grosslytics', ix + 26, markY + 11);

	ctx.font = `400 12.5px ${SANS}`;
	ctx.fillStyle = p.ink3;
	ctx.fillText('·  Gross is vanity. Net is what you keep.', ix + 116, markY + 10);

	ctx.textAlign = 'right';
	ctx.font = `500 12.5px ${MONO}`;
	ctx.fillStyle = p.ink2;
	ctx.fillText(model.footerUrl, ix + iw, markY + 10);
	ctx.textAlign = 'left';

	ctx.restore();
}
