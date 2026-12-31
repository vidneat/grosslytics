import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { isNewerRelease, latestRelease } from '@grosslytics/shared/release';
import { requireToken } from './auth.js';
import { requireFooter } from './footer.js';
import { floodLimit } from './limits.js';
import { collectRoute, crawlRoute } from './routes/collect.js';
import { statsRoute } from './routes/stats.js';
import { webhooksRoute } from './routes/webhooks.js';
import { aiCostRoute, paymentsRoute } from './routes/payments.js';
import { integrationsCallbackRoute } from './routes/integrations.js';
import { shareRoute } from './routes/share.js';
import { mcpRoute } from './mcp.js';
import { authRoute } from './routes/auth.js';
import { cleanup, handleQueueBatch, pruneEvents, refreshFxRates, retentionRounds } from './consumer.js';
import { runDailyRollups } from '@grosslytics/db-d1';
import type { Bindings, IngestMessage } from './env.js';
import { migrateSiteSecrets } from './site-secrets.js';
import { runWeeklyDigests } from './alerts.js';
import { runAnomalySweep } from './anomaly.js';
import { runIntegrationSyncs } from './integrations.js';

export { SiteLiveHub } from './durable-object.js';

const app = new Hono<{ Bindings: Bindings }>();

const dashboardCors = cors({
	origin: (origin) => origin || '*',
	allowMethods: ['GET', 'POST', 'OPTIONS'],
	allowHeaders: ['Content-Type', 'Authorization'],
});
app.use('*', (c, next) => (c.req.header('upgrade')?.toLowerCase() === 'websocket' ? next() : dashboardCors(c, next)));

app.get('/', (c) => c.text('Grosslytics Community Edition Edge API Online', 200));
app.get('/api/release', async (c) => {
	const { GROSSLYTICS_VERSION: version, GROSSLYTICS_EDITION: edition } = c.env;
	if (!version) return c.json({ error: 'Release information is unavailable.' }, 404);
	if (c.req.query('check') !== '1' || edition !== 'free') return c.json({ version, edition }, 200, { 'Cache-Control': 'no-store' });
	const release = await latestRelease().catch(() => null);
	const latest = release && isNewerRelease(release.version, version) ? release.version : null;
	return c.json({ version, edition, latest }, 200, { 'Cache-Control': release ? 'public, max-age=3600' : 'no-store' });
});

app.use('/api/*', floodLimit);

app.use('/api/stats/*', bodyLimit({ maxSize: 1024 * 1024 }));
app.use('/api/mcp/*', bodyLimit({ maxSize: 1024 * 1024 }));
app.use('/api/stats/*', requireToken);
app.use('/api/mcp/*', requireToken);
app.use('/api/stats/*', requireFooter);
app.use('/api/mcp/*', requireFooter);

app.route('/api/event', collectRoute);
app.route('/api/collect', collectRoute);
app.route('/api/crawl', crawlRoute);
app.route('/api/stats', statsRoute);
app.route('/api/webhooks', webhooksRoute);
app.route('/api/payments', paymentsRoute);
app.route('/api/ai-cost', aiCostRoute);
app.route('/api/integrations', integrationsCallbackRoute);
app.route('/api/share', shareRoute);
app.route('/api/mcp', mcpRoute);
app.route('/api/auth', authRoute);

export default {
	fetch: app.fetch,
	async queue(batch: MessageBatch<IngestMessage>, env: Bindings): Promise<void> {
		return handleQueueBatch(batch, env);
	},
	async scheduled(_event: ScheduledController, env: Bindings): Promise<void> {
		const run = async (step: string, fn: () => Promise<unknown>) => {
			try { await fn(); } catch (err) { console.error(`Daily cron ${step} failed`, err); }
		};
		await run('cleanup', () => cleanup(env.DB));
		await run('fx', () => refreshFxRates(env.DB));
		await run('secrets', () => migrateSiteSecrets(env));
		await run('rollups', () => runDailyRollups(env.DB));
		await run('digests', () => runWeeklyDigests(env, env.DB));
		await run('anomalies', () => runAnomalySweep(env, env.DB));
		await run('integrations', () => runIntegrationSyncs(env, env.DB));
		await run('retention', () => pruneEvents(env.DB, retentionRounds(env, 10)));
	},
};
