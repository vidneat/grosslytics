import { Hono } from 'hono';
import type { PublicRevenue } from '@grosslytics/shared/dashboard';
import { minorFxRates, reportingCurrency } from '@grosslytics/shared/money';
import { loadUsdRates } from '@grosslytics/db-d1';
import type { Bindings } from '../env.js';
import { footerAllowed, footerRequired, type FooterSite } from '../footer.js';

export const shareRoute = new Hono<{ Bindings: Bindings }>();

shareRoute.get('/:domain', async (c) => {
	c.header('Cache-Control', 'no-store');
	const domain = c.req.param('domain')!.toLowerCase();
	const site = await c.env.DB.prepare(
		`SELECT s.site_id, s.domain, s.currency, f.checked_at, o.attempted_at
		 FROM sites s LEFT JOIN site_footer f USING (site_id) LEFT JOIN site_footer_outages o USING (site_id)
		 WHERE s.domain = ?1 AND public_share_enabled = 1
		   AND (?2 = 0 OR s.domain = 'localhost' OR f.checked_at IS NOT NULL)
		 LIMIT 1`,
	)
		.bind(domain, Number(footerRequired(c.env)))
		.first<FooterSite & { currency: string }>();
	if (!site) return c.json({ error: 'No public page for this domain' }, 404);
	if (footerRequired(c.env) && !(await footerAllowed(c.env.DB, site))) return c.json({ error: 'No public page for this domain' }, 404);

	const now = new Date();
	const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
	const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) / 1000;
	const currency = reportingCurrency(site.currency);
	const fxJson = JSON.stringify(minorFxRates(currency, await loadUsdRates(c.env.DB)));
	const row = await c.env.DB.prepare(`
		WITH fx AS (SELECT key AS cur, CAST(value AS REAL) AS rate FROM json_each(?2))
		SELECT SUM(CAST(ROUND(p.reported_net * fx.rate) AS INTEGER)) AS net
		FROM reported_payments p JOIN fx ON fx.cur = upper(p.currency)
		WHERE p.site_id = ?1 AND p.created_at >= ?3 AND p.created_at < ?4
		  AND p.reported_status IN ('succeeded', 'refunded')
		HAVING COUNT(DISTINCT CASE WHEN p.reported_status = 'succeeded' AND p.reported_gross > 0 THEN NULLIF(p.customer_email_hash, '') END) >= 5
	`)
		.bind(site.site_id, fxJson, start, end)
		.first<{ net: number }>();
	return c.json({
		month: new Date(start * 1000).toISOString().slice(0, 7),
		currency,
		netRevenue: row ? Math.round(row.net / 1000) * 1000 : null,
	} satisfies PublicRevenue);
});
