import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';

type AuthInfo =
	| { authenticated: false; clientName: string; redirectUri: string; scope: string }
	| {
		authenticated: true;
		clientName: string;
		redirectUri: string;
		scope: string;
		canWrite?: boolean;
		email: string;
		organizationId: string;
		planTier: string;
		eligible: boolean;
		upgradeRequired: boolean;
		subscriptionRequired: boolean;
		sites: Array<{ id: string; domain: string }>;
	};

function describeRedirect(raw: string): { display: string; remoteHttps: boolean } {
	try {
		const u = new URL(raw);
		const remoteHttps = u.protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
		return { display: u.protocol === 'https:' || u.protocol === 'http:' ? `${u.origin}${u.pathname}` : raw, remoteHttps };
	} catch {
		return { display: raw, remoteHttps: true };
	}
}

export function OAuthConsent() {
	const [info, setInfo] = useState<AuthInfo | null>(null);
	const [allowWrite, setAllowWrite] = useState(false);
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		fetch(`/api/oauth/authorize${location.search}`, { cache: 'no-store' })
			.then(async (res) => {
				const data = await res.json().catch(() => ({}));
				if (!res.ok) throw new Error(data.error_description || data.error || 'Invalid OAuth request.');
				const parsed = data as AuthInfo;
				setInfo(parsed);
			})
			.catch((err: Error) => setError(err.message));
	}, []);

	const decide = async (approve: boolean) => {
		if (!info || !info.authenticated) return;
		setBusy(true);
		setError('');
		try {
			const sp = new URLSearchParams(location.search);
			const approvedScope = allowWrite && info.canWrite ? 'mcp:read mcp:write' : 'mcp:read';
			const res = await fetch('/api/oauth/authorize', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					clientId: sp.get('client_id') ?? '',
					redirectUri: sp.get('redirect_uri') ?? '',
					codeChallenge: sp.get('code_challenge') ?? '',
					codeChallengeMethod: sp.get('code_challenge_method') ?? '',
					state: sp.get('state') || undefined,
					scope: approvedScope,
					resource: sp.get('resource') || undefined,
					organizationId: info.organizationId,
					approve,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as { redirectTo?: string; error?: string; error_description?: string };
			if (!res.ok || !data.redirectTo) throw new Error(data.error_description || data.error || 'Could not complete authorization.');
			location.assign(data.redirectTo);
		} catch (err) {
			setError((err as Error).message);
			setBusy(false);
		}
	};

	const signInHref = typeof location !== 'undefined' ? `/app/?next=${encodeURIComponent(location.pathname + location.search)}` : '/app/';

	return (
		<section className="mx-auto max-w-[460px] rounded-2xl bg-card p-6 ring-1 ring-line">
			<div className="flex items-center gap-2.5">
				<span className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent-soft text-accent">
					<ShieldCheck size={18} aria-hidden="true" />
				</span>
				<div>
					<h1 className="font-editorial text-[22px] font-semibold leading-tight text-ink">Connect MCP client</h1>
					<p className="text-[12.5px] text-ink-3">Grosslytics Cloud · OAuth 2.1</p>
				</div>
			</div>

			{error && <p className="mt-4 rounded-xl bg-down/10 px-3.5 py-2.5 text-[13px] text-down" role="alert">{error}</p>}
			{!error && !info && <p className="mt-4 text-[13.5px] text-ink-2">Checking authorization request…</p>}

			{info && !info.authenticated && (() => {
				const dest = describeRedirect(info.redirectUri);
				const wantsWrite = info.scope.split(/\s+/).includes('mcp:write');
				return (
					<div className="mt-5 space-y-4">
						<p className="text-[14px] text-ink-2">
							<strong className="font-semibold text-ink">{info.clientName}</strong> wants {wantsWrite ? 'read & write' : 'read-only'} access to your Grosslytics analytics (<code className="font-mono text-[12px]">{info.scope}</code>). Sign in to review and approve.
						</p>
						<p className="rounded-xl bg-band px-3 py-2 text-[12px] text-ink-2">
							Redirects to: <code className="break-all font-mono text-ink">{dest.display}</code>
							{dest.remoteHttps && <span className="mt-1 block text-down">External HTTPS callback — verify you trust this host before signing in.</span>}
						</p>
						<a href={signInHref} className="btn btn-primary w-full justify-center">Sign in to Grosslytics</a>
					</div>
				);
			})()}

			{info && info.authenticated && (() => {
				const dest = describeRedirect(info.redirectUri);
				return (
				<div className="mt-5 space-y-4 text-[13.5px]">
					<p className="text-ink-2">
						<strong className="font-semibold text-ink">{info.clientName}</strong> is requesting MCP access for <strong className="font-medium text-ink">{info.email}</strong>.
					</p>
					<p className="rounded-xl bg-band px-3 py-2 text-[12px] text-ink-2">
						Authorization code destination: <code className="break-all font-mono text-ink">{dest.display}</code>
						{dest.remoteHttps && <span className="mt-1 block text-down">Unverified external HTTPS client — client names are self-declared; only approve if you recognize this destination domain.</span>}
					</p>
					<div className="rounded-xl bg-band p-3.5 text-[13px]">
						<p className="font-medium text-ink">Permissions ({allowWrite && info.canWrite ? 'mcp:read mcp:write' : 'mcp:read'})</p>
						<ul className="mt-1.5 list-disc space-y-1 pl-4 text-ink-2">
							<li>Read channel revenue, fees, ad spend, funnels, click maps, AI crawls, and masked sales.</li>
							{allowWrite && info.canWrite ? (
								<li>Create/delete chart annotations, log daily ad spend, save funnels, and toggle alerts.</li>
							) : (
								<li>Cannot mutate data, billing, webhook secrets, or site settings.</li>
							)}
						</ul>
						{info.canWrite && (
							<label className="mt-2.5 flex items-start gap-2 border-t border-line pt-2.5 text-[12.5px] text-ink">
								<input type="checkbox" className="mt-0.5" checked={allowWrite} onChange={(e) => setAllowWrite(e.target.checked)} />
								<span>Allow write tools (<code className="font-mono text-[11.5px]">mcp:write</code>): annotations, ad spend, funnels, and alert toggles. Billing &amp; secrets always stay locked.</span>
							</label>
						)}
						{info.sites.length > 0 && (
							<p className="mt-2.5 border-t border-line pt-2 font-mono text-[12px] text-ink-3">
								Sites: {info.sites.map((s) => s.domain).join(', ')}
							</p>
						)}
					</div>
					{!info.eligible ? (
						<div className="space-y-3">
							<p className="rounded-xl bg-down/10 px-3.5 py-2.5 text-[13px] text-down">
								{info.upgradeRequired
									? 'MCP access requires the Growth or Agency Cloud plan.'
									: info.subscriptionRequired
										? 'Activate a Growth or Agency subscription before connecting MCP.'
										: 'Resolve your account overage lock in /app before connecting MCP.'}
							</p>
							<div className="flex gap-2">
								<a href="/app/" className="btn btn-primary flex-1 justify-center">Open billing</a>
								<button type="button" className="btn btn-quiet" disabled={busy} onClick={() => decide(false)}>Cancel</button>
							</div>
						</div>
					) : (
						<div className="flex gap-2.5 pt-1">
							<button type="button" className="btn btn-primary flex-1 justify-center" disabled={busy} onClick={() => decide(true)}>
								{busy ? 'Authorizing…' : allowWrite && info.canWrite ? 'Approve read & write access' : 'Approve read-only access'}
							</button>
							<button type="button" className="btn btn-quiet" disabled={busy} onClick={() => decide(false)}>Deny</button>
						</div>
					)}
				</div>
				);
			})()}
		</section>
	);
}
