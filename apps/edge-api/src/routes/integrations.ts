import { Hono } from 'hono';
import { hasSession } from '../auth.js';
import type { Bindings } from '../env.js';
import { completeOAuthCallback, verifyOAuthState, type IntegrationProvider } from '../integrations.js';

export const integrationsCallbackRoute = new Hono<{ Bindings: Bindings }>();

integrationsCallbackRoute.get('/oauth/callback/:provider', async (c) => {
	const provider = c.req.param('provider') as IntegrationProvider;
	const state = c.req.query('state') ?? '';
	const code = c.req.query('code') ?? '';
	const fail = (reason: string) =>
		c.redirect(`/app/#settings?integration=${encodeURIComponent(provider)}&status=error&reason=${encodeURIComponent(reason)}`, 302);

	if (!state || !code) return c.text('Missing OAuth code or state.', 400);
	const verified = await verifyOAuthState(c.env, state);
	if (!verified || verified.provider !== provider) return c.text('Invalid or expired OAuth state.', 401);
	if (!(await hasSession(c))) return c.text('Unauthorized', 401);

	const origin = new URL(c.req.url).origin;
	try {
		await completeOAuthCallback(c.env, c.env.DB, origin, provider, code, verified.siteId);
		return c.redirect(`/app/#settings?integration=${encodeURIComponent(provider)}&status=connected`, 302);
	} catch (err) {
		return fail(err instanceof Error ? err.message.slice(0, 120) : 'OAuth exchange failed');
	}
});
