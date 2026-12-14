import { expect, test } from 'bun:test';
import { buildDemo } from './demo';
import {
	buildChannelStory,
	buildShareUrl,
	describeChannel,
	keepRatePct,
	pickDefaultSpotlight,
	summarizeAiSearch,
} from './attribution-story';
import { buildShareCardModel } from './share-card-render';

test('describeChannel normalizes AI search and in-app sources for editorial headlines', () => {
	expect(describeChannel('chatgpt.com (AI)', 'AI search')).toMatchObject({ name: 'ChatGPT', isAi: true });
	expect(describeChannel('perplexity.ai (AI)', 'AI search')).toMatchObject({ name: 'Perplexity', isAi: true });
	expect(describeChannel('x.com (in-app)', 'Social')).toMatchObject({ name: 'X', isAi: false });
	expect(describeChannel('news.ycombinator.com', 'Referral')).toMatchObject({ name: 'Hacker News', isAi: false });
});

test('pickDefaultSpotlight highlights qualifying AI search channels and honors explicit source filter', () => {
	const demo = buildDemo('30d', 'first', 'net', []);
	const defaultPick = pickDefaultSpotlight(demo);
	expect(defaultPick?.key).toBe('chatgpt.com (AI)');

	const filteredPick = pickDefaultSpotlight(demo, 'x.com (in-app)');
	expect(filteredPick?.key).toBe('x.com (in-app)');
});

test('buildShareCardModel produces founder-ready headlines, stats, privacy toggle, and AI summary', () => {
	const demo = buildDemo('30d', 'first', 'net', []);
	const chatgptSeries = buildDemo('30d', 'first', 'net', [{ dim: 'source', value: 'chatgpt.com (AI)' }]);

	const channelCard = buildShareCardModel(
		demo,
		{
			domain: 'acme.io',
			isSample: true,
			isPublicPage: true,
			preset: 'channel',
			theme: 'light',
			format: 'wide',
			range: '30d',
			model: 'first',
			mode: 'net',
			sourceKey: 'chatgpt.com (AI)',
			showVisitors: true,
		},
		chatgptSeries,
	);
	expect(channelCard.plainHeadline).toMatch(/^ChatGPT brought \$[\d,]+ in net revenue this month\.$/);
	expect(channelCard.visual.kind).toBe('bars');
	if (channelCard.visual.kind === 'bars') {
		expect(channelCard.visual.bars.length).toBe(30);
	}
	expect(channelCard.stats.some((s) => s.label === 'VISITORS / SALES')).toBe(true);
	expect(channelCard.footerUrl).toBe('grosslytics.com/share/demo');

	const hiddenVisitorsCard = buildShareCardModel(demo, {
		domain: 'acme.io',
		isSample: false,
		isPublicPage: true,
		preset: 'channel',
		theme: 'dark',
		format: 'feed',
		range: '30d',
		model: 'first',
		mode: 'profit',
		sourceKey: 'x.com (in-app)',
		showVisitors: false,
	});
	expect(hiddenVisitorsCard.stats.some((s) => s.label === 'SALES')).toBe(true);
	expect(hiddenVisitorsCard.stats.some((s) => s.label.includes('VISITORS'))).toBe(false);
	expect(hiddenVisitorsCard.footerUrl).toBe('grosslytics.com/share/acme.io');

	const aiCard = buildShareCardModel(demo, {
		domain: 'acme.io',
		isSample: true,
		preset: 'ai',
		theme: 'light',
		format: 'wide',
		range: '30d',
		model: 'first',
		mode: 'net',
		showVisitors: true,
	});
	expect(aiCard.plainHeadline).toContain('AI search brought');
	expect(aiCard.visual.kind).toBe('ranks');
	if (aiCard.visual.kind === 'ranks') {
		expect(aiCard.visual.rows.length).toBeGreaterThanOrEqual(2);
		expect(aiCard.visual.callout?.rightPct).toBeGreaterThan(aiCard.visual.callout?.leftPct ?? 0);
	}

	const channelsCard = buildShareCardModel(demo, {
		domain: 'acme.io',
		preset: 'channels',
		theme: 'light',
		format: 'wide',
		range: '30d',
		model: 'first',
		mode: 'net',
		showVisitors: true,
	});
	expect(channelsCard.visual.kind).toBe('ranks');

	const overviewNetCard = buildShareCardModel(demo, {
		domain: 'acme.io',
		preset: 'overview',
		theme: 'dark',
		format: 'wide',
		range: '30d',
		model: 'first',
		mode: 'net',
		showVisitors: true,
	});
	expect(overviewNetCard.visual.kind).toBe('bars');
	if (overviewNetCard.visual.kind === 'bars') {
		expect(overviewNetCard.visual.bridge?.ad).toBe(0);
		expect(overviewNetCard.subline).not.toContain('Ad spend');
	}

	const demoProfit = buildDemo('30d', 'first', 'profit', []);
	const overviewProfitCard = buildShareCardModel(demoProfit, {
		domain: 'acme.io',
		preset: 'overview',
		theme: 'dark',
		format: 'wide',
		range: '30d',
		model: 'first',
		mode: 'profit',
		showVisitors: true,
	});
	expect(overviewProfitCard.visual.kind).toBe('bars');
	if (overviewProfitCard.visual.kind === 'bars') {
		expect(overviewProfitCard.visual.bridge?.ad).toBeGreaterThan(0);
		expect(overviewProfitCard.visual.bridge?.keepPct).toBe(keepRatePct(demoProfit.totals.gross, demoProfit.totals.revenue));
		expect(overviewProfitCard.subline).toContain('Ad spend');
	}
});

test('buildShareUrl omits default params and encodes source filters cleanly', () => {
	expect(
		buildShareUrl({ origin: 'https://grosslytics.com', domain: 'acme.io', range: '30d', model: 'first', mode: 'net' }),
	).toBe('https://grosslytics.com/share/acme.io');

	expect(
		buildShareUrl({
			origin: 'https://grosslytics.com',
			domain: 'acme.io',
			range: '90d',
			model: 'linear',
			mode: 'profit',
			source: 'chatgpt.com (AI)',
		}),
	).toBe('https://grosslytics.com/share/acme.io?range=90d&model=linear&mode=profit&source=chatgpt.com+%28AI%29');

	const demo = buildDemo('30d', 'first', 'net', []);
	const ai = summarizeAiSearch(demo);
	expect(ai?.sources.length).toBe(2);
	const story = buildChannelStory(demo, ai!.sources[0]!, '30d', 'net');
	expect(story.sharePct).toBeGreaterThan(10);
});
