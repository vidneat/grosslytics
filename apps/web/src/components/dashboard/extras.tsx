import { useContext, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, Bell, Bot, Copy, Download, FileSpreadsheet, History, KeyRound, Link2, MousePointerClick, RefreshCw, Search, Sparkles } from 'lucide-react';
import { copyText } from '../../lib/clipboard';
import { apiFetch, type Connection } from './api';
import { CurrencyContext, downloadCsv, num, Panel, useMoney } from './ui';

type Hit = { k: string; hits: number };
type ClickRow = { page: string; el: string | null; clicks: number; visitors: number; dead: number; rage: number; buyers: number };

/** `range` is the query string from `rangeQuery()` */
const q = (conn: Connection, range: string) => `siteId=${encodeURIComponent(conn.siteId)}&${range}`;
const apiBase = (conn: Connection) => (conn.api || (typeof location === 'undefined' ? '' : location.origin)).replace(/\/$/, '');

/** GET once per (path) change; errors show as a sentence. */
function useGet<T>(conn: Connection, path: string, refresh = 0) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState('');
	useEffect(() => {
		let live = true;
		setError('');
		apiFetch<T>(conn, path).then((d) => live && setData(d), (e: Error) => live && setError(e.message));
		return () => {
			live = false;
		};
	}, [path, refresh]); // eslint-disable-line react-hooks/exhaustive-deps
	return { data, error };
}

function HitList({ rows, unit }: { rows: Hit[]; unit: string }) {
	const max = Math.max(1, ...rows.map((r) => r.hits));
	return (
		<ul className="tnum space-y-1.5 px-3 text-[13px]">
			{rows.slice(0, 8).map((r) => (
				<li key={r.k} className="grid grid-cols-[1fr_5rem_3.5rem] items-center gap-3">
					<span className="truncate" title={r.k}>{r.k}</span>
					<span className="h-2 overflow-hidden rounded-full bg-band"><span className="block h-full rounded-full bg-ink-2" style={{ width: `${(r.hits / max) * 100}%` }} /></span>
					<span className="text-right">{num(r.hits)}<span className="sr-only"> {unit}</span></span>
				</li>
			))}
		</ul>
	);
}

/** AI crawlers don't run JavaScript, so these hits come from a few lines of server code on the owner's site. */
export function AiCrawlers({ conn, range }: { conn: Connection; range: string }) {
	const { data, error } = useGet<{ bots: Hit[]; pages: Hit[] }>(conn, `/api/stats/ai-crawls?${q(conn, range)}`);
	const empty = data && data.bots.length === 0;
	return (
		<Panel title="AI bots reading your pages" icon={<Bot size={15} />}>
			{error && <p className="px-3 text-[13px] text-down" role="alert">{error}</p>}
			{empty && (
				<p className="px-3 py-2 text-[13px] text-ink-2">
					GPTBot, ClaudeBot and PerplexityBot don’t run JavaScript, so no script can see them. Add the few lines of server code from <a className="text-accent hover:underline" href="https://grosslytics.com/docs/#ai-crawlers">the docs</a> and their visits show up here. Revenue from people who arrive from AI answers is already in Sources under “AI Search”.
				</p>
			)}
			{data && !empty && (
				<div className="grid gap-4 sm:grid-cols-2">
					<div><p className="px-3 pb-2 text-[11px] font-medium text-ink-3">Bots · page requests</p><HitList rows={data.bots} unit="requests" /></div>
					<div><p className="px-3 pb-2 text-[11px] font-medium text-ink-3">Most-read pages</p><HitList rows={data.pages} unit="requests" /></div>
				</div>
			)}
		</Panel>
	);
}

/** Clicks from the opt-in c.js script, grouped by page and element. */
export function ClickMap({ conn, range }: { conn: Connection; range: string }) {
	const { data, error } = useGet<{ clicks: ClickRow[] }>(conn, `/api/stats/clicks?${q(conn, range)}`);
	const snippet = `<script defer src="${apiBase(conn)}/c.js" data-site-id="${conn.siteId}"></script>`;
	return (
		<Panel title="What people click" icon={<MousePointerClick size={15} />}>
			{error && <p className="px-3 text-[13px] text-down" role="alert">{error}</p>}
			{data && data.clicks.length === 0 && (
				<div className="px-3 py-2 text-[13px] text-ink-2">
					<p>See which plan, FAQ or button people click on your pricing and checkout pages, which clicks do nothing, and where people click in frustration. Add this after the main script, only on the pages you want mapped:</p>
					<code className="mt-2 block break-all rounded-lg bg-band p-2 font-mono text-[12px]">{snippet}</code>
				</div>
			)}
			{data && data.clicks.length > 0 && (
				<div className="overflow-x-auto">
					<table className="tnum w-full text-[13px]">
						<thead>
							<tr className="text-[11px] text-ink-3">
								<th scope="col" className="px-3 pb-2 text-left font-medium">Page · element</th>
								<th scope="col" className="px-2 pb-2 text-right font-medium">Clicks</th>
								<th scope="col" className="px-2 pb-2 text-right font-medium" title="People who clicked it and later paid">Buyers</th>
								<th scope="col" className="px-2 pb-2 text-right font-medium" title="Clicks on something that isn't a link or button">Dead</th>
								<th scope="col" className="px-3 pb-2 text-right font-medium" title="Three fast clicks on the same thing">Rage</th>
							</tr>
						</thead>
						<tbody>
							{data.clicks.slice(0, 15).map((r) => (
								<tr key={`${r.page}|${r.el}`} className="border-t border-line">
									<td className="max-w-0 px-3 py-2"><span className="block truncate" title={`${r.page} · ${r.el}`}><span className="text-ink-3">{r.page}</span> · {r.el || '(no label)'}</span></td>
									<td className="px-2 py-2 text-right">{num(r.clicks)}</td>
									<td className="px-2 py-2 text-right font-semibold">{num(r.buyers)}</td>
									<td className={`px-2 py-2 text-right ${r.dead ? 'text-down' : 'text-ink-3'}`}>{num(r.dead)}</td>
									<td className={`px-3 py-2 text-right ${r.rage ? 'text-down' : 'text-ink-3'}`}>{num(r.rage)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</Panel>
	);
}

function Card({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
	return (
		<section className="mx-auto mt-6 max-w-[640px] rounded-xl bg-card p-5 ring-1 ring-line" aria-label={title}>
			<h2 className="flex items-center gap-2 text-[15px] font-semibold"><span aria-hidden="true">{icon}</span>{title}</h2>
			{children}
		</section>
	);
}

const input = 'w-full rounded-lg bg-band px-3 py-2 text-[13px] ring-1 ring-line outline-none focus:ring-2 focus:ring-accent';

/** Brings in past Stripe payments so the dashboard isn't empty on day one. The key is sent once and never stored. */
export function StripeImport({ conn, onDone }: { conn: Connection; onDone: () => void }) {
	const [key, setKey] = useState('');
	const [unavailable, setUnavailable] = useState<string[]>([]);
	const [state, setState] = useState<{ busy: boolean; imported: number; skipped: number; error: string; done: boolean }>({ busy: false, imported: 0, skipped: 0, error: '', done: false });
	return (
		<Card title="Import past Stripe payments" icon={<History size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				Paste a Stripe <a className="text-accent hover:underline" href="https://dashboard.stripe.com/apikeys" target="_blank" rel="noreferrer">restricted key</a> with read access to Checkout Sessions, Invoices, Charges, Refunds and Balance Transactions. Grosslytics uses it for this import and keeps your existing sales while updating their fee and refund details.
			</p>
			<form
				className="mt-3 flex flex-col gap-2 sm:flex-row"
				onSubmit={async (e) => {
					e.preventDefault();
					setUnavailable([]);
					setState({ busy: true, imported: 0, skipped: 0, error: '', done: false });
					type Next = { kind: string; after?: string } | null;
					let next: Next = { kind: 'sessions' };
					let imported = 0;
					let skipped = 0;
					try {
						while (next) {
							const r: { imported: number; skipped: number; next: Next; auditUnavailable?: string } = await apiFetch(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/import/stripe`, { method: 'POST', body: JSON.stringify({ key, ...next }) });
							if (r.auditUnavailable) setUnavailable((list) => [...list, r.auditUnavailable!]);
							imported += r.imported;
							skipped += r.skipped;
							next = r.next;
							setState({ busy: true, imported, skipped, error: '', done: false });
						}
						setKey('');
						setState({ busy: false, imported, skipped, error: '', done: true });
						onDone();
					} catch (err) {
						setState({ busy: false, imported, skipped, error: (err as Error).message, done: false });
					}
				}}
			>
				<input className={`${input} font-mono`} type="password" autoComplete="off" placeholder="rk_live_…" value={key} onChange={(e) => setKey(e.target.value.trim())} aria-label="Stripe restricted key" required />
				<button className="btn btn-primary shrink-0 !py-1.5 !text-[13px]" disabled={state.busy}>{state.busy ? 'Importing…' : 'Import'}</button>
			</form>
			{(state.busy || state.done) && <p className="mt-2 text-[13px] text-ink-2" role="status">{state.done ? 'Done. ' : ''}{num(state.imported)} imported, {num(state.skipped)} skipped (already recorded, unpaid, or another currency).</p>}
			{unavailable.length > 0 && <p className="mt-2 text-[13px] text-ink-2" role="status">Stripe denied read access to {unavailable.join(' and ')}. Update the key’s permissions and run the import again to fill in those details.</p>}
			{state.error && <p className="mt-2 text-[13px] text-down" role="alert">{state.error}</p>}
		</Card>
	);
}

export function StripeAuditExport({ conn, range, name }: { conn: Connection; range: string; name: string }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	return (
		<div className="text-right">
			<button className="inline-flex items-center gap-1 text-[12px] text-ink-2 hover:text-ink" type="button" disabled={busy} onClick={async () => {
				setBusy(true);
				setError('');
				const rows = [['paid_at_utc', 'stripe_payment_id', 'stripe_references', 'charge_ids', 'refund_ids', 'currency', 'charged', 'original_tax', 'refunded', 'payment_fees', 'fee_source', 'revenue_after_refunds_ex_tax', 'revenue_after_fees', 'status', 'first_touch', 'attribution_reason']];
				let next: string | null = null;
				try {
					do {
						const query = new URLSearchParams(range);
						if (next) query.set('after', next);
						const page: { rows: string[][]; next: string | null } = await apiFetch(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/stripe-audit?${query}`);
						rows.push(...page.rows);
						next = page.next;
					} while (next);
					downloadCsv(name, rows);
				} catch (err) {
					setError((err as Error).message || 'Could not export Stripe payments.');
				} finally {
					setBusy(false);
				}
			}}>
				<Download size={13} aria-hidden="true" /> {busy ? 'Exporting…' : 'Stripe audit CSV'}
			</button>
			{error && <p className="text-[12px] text-down" role="alert">{error}</p>}
		</div>
	);
}

/** Parses "date,source,amount" lines. Exported for its test. */
export function parseAdSpendCsv(text: string): { rows: Array<{ date: string; source: string; amountCents: number }>; errors: string[] } {
	const rows: Array<{ date: string; source: string; amountCents: number }> = [];
	const errors: string[] = [];
	text.split(/\r?\n/).forEach((line, i) => {
		if (!line.trim()) return;
		// Quoted cells may contain the separator ("$1,200"), so split outside quotes only
		const cells = [...line.matchAll(/(?:^|[,;\t]) *(?:"([^"]*)"|([^,;\t]*)) */g)].map((m) => (m[1] ?? m[2] ?? '').trim());
		const [date = '', source = '', amount = ''] = cells;
		if (i === 0 && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return; // header row
		const cleaned = amount.replace(/^[£€¥₹$\s]+|[£€¥₹$\s]+$/g, '').replace(/,/g, '');
		const value = /^\d+(?:\.\d+)?$/.test(cleaned) ? Number(cleaned) : Number.NaN;
		if (cells.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !source || !Number.isFinite(value) || value < 0) errors.push(`Line ${i + 1}: expected YYYY-MM-DD, source, amount`);
		else rows.push({ date, source: source.slice(0, 512), amountCents: Math.round(value * 100) });
	});
	return { rows, errors };
}

/** Ad spend from an export of Meta, Google, X or LinkedIn Ads, reshaped to date,source,amount. */
export function AdSpendCsv({ conn, onSaved }: { conn: Connection; onSaved: () => void }) {
	const currency = useContext(CurrencyContext);
	const [text, setText] = useState('');
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	return (
		<Card title="Import ad spend (CSV)" icon={<FileSpreadsheet size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				One row per day and source: <code className="font-mono text-[12px]">date,source,amount</code> in {currency}, e.g. <code className="font-mono text-[12px]">2026-11-01,twitter,42.50</code>. Use the same source names as your Sources panel. Re-importing a day replaces it, so exports can be loaded again safely.
			</p>
			<form
				className="mt-3 space-y-2"
				onSubmit={async (e) => {
					e.preventDefault();
					const { rows, errors } = parseAdSpendCsv(text);
					if (errors.length) return setMsg({ ok: false, text: errors.slice(0, 3).join('. ') });
					if (!rows.length) return setMsg({ ok: false, text: 'No rows found.' });
					try {
						for (let i = 0; i < rows.length; i += 2000) await apiFetch(conn, '/api/stats/ad-spend/bulk', { method: 'POST', body: JSON.stringify({ siteId: conn.siteId, rows: rows.slice(i, i + 2000) }) });
						setMsg({ ok: true, text: `Saved ${num(rows.length)} day${rows.length === 1 ? '' : 's'} of spend.` });
						setText('');
						onSaved();
					} catch (err) {
						setMsg({ ok: false, text: (err as Error).message });
					}
				}}
			>
				<input type="file" accept=".csv,text/csv,text/plain" className="block text-[13px]" aria-label="CSV file" onChange={async (e) => setText((await e.target.files?.[0]?.text()) ?? '')} />
				<textarea className={`${input} h-24 font-mono`} placeholder={'date,source,amount\n2026-11-01,twitter,42.50'} value={text} onChange={(e) => setText(e.target.value)} aria-label="CSV rows" />
				<button className="btn btn-primary !py-1.5 !text-[13px]" disabled={!text.trim()}>Import</button>
			</form>
			{msg && <p className={`mt-2 text-[13px] ${msg.ok ? 'text-up' : 'text-down'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>}
		</Card>
	);
}

type WriteKeyRow = { id: string; name: string; suffix: string; scope: string; createdAt: number; lastUsedAt: number | null };

/** Per-site write keys (`gl_pk_…`) for the generic Payments REST API (`POST /api/payments`). */
export function PaymentsApiKeys({ conn }: { conn: Connection }) {
	const [keys, setKeys] = useState<WriteKeyRow[]>([]);
	const [name, setName] = useState('');
	const [fresh, setFresh] = useState('');
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState('');
	const base = apiBase(conn);

	const load = () => {
		apiFetch<{ keys: WriteKeyRow[] }>(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/write-keys`)
			.then((r) => setKeys(r.keys))
			.catch((e: Error) => setError(e.message));
	};
	useEffect(load, [conn.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

	const curl = `curl -X POST "${base}/api/payments" \\\n  -H "Authorization: Bearer ${fresh || 'gl_pk_YOUR_KEY'}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"siteId":"${conn.siteId}","paymentId":"ord_123","amountCents":4900,"currency":"USD","visitorId":"VISITOR_ID"}'`;

	return (
		<Card title="Payments REST API" icon={<KeyRound size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				Record sales and refunds from any custom checkout, store, or backend using a write key (<code className="font-mono text-[12px]">gl_pk_…</code>).
			</p>
			<form
				className="mt-3 flex flex-col gap-2 sm:flex-row"
				onSubmit={async (e) => {
					e.preventDefault();
					setError('');
					try {
						const res = await apiFetch<{ key: string }>(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/write-keys`, {
							method: 'POST',
							body: JSON.stringify({ name }),
						});
						setFresh(res.key);
						setName('');
						load();
					} catch (err) {
						setError((err as Error).message);
					}
				}}
			>
				<input className={input} placeholder="Key name (e.g. Production backend)" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
				<button className="btn btn-primary shrink-0 !py-1.5 !text-[13px]" disabled={!name.trim()}>Create key</button>
			</form>
			{fresh && (
				<div className="mt-3 rounded-lg bg-up/10 p-3 text-[12.5px] ring-1 ring-up/30">
					<p className="font-medium text-ink">Save this write key now — it is shown only once:</p>
					<div className="mt-1.5 flex items-center gap-2">
						<code className="min-w-0 flex-1 break-all font-mono text-[12px]">{fresh}</code>
						<button type="button" className="btn btn-quiet shrink-0 !px-2 !py-1 !text-[12px]" onClick={() => copyText(fresh).then((ok) => ok && setCopied(true))}>
							<Copy size={12} aria-hidden="true" />{copied ? 'Copied' : 'Copy'}
						</button>
					</div>
				</div>
			)}
			<pre className="mt-3 overflow-x-auto rounded-lg bg-band p-2.5 font-mono text-[11.5px] text-ink-2">{curl}</pre>
			{keys.length > 0 && (
				<ul className="mt-3 divide-y divide-line text-[13px]">
					{keys.map((k) => (
						<li key={k.id} className="flex items-center gap-3 py-2">
							<span className="min-w-0 flex-1 truncate font-medium">{k.name}</span>
							<code className="font-mono text-[12px] text-ink-3">gl_pk_…{k.suffix}</code>
							<button
								type="button"
								className="text-[12px] text-down hover:underline"
								onClick={async () => {
									await apiFetch(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/write-keys/${encodeURIComponent(k.id)}/revoke`, { method: 'POST', body: '{}' });
									load();
								}}
							>
								Revoke
							</button>
						</li>
					))}
				</ul>
			)}
			{error && <p className="mt-2 text-[13px] text-down" role="alert">{error}</p>}
		</Card>
	);
}

type AlertItem = { id: string; channel: string; name: string; targetMasked: string; eventsCsv: string; minAmountCents: number; enabled: number };
const ALERT_HINTS: Record<string, string> = {
	slack: 'https://hooks.slack.com/services/T…/B…/…',
	discord: 'https://discord.com/api/webhooks/…',
	telegram: 'botToken|chatId (e.g. 123456:ABC…|-1001234567890)',
	email: 'founder@example.com',
	webhook: 'https://api.example.com/hook|optional_hmac_secret',
};

/** Real-time sale/refund alerts and weekly profit digests via Slack, Telegram, Discord, Email or Webhook. */
export function AlertsManager({ conn }: { conn: Connection }) {
	const [alerts, setAlerts] = useState<AlertItem[]>([]);
	const [channel, setChannel] = useState<'slack' | 'telegram' | 'discord' | 'email' | 'webhook'>('slack');
	const [name, setName] = useState('');
	const [target, setTarget] = useState('');
	const [onSale, setOnSale] = useState(true);
	const [onRefund, setOnRefund] = useState(true);
	const [onDigest, setOnDigest] = useState(true);
	const [onAnomaly, setOnAnomaly] = useState(true);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

	const load = () => {
		apiFetch<{ alerts: AlertItem[] }>(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/alerts`)
			.then((r) => setAlerts(r.alerts))
			.catch((e: Error) => setMsg({ ok: false, text: e.message }));
	};
	useEffect(load, [conn.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

	return (
		<Card title="Real-time & weekly alerts" icon={<Bell size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				Get instant net-revenue notifications on every sale or refund, plus a Monday weekly profit digest, in Slack, Telegram, Discord, Email, or an HMAC-signed webhook.
			</p>
			<form
				className="mt-3 space-y-2.5"
				onSubmit={async (e) => {
					e.preventDefault();
					const events = [onSale && 'sale', onRefund && 'refund', onDigest && 'digest', onAnomaly && 'anomaly'].filter(Boolean) as string[];
					if (!events.length) return setMsg({ ok: false, text: 'Select at least one alert event.' });
					setMsg(null);
					try {
						await apiFetch(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/alerts`, {
							method: 'POST',
							body: JSON.stringify({ channel, name, target, events }),
						});
						setName('');
						setTarget('');
						setMsg({ ok: true, text: 'Alert channel saved.' });
						load();
					} catch (err) {
						setMsg({ ok: false, text: (err as Error).message });
					}
				}}
			>
				<div className="grid gap-2 sm:grid-cols-3">
					<select className={input} value={channel} onChange={(e) => setChannel(e.target.value as typeof channel)} aria-label="Alert channel">
						<option value="slack">Slack</option>
						<option value="telegram">Telegram</option>
						<option value="discord">Discord</option>
						<option value="email">Email</option>
						<option value="webhook">Webhook</option>
					</select>
					<input className={`${input} sm:col-span-2`} placeholder="Label (e.g. #revenue)" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
				</div>
				<input className={`${input} font-mono`} type="password" autoComplete="off" placeholder={ALERT_HINTS[channel]} value={target} onChange={(e) => setTarget(e.target.value)} required />
				<div className="flex flex-wrap items-center gap-4 text-[12.5px] text-ink-2">
					<label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={onSale} onChange={(e) => setOnSale(e.target.checked)} /> Sales</label>
					<label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={onRefund} onChange={(e) => setOnRefund(e.target.checked)} /> Refunds</label>
					<label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={onDigest} onChange={(e) => setOnDigest(e.target.checked)} /> Weekly digest</label>
					<label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={onAnomaly} onChange={(e) => setOnAnomaly(e.target.checked)} /> Profit Guard anomalies</label>
					<button className="btn btn-primary ml-auto !py-1.5 !text-[13px]" disabled={!name.trim() || !target.trim()}>Add alert</button>
				</div>
			</form>
			{alerts.length > 0 && (
				<ul className="mt-3 divide-y divide-line text-[13px]">
					{alerts.map((a) => (
						<li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
							<span className="font-medium">{a.name}</span>
							<span className="rounded bg-band px-1.5 py-0.5 font-mono text-[11px] uppercase text-ink-2">{a.channel}</span>
							<span className="truncate font-mono text-[12px] text-ink-3">{a.targetMasked}</span>
							<span className="ml-auto flex gap-3 text-[12px]">
								<button
									type="button"
									className="text-accent hover:underline"
									onClick={async () => {
										setMsg(null);
										try {
											await apiFetch(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/alerts/${encodeURIComponent(a.id)}/test`, { method: 'POST', body: '{}' });
											setMsg({ ok: true, text: `Sent test alert to ${a.name}.` });
										} catch (err) {
											setMsg({ ok: false, text: (err as Error).message });
										}
									}}
								>
									Test
								</button>
								<button
									type="button"
									className="text-down hover:underline"
									onClick={async () => {
										await apiFetch(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/alerts/${encodeURIComponent(a.id)}/delete`, { method: 'POST', body: '{}' });
										load();
									}}
								>
									Delete
								</button>
							</span>
						</li>
					))}
				</ul>
			)}
			{msg && <p className={`mt-2 text-[13px] ${msg.ok ? 'text-up' : 'text-down'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>}
		</Card>
	);
}

type AnomalyIncident = {
	id: string;
	metric: string;
	direction: 'drop' | 'spike';
	severity: 'warn' | 'critical';
	estImpactCents: number;
	diagnosis: string;
	status: 'open' | 'acknowledged' | 'resolved';
};

/** Compact dismissible Profit Guard banner shown only when open anomalies exist. */
export function AnomalyBanner({ conn }: { conn: Connection }) {
	const money = useMoney();
	const [items, setItems] = useState<AnomalyIncident[]>([]);
	useEffect(() => {
		let live = true;
		apiFetch<{ incidents: AnomalyIncident[] }>(conn, `/api/stats/anomalies?siteId=${encodeURIComponent(conn.siteId)}`)
			.then((r) => live && setItems(r.incidents.filter((x) => x.status === 'open')))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [conn.api, conn.token, conn.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

	if (!items.length) return null;
	const top = items[0]!;
	const ack = async (id: string) => {
		setItems((list) => list.filter((x) => x.id !== id));
		await apiFetch(conn, `/api/stats/anomalies/${encodeURIComponent(id)}/ack`, {
			method: 'POST',
			body: JSON.stringify({ siteId: conn.siteId, status: 'acknowledged' }),
		}).catch(() => {});
	};

	return (
		<div className="ledger-panel flex flex-wrap items-center justify-between gap-3 border-down/40 bg-down/5 px-4 py-3 text-[13px]" role="status">
			<div className="flex min-w-0 flex-1 items-start gap-2.5">
				<AlertTriangle size={15} className="mt-0.5 shrink-0 text-down" aria-hidden="true" />
				<div className="min-w-0">
					<span className="font-mono text-[11px] font-semibold uppercase tracking-[0.04em] text-down">
						Profit Guard · {top.severity}
						{items.length > 1 ? ` (+${items.length - 1} more)` : ''}
					</span>
					<p className="text-ink">
						{top.diagnosis}
						{top.estImpactCents !== 0 && <span className="ml-1.5 font-mono text-[12px] text-down">({money(top.estImpactCents, 2)} est.)</span>}
					</p>
				</div>
			</div>
			<button type="button" onClick={() => void ack(top.id)} className="btn-ledger shrink-0 !py-1 !text-[12px]">
				Acknowledge
			</button>
		</div>
	);
}

type SearchKeywordRow = { query: string; page: string; clicks: number; impressions: number; ctr: number; position: number; estSales: number; estRevenue: number };

/** Google Search Console keywords mapped proportionally to Organic Search entry-page net revenue. */
export function SearchKeywordsPanel({ conn, range }: { conn: Connection; range: string }) {
	const money = useMoney();
	const { data, error } = useGet<{ currency: string; estimated: boolean; keywords: SearchKeywordRow[] }>(conn, `/api/stats/search-keywords?${q(conn, range)}`);
	const rows = data?.keywords ?? [];
	return (
		<Panel
			title="Search keywords"
			icon={<Search size={14} />}
			action={rows.length > 0 && <span className="rounded bg-band px-1.5 py-0.5 font-mono text-[10px] uppercase text-ink-3 ring-1 ring-line">Est. entry-page share</span>}
		>
			{error && <p className="px-3 py-4 text-[13px] text-down" role="alert">{error}</p>}
			{!error && !data && <p className="px-3 py-4 text-[13px] text-ink-3">Loading…</p>}
			{data && rows.length === 0 && (
				<p className="px-3 py-4 text-[13px] text-ink-3">
					No Google Search Console rows in this period yet. Import a GSC CSV or JSON export in Settings to pair keywords with Organic Search revenue.
				</p>
			)}
			{rows.length > 0 && (
				<div className="overflow-x-auto">
					<table className="tnum w-full text-[13px]">
						<thead>
							<tr className="font-mono text-[11px] uppercase tracking-[0.04em] text-ink-3">
								<th scope="col" className="px-3 pb-2 text-left font-medium">Keyword</th>
								<th scope="col" className="px-2 pb-2 text-left font-medium">Entry page</th>
								<th scope="col" className="px-2 pb-2 text-right font-medium">Clicks</th>
								<th scope="col" className="px-2 pb-2 text-right font-medium">Pos</th>
								<th scope="col" className="px-3 pb-2 text-right font-medium">Est. net</th>
							</tr>
						</thead>
						<tbody>
							{rows.slice(0, 12).map((r) => (
								<tr key={r.query} className="border-t border-line">
									<th scope="row" className="max-w-[220px] truncate px-3 py-2 text-left font-medium" title={r.query}>{r.query}</th>
									<td className="max-w-[160px] truncate px-2 py-2 font-mono text-[12px] text-ink-2" title={r.page}>{r.page}</td>
									<td className="px-2 py-2 text-right">{num(r.clicks)}</td>
									<td className="px-2 py-2 text-right text-ink-2">{r.position.toFixed(1)}</td>
									<td className="px-3 py-2 text-right font-semibold text-accent">{money(r.estRevenue, 2)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</Panel>
	);
}

/** Settings card: encrypted BYOK AI provider configuration for "Ask Grosslytics". */
export function AiConfigCard({ conn }: { conn: Connection }) {
	const [provider, setProvider] = useState<'' | 'openai' | 'anthropic' | 'gemini' | 'workers-ai'>('');
	const [model, setModel] = useState('');
	const [apiKey, setApiKey] = useState('');
	const [baseUrl, setBaseUrl] = useState('');
	const [hasKey, setHasKey] = useState(false);
	const [workersAi, setWorkersAi] = useState(false);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

	useEffect(() => {
		apiFetch<{ configured: boolean; provider?: string; model?: string; baseUrl?: string; hasKey?: boolean; workersAiAvailable?: boolean }>(
			conn,
			`/api/stats/sites/${encodeURIComponent(conn.siteId)}/ai-config`,
		)
			.then((r) => {
				setProvider((r.provider as typeof provider) || '');
				setModel(r.model || '');
				setBaseUrl(r.baseUrl || '');
				setHasKey(Boolean(r.hasKey));
				setWorkersAi(Boolean(r.workersAiAvailable));
			})
			.catch(() => {});
	}, [conn.api, conn.token, conn.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

	return (
		<Card title="AI Profit Analyst (BYOK)" icon={<Sparkles size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				Configure an encrypted LLM key for open-ended answers in “Ask Grosslytics”. Leave unset to use the built-in local profit summary at zero cost.
			</p>
			<form
				className="mt-3 space-y-2.5"
				onSubmit={async (e) => {
					e.preventDefault();
					setMsg(null);
					try {
						const res = await apiFetch<{ configured: boolean }>(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/ai-config`, {
							method: 'POST',
							body: JSON.stringify({ provider, model, apiKey, baseUrl }),
						});
						setApiKey('');
						setHasKey(res.configured && provider !== 'workers-ai');
						setMsg({ ok: true, text: res.configured ? 'AI analyst provider saved.' : 'Reverted to built-in local summary.' });
					} catch (err) {
						setMsg({ ok: false, text: (err as Error).message });
					}
				}}
			>
				<div className="grid gap-2 sm:grid-cols-2">
					<select className={input} value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)} aria-label="AI provider">
						<option value="">Built-in local summary (no key)</option>
						<option value="openai">OpenAI / OpenAI-compatible</option>
						<option value="anthropic">Anthropic (Claude)</option>
						<option value="gemini">Google Gemini</option>
						{workersAi && <option value="workers-ai">Cloudflare Workers AI</option>}
					</select>
					<input className={input} placeholder="Model override (optional)" value={model} onChange={(e) => setModel(e.target.value)} maxLength={120} />
				</div>
				{provider && provider !== 'workers-ai' && (
					<input
						className={`${input} font-mono`}
						type="password"
						autoComplete="off"
						placeholder={hasKey ? 'API key saved — paste a new key to replace' : 'Paste provider API key'}
						value={apiKey}
						onChange={(e) => setApiKey(e.target.value)}
					/>
				)}
				{provider === 'openai' && (
					<input
						className={`${input} font-mono`}
						type="url"
						placeholder="Optional OpenAI-compatible HTTPS base URL (e.g. OpenRouter)"
						value={baseUrl}
						onChange={(e) => setBaseUrl(e.target.value)}
					/>
				)}
				<button className="btn btn-primary !py-1.5 !text-[13px]">Save AI settings</button>
			</form>
			{msg && <p className={`mt-2 text-[13px] ${msg.ok ? 'text-up' : 'text-down'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>}
		</Card>
	);
}

/** Settings card: import Google Search Console rows (CSV or JSON) for keyword-to-profit mapping. */
export function GscImportCard({ conn, onImported }: { conn: Connection; onImported: () => void }) {
	const [raw, setRaw] = useState('');
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

	const parseRows = (text: string) => {
		const trimmed = text.trim();
		if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
			const parsed = JSON.parse(trimmed);
			return Array.isArray(parsed) ? parsed : parsed.rows ?? [];
		}
		const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
		const start = /^day\b|^date\b/i.test(lines[0] ?? '') ? 1 : 0;
		return lines.slice(start).map((line) => {
			const [day, query, page, clicks, impressions, position] = line.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
			return {
				day: day ?? '',
				query: query ?? '',
				page: page ?? '/',
				clicks: Math.max(0, Math.round(Number(clicks) || 0)),
				impressions: Math.max(0, Math.round(Number(impressions) || 0)),
				position: Math.max(0, Number(position) || 0),
			};
		});
	};

	return (
		<Card title="Google Search Console import" icon={<Search size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				Paste CSV rows (<code>day,query,page,clicks,impressions,position</code>) or a JSON array to map search keywords to entry-page net profit.
			</p>
			<form
				className="mt-3 space-y-2.5"
				onSubmit={async (e) => {
					e.preventDefault();
					setBusy(true);
					setMsg(null);
					try {
						const rows = parseRows(raw);
						const res = await apiFetch<{ saved: number }>(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/gsc/import`, {
							method: 'POST',
							body: JSON.stringify({ rows }),
						});
						setRaw('');
						setMsg({ ok: true, text: `Imported ${res.saved} Search Console rows.` });
						onImported();
					} catch (err) {
						setMsg({ ok: false, text: (err as Error).message });
					} finally {
						setBusy(false);
					}
				}}
			>
				<textarea
					className={`${input} h-24 font-mono text-[12px]`}
					placeholder={'2026-12-20,stripe analytics,/pricing,42,980,4.2'}
					value={raw}
					onChange={(e) => setRaw(e.target.value)}
					required
				/>
				<button className="btn btn-primary !py-1.5 !text-[13px]" disabled={busy || !raw.trim()}>
					{busy ? 'Importing…' : 'Import keywords'}
				</button>
			</form>
			{msg && <p className={`mt-2 text-[13px] ${msg.ok ? 'text-up' : 'text-down'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>}
		</Card>
	);
}

type IntegrationItem = {
	provider: 'gsc' | 'google_ads' | 'meta_ads' | 'meta_capi' | 'google_capi';
	accountLabel: string | null;
	config: {
		propertyUrl?: string;
		customerId?: string;
		adAccountId?: string;
		pixelId?: string;
		conversionAction?: string;
		sourceLabel?: string;
	};
	enabled: boolean;
	lastSyncedAt: number | null;
	lastStatus: string | null;
	lastError: string | null;
	oauthReady: boolean;
	hasSecret: boolean;
};

const INTEGRATION_META: Record<IntegrationItem['provider'], { title: string; desc: string; syncable: boolean; oauth: boolean }> = {
	gsc: { title: 'Google Search Console', desc: 'Daily keyword clicks, impressions and positions synced automatically.', syncable: true, oauth: true },
	google_ads: { title: 'Google Ads Spend', desc: 'Daily campaign cost converted into site currency for true profit & ROAS.', syncable: true, oauth: true },
	meta_ads: { title: 'Meta Ads Spend', desc: 'Daily Facebook & Instagram ad spend synced into your profit bridge.', syncable: true, oauth: true },
	meta_capi: { title: 'Meta Conversions API (CAPI)', desc: 'Sends verified non-renewal sales back to Meta using fbclid & hashed email.', syncable: false, oauth: false },
	google_capi: { title: 'Google Ads Offline Conversions', desc: 'Uploads verified non-renewal sales back to Google Ads using gclid.', syncable: false, oauth: false },
};

/** Settings card: encrypted OAuth/token auto-sync for GSC, Google/Meta ad spend, and server-side Conversion APIs. */
export function IntegrationsCard({ conn, onSynced }: { conn: Connection; onSynced: () => void }) {
	const [items, setItems] = useState<IntegrationItem[]>([]);
	const [editing, setEditing] = useState<IntegrationItem['provider'] | null>(null);
	const [cfg, setCfg] = useState<Record<string, string>>({});
	const [sec, setSec] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState('');
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

	const load = () => {
		apiFetch<{ integrations: IntegrationItem[] }>(conn, `/api/stats/sites/${encodeURIComponent(conn.siteId)}/integrations`)
			.then((r) => setItems(r.integrations))
			.catch((e: Error) => setMsg({ ok: false, text: e.message }));
	};
	useEffect(load, [conn.api, conn.token, conn.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

	const openEdit = (item: IntegrationItem) => {
		setEditing(editing === item.provider ? null : item.provider);
		setCfg({
			propertyUrl: item.config.propertyUrl ?? '',
			customerId: item.config.customerId ?? '',
			adAccountId: item.config.adAccountId ?? '',
			pixelId: item.config.pixelId ?? '',
			conversionAction: item.config.conversionAction ?? '',
			sourceLabel: item.config.sourceLabel ?? (item.provider === 'meta_ads' ? 'facebook.com' : 'google.com'),
		});
		setSec({});
		setMsg(null);
	};

	const save = async (provider: IntegrationItem['provider']) => {
		setBusy(provider);
		setMsg(null);
		try {
			const config = Object.fromEntries(Object.entries(cfg).filter(([, v]) => v.trim()));
			const secrets = Object.fromEntries(Object.entries(sec).filter(([, v]) => v.trim()));
			const res = await apiFetch<{ integrations: IntegrationItem[] }>(
				conn,
				`/api/stats/sites/${encodeURIComponent(conn.siteId)}/integrations/${provider}`,
				{ method: 'POST', body: JSON.stringify({ enabled: true, config, secrets }) },
			);
			setItems(res.integrations);
			setSec({});
			setEditing(null);
			setMsg({ ok: true, text: `${INTEGRATION_META[provider].title} saved.` });
		} catch (err) {
			setMsg({ ok: false, text: (err as Error).message });
		} finally {
			setBusy('');
		}
	};

	const runSync = async (provider: IntegrationItem['provider']) => {
		setBusy(`sync:${provider}`);
		setMsg(null);
		try {
			const res = await apiFetch<{ synced: number }>(
				conn,
				`/api/stats/sites/${encodeURIComponent(conn.siteId)}/integrations/${provider}/sync`,
				{ method: 'POST', body: JSON.stringify({ days: 7 }) },
			);
			setMsg({ ok: true, text: `Synced ${res.synced} rows from ${INTEGRATION_META[provider].title}.` });
			load();
			onSynced();
		} catch (err) {
			setMsg({ ok: false, text: (err as Error).message });
			load();
		} finally {
			setBusy('');
		}
	};

	const startOAuth = async (provider: IntegrationItem['provider']) => {
		setBusy(`oauth:${provider}`);
		setMsg(null);
		try {
			const res = await apiFetch<{ url: string }>(
				conn,
				`/api/stats/sites/${encodeURIComponent(conn.siteId)}/integrations/${provider}/oauth-start`,
				{ method: 'POST', body: '{}' },
			);
			location.href = res.url;
		} catch (err) {
			setMsg({ ok: false, text: (err as Error).message });
			setBusy('');
		}
	};

	const disconnect = async (provider: IntegrationItem['provider']) => {
		setBusy(`del:${provider}`);
		try {
			const res = await apiFetch<{ integrations: IntegrationItem[] }>(
				conn,
				`/api/stats/sites/${encodeURIComponent(conn.siteId)}/integrations/${provider}`,
				{ method: 'POST', body: JSON.stringify({ disconnect: true }) },
			);
			setItems(res.integrations);
			setEditing(null);
			setMsg({ ok: true, text: `${INTEGRATION_META[provider].title} disconnected.` });
		} catch (err) {
			setMsg({ ok: false, text: (err as Error).message });
		} finally {
			setBusy('');
		}
	};

	return (
		<Card title="Auto-sync & Conversion APIs" icon={<Link2 size={15} />}>
			<p className="mt-1 text-[13px] text-ink-2">
				Automate Search Console keywords, Google/Meta ad spend imports, and server-side purchase uploads (CAPI) back to ad bidding models. Credentials are encrypted with AES-GCM.
			</p>
			<div className="mt-3 divide-y divide-line">
				{items.map((item) => {
					const meta = INTEGRATION_META[item.provider];
					const badge = item.lastStatus === 'error'
						? 'bg-down/10 text-down'
						: item.hasSecret || item.enabled
							? 'bg-up/10 text-up'
							: 'bg-band text-ink-3';
					const statusText = item.lastStatus === 'error' ? 'Error' : item.hasSecret || item.enabled ? 'Connected' : 'Off';
					return (
						<div key={item.provider} className="py-3">
							<div className="flex flex-wrap items-center gap-2">
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2">
										<span className="text-[13.5px] font-medium text-ink">{meta.title}</span>
										<span className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] uppercase ${badge}`}>{statusText}</span>
									</div>
									<p className="text-[12px] text-ink-3">
										{item.lastError || meta.desc}
										{item.lastSyncedAt ? ` · Last synced ${new Date(item.lastSyncedAt * 1000).toISOString().slice(0, 10)}` : ''}
									</p>
								</div>
								<div className="flex items-center gap-2 text-[12px]">
									{meta.syncable && item.hasSecret && (
										<button
											type="button"
											className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-ink-2 hover:text-ink"
											disabled={busy === `sync:${item.provider}`}
											onClick={() => void runSync(item.provider)}
										>
											<RefreshCw size={11} aria-hidden="true" />
											{busy === `sync:${item.provider}` ? 'Syncing…' : 'Sync'}
										</button>
									)}
									{meta.oauth && item.oauthReady && (
										<button type="button" className="text-accent hover:underline" disabled={busy === `oauth:${item.provider}`} onClick={() => void startOAuth(item.provider)}>
											Connect OAuth
										</button>
									)}
									<button type="button" className="text-ink-2 hover:text-ink" onClick={() => openEdit(item)}>
										{editing === item.provider ? 'Close' : 'Configure'}
									</button>
								</div>
							</div>

							{editing === item.provider && (
								<form
									className="mt-3 space-y-2 rounded-lg bg-band/50 p-3"
									onSubmit={(e) => {
										e.preventDefault();
										void save(item.provider);
									}}
								>
									{item.provider === 'gsc' && (
										<input className={input} placeholder="Property URL (e.g. sc-domain:example.com)" value={cfg.propertyUrl ?? ''} onChange={(e) => setCfg({ ...cfg, propertyUrl: e.target.value })} />
									)}
									{(item.provider === 'google_ads' || item.provider === 'google_capi') && (
										<>
											<input className={input} placeholder="Customer ID (e.g. 123-456-7890)" value={cfg.customerId ?? ''} onChange={(e) => setCfg({ ...cfg, customerId: e.target.value })} />
											<input className={`${input} font-mono`} type="password" autoComplete="off" placeholder="Google Ads Developer Token (optional if set in env)" value={sec.developerToken ?? ''} onChange={(e) => setSec({ ...sec, developerToken: e.target.value })} />
										</>
									)}
									{item.provider === 'google_capi' && (
										<input className={input} placeholder="Conversion Action (customers/123/conversionActions/456)" value={cfg.conversionAction ?? ''} onChange={(e) => setCfg({ ...cfg, conversionAction: e.target.value })} />
									)}
									{item.provider === 'meta_ads' && (
										<input className={input} placeholder="Meta Ad Account ID (e.g. act_123456789)" value={cfg.adAccountId ?? ''} onChange={(e) => setCfg({ ...cfg, adAccountId: e.target.value })} />
									)}
									{item.provider === 'meta_capi' && (
										<input className={input} placeholder="Meta Pixel / Dataset ID" value={cfg.pixelId ?? ''} onChange={(e) => setCfg({ ...cfg, pixelId: e.target.value })} />
									)}
									{(item.provider === 'google_ads' || item.provider === 'meta_ads') && (
										<input className={input} placeholder="Source label in Sources table (e.g. google.com)" value={cfg.sourceLabel ?? ''} onChange={(e) => setCfg({ ...cfg, sourceLabel: e.target.value })} />
									)}
									{(item.provider === 'meta_ads' || item.provider === 'meta_capi') ? (
										<input className={`${input} font-mono`} type="password" autoComplete="off" placeholder={item.hasSecret ? 'Access token saved — paste to replace' : 'Meta access token'} value={sec.accessToken ?? ''} onChange={(e) => setSec({ ...sec, accessToken: e.target.value })} />
									) : (
										<input className={`${input} font-mono`} type="password" autoComplete="off" placeholder={item.hasSecret ? 'Refresh/access token saved — paste to replace' : 'Google OAuth refresh token (or use Connect OAuth)'} value={sec.refreshToken ?? ''} onChange={(e) => setSec({ ...sec, refreshToken: e.target.value })} />
									)}
									{meta.oauth && (
										<div className="grid gap-2 sm:grid-cols-2">
											<input className={`${input} font-mono`} placeholder="Optional BYO OAuth Client ID" value={sec.clientId ?? ''} onChange={(e) => setSec({ ...sec, clientId: e.target.value })} />
											<input className={`${input} font-mono`} type="password" autoComplete="off" placeholder="Optional BYO OAuth Client Secret" value={sec.clientSecret ?? ''} onChange={(e) => setSec({ ...sec, clientSecret: e.target.value })} />
										</div>
									)}
									<div className="flex items-center justify-between pt-1">
										<button className="btn btn-primary !py-1 !text-[12.5px]" disabled={busy === item.provider}>
											{busy === item.provider ? 'Saving…' : 'Save'}
										</button>
										{(item.hasSecret || item.enabled) && (
											<button type="button" className="text-[12px] text-down hover:underline" disabled={busy === `del:${item.provider}`} onClick={() => void disconnect(item.provider)}>
												Disconnect
											</button>
										)}
									</div>
								</form>
							)}
						</div>
					);
				})}
			</div>
			{msg && <p className={`mt-2 text-[13px] ${msg.ok ? 'text-up' : 'text-down'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</p>}
		</Card>
	);
}
