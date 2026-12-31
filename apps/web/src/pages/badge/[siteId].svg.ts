import type { APIRoute } from 'astro';
import { readPublicRevenue } from '@grosslytics/shared/dashboard';
import { formatMoney } from '@grosslytics/shared/money';
import { buildDemo } from '../../components/dashboard/demo';

export const prerender = false;

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Rounded monthly net revenue from the site's public page, if published. */
async function reportedNet(api: string, domain: string): Promise<string | null> {
	if (domain.toLowerCase() === 'demo') {
		const d = buildDemo('30d', 'first', 'net', []);
		return formatMoney(d.totals.revenue, d.currency);
	}
	if (domain.length > 253 || !DOMAIN_RE.test(domain)) return null;
	try {
		const res = await fetch(`${api}/api/share/${encodeURIComponent(domain)}`, { signal: AbortSignal.timeout(3000) });
		if (!res.ok) return null;
		const d = readPublicRevenue(await res.json());
		return d && d.netRevenue !== null ? formatMoney(d.netRevenue, d.currency) : null;
	} catch {
		return null;
	}
}

export const GET: APIRoute = async ({ params, url }) => {
	const siteId = params.siteId || 'demo';
	const isDemo = siteId.toLowerCase() === 'demo';
	const dark = url.searchParams.get('theme') === 'dark';
	const api = import.meta.env.PUBLIC_API_URL || (import.meta.env.DEV ? 'http://localhost:8787' : url.origin);
	const amount = await reportedNet(api, siteId);
	const label = amount ? (isDemo ? 'Sample net · 30d' : 'Owner-reported monthly net · approx.') : 'No public revenue';
	const displayedAmount = amount ?? '—';

	const colors = dark
		? { bg: '#1b1815', border: '#38322c', gross: '#f3efe9', net: '#e6c568', label: '#b8b1a6', value: '#f3efe9', dot: '#e6c568' }
		: { bg: '#fdfbf7', border: '#d9d2c7', gross: '#1a1613', net: '#80600f', label: '#59534b', value: '#1a1613', dot: '#80600f' };

	// Single text run so label and amount never collide in any system font; width generously estimated at 12px.
	const w = Math.ceil(36 + label.length * 6.0 + 10 + displayedAmount.length * 7.2 + 16);

	const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="32" viewBox="0 0 ${w} 32" role="img" aria-label="${label} ${displayedAmount}">
  <rect x="0.5" y="0.5" width="${w - 1}" height="31" rx="8" fill="${colors.bg}" stroke="${colors.border}"/>
  <rect x="11" y="10.5" width="13" height="4" rx="1.4" fill="${colors.gross}" opacity="0.24"/>
  <rect x="11" y="17" width="8.5" height="4" rx="1.4" fill="${colors.net}"/>
  <text x="32" y="20" fill="${colors.label}" font-family="'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" font-size="11.5" font-weight="500">${label}<tspan dx="9" fill="${colors.value}" font-weight="600">${displayedAmount}</tspan></text>
</svg>
`.trim();

	return new Response(svg, {
		status: 200,
		headers: {
			'Content-Type': 'image/svg+xml',
			'Content-Security-Policy': "default-src 'none'; script-src 'none'; sandbox",
			'X-Content-Type-Options': 'nosniff',
			'Cache-Control': 'no-store',
		},
	});
};
