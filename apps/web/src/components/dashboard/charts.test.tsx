import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MainChart, Milestones, ProfitBridge } from './charts';
import { JourneyDrawer, LiveFeed } from './live';
import { projectGeo, WORLD_LAND_PATH } from './world-map-data';
import { BarList, CurrencyContext, Delta } from './ui';

test('independent purchase milestones handle empty and untracked-buyer counts without false drop-offs', () => {
	for (const counts of [
		[0, 0, 0, 0],
		[0, 0, 0, 3],
		[5, 2, 4, 3],
	]) {
		const html = renderToStaticMarkup(
			<Milestones
				steps={counts.map((count, i) => ({
					label: ['Visited', 'Pricing', 'Goal', 'Paid'][i] ?? '',
					count,
				}))}
			/>,
		);
		expect(html).not.toMatch(/NaN|Infinity|drop from|% drop/);
		expect(html).toContain('Paid');
		if (counts.every((value) => value === 0)) expect(html).not.toContain('width:1%');
	}
	const seq = renderToStaticMarkup(
		<Milestones steps={[{ label: 'Visited', count: 100 }, { label: 'Viewed /plans', count: 50 }, { label: 'Paid', count: 10 }]} />,
	);
	expect(seq).toContain('50%');
	expect(seq).toContain('20%');
});

test('MainChart renders subtle Grosslytics ledger footer and ProfitBridge shows keep rate', () => {
	const chartHtml = renderToStaticMarkup(
		<MainChart
			points={[{ label: 'Mar 1', value: 12000 }, { label: 'Mar 2', value: 24000 }]}
			color="var(--net)"
			format={(v) => `$${Math.round(v / 100)}`}
			showPrev={false}
			summary="Avg $180/day"
			stamp="NET AFTER FEES · FIRST TOUCH"
			shareDomain="acme.io"
		/>,
	);
	expect(chartHtml).toContain('Avg $180/day');
	expect(chartHtml).toContain('grosslytics.com/share/acme.io');
	expect(chartHtml).toContain('NET AFTER FEES');

	const bridgeHtml = renderToStaticMarkup(<ProfitBridge gross={200000} fee={6000} ad={24000} />);
	expect(bridgeHtml).toContain('85.0%');
	expect(bridgeHtml).toContain('MER 8.33×');
});

test('JourneyDrawer deducts partial and full refunds from You kept', () => {
	const base = {
		id: 'p1', currency: 'USD', email: 'a***@b.io', plan: 'Pro', gross: 10000, fee: 320,
		charged: 10000, gateway: 'stripe', country: 'US', city: 'Austin', at: 1_700_000_000,
		first: 'google.com', last: 'google.com', hours: 1, renewal: false,
	};
	const partialHtml = renderToStaticMarkup(
		<CurrencyContext.Provider value="USD">
			<JourneyDrawer sale={{ ...base, refund: 4000, revenueAfterRefunds: 6000, refunded: false }} onClose={() => {}} loadJourney={async () => []} />
		</CurrencyContext.Provider>,
	);
	expect(partialHtml).toContain('Partial refund');
	expect(partialHtml).toContain('$56.80');
	expect(partialHtml).not.toContain('$96.80');

	const fullHtml = renderToStaticMarkup(
		<CurrencyContext.Provider value="USD">
			<JourneyDrawer sale={{ ...base, refund: 10000, revenueAfterRefunds: 0, refunded: true }} onClose={() => {}} loadJourney={async () => []} />
		</CurrencyContext.Provider>,
	);
	expect(fullHtml).toContain('Refunded');
	expect(fullHtml).toContain('-$3.20');
	expect(fullHtml).not.toContain('$96.80');
});

test('LiveFeed renders Natural Earth vector world map with accurately projected pins', () => {
	const mumbai = projectGeo(19.08, 72.88);
	expect(mumbai.x).toBeCloseTo(252.88, 1);
	expect(mumbai.y).toBeGreaterThan(68);
	expect(mumbai.y).toBeLessThan(73);
	expect(WORLD_LAND_PATH.length).toBeGreaterThan(2000);

	const html = renderToStaticMarkup(
		<CurrencyContext.Provider value="USD">
			<LiveFeed entries={[{ id: '1', cc: 'IN', city: 'Mumbai', page: '/pricing', src: 'chatgpt.com', label: 'chatgpt.com', at: 1_700_000_000, lat: 19.08, lon: 72.88, intentTier: 'hot' }]} hot={1} />
		</CurrencyContext.Provider>,
	);
	expect(html).toContain('Live visitor map');
	expect(html).toContain('Mumbai, IN: 1 visit');
	expect(html).toContain('1 active');
});

test('a filter fades other rows only in the list it applies to', () => {
	const list = (onPick?: () => void) => renderToStaticMarkup(
		<BarList rows={[{ key: 'US', label: 'United States', visitors: 2, revenue: 200 }, { key: 'GB', label: 'United Kingdom', visitors: 1, revenue: 100 }]}
			revenueLabel="Net" sortBy="revenue" onSort={() => {}} onPick={onPick} active="US" />,
	);
	expect(list(() => {}).match(/opacity-40/g)).toHaveLength(1);
	expect(list()).not.toContain('opacity-40');
});

test('Delta points up when a loss becomes a profit, and down when a loss grows', () => {
	const text = (now: number, before: number) => renderToStaticMarkup(<Delta now={now} before={before} />).replace(/<[^>]+>/g, '');
	expect(text(100, -50)).toBe('300.0%up vs previous period');
	expect(text(-100, -50)).toBe('100.0%down vs previous period');
	expect(text(50, 100)).toBe('50.0%down vs previous period');
});

test('a visitors-only list shows no revenue and ranks by visitors', () => {
	const html = renderToStaticMarkup(
		<BarList rows={[{ key: '/a', label: '/a', visitors: 1, revenue: 0 }, { key: '/b', label: '/b', visitors: 5, revenue: 0 }]}
			revenueLabel="Net" sortBy="revenue" onSort={() => {}} visitorsOnly />,
	);
	expect(html).not.toContain('$');
	expect(html).not.toContain('Net');
	expect(html.indexOf('/b')).toBeLessThan(html.indexOf('/a'));
});
