import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MainChart, Milestones, ProfitBridge } from './charts';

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
