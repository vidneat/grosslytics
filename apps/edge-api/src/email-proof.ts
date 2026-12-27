import type { Bindings } from './env.js';

export async function sendTransactionalEmail(
	env: Bindings,
	msg: { to: string; subject: string; html: string },
	_fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
	if (env.ENVIRONMENT === 'development') {
		console.log(`[dev] Grosslytics email to ${msg.to}: ${msg.subject}`);
		return { ok: true, status: 200 };
	}
	return { ok: false, error: 'Configure Slack, Telegram, Discord, or an outbound webhook for self-hosted alerts.' };
}
