import { Component, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '@nanostores/react';
import {
	ArrowRight,
	BookOpen,
	Bot,
	CalendarDays,
	Camera,
	ChartColumn,
	Check,
	Copy,
	Download,
	FileText,
	Filter as FilterIcon,
	Gauge,
	Globe,
	Hourglass,
	Lightbulb,
	Link2,
	LogOut,
	MapPin,
	Monitor,
	Radio,
	Receipt,
	Route,
	Settings as SettingsIcon,
	Share2,
	Sparkles,
	StickyNote,
	Target,
	Timer,
	Trophy,
	Undo2,
	Users,
	X,
} from 'lucide-react';
import type { DashboardData, DashCustomRange, DashSale, FunnelStep, FunnelStepKind } from '@grosslytics/shared/dashboard';
import { DASH_DIMENSIONS, DASH_RANGES, DEFAULT_FUNNEL_STEPS, formatDuration, MAX_FUNNEL_STEPS, RETENTION_DAYS, sourceIcon } from '@grosslytics/shared/dashboard';
import { formatNativeMoney } from '@grosslytics/shared/money';
import { $dashboardFilters, setAttributionModel, setDateRange, setRevenueMode } from '../../stores/filterStore.js';
import { copyText } from '../../lib/clipboard';
import {
	apiFetch,
	fetchJourney,
	loadConnection,
	logout,
	rangeQuery,
	saveConnection,
	SESSION_EXPIRED_EVENT,
	useLiveSocket,
	useRemoteDashboard,
	type Connection,
	type SiteInfo,
} from './api';
import {
	buildChannelStory,
	describeChannel,
	keepRatePct,
	modeStamp,
	modelStamp,
	pickDefaultSpotlight,
	summarizeAiSearch,
} from './attribution-story';
import { Heatmap, MainChart, Milestones, MiniBars, ProfitBridge, type Point } from './charts';
import { ApiTokens, CloudBilling, Connect, FooterGate, InstallSnippet, PaymentWebhooks, SetupChecklist } from './connect';
import { isReleaseTag, RELEASES_URL } from '@grosslytics/shared/release';
import { buildDemo, DEMO_NOW, flag, journeyFor, type Dimension, type Filter, type Metric, type Mode, type Model, type Range } from './demo';
import { ATTRIBUTION_REASONS, gatewayLabel, JourneyDrawer, LiveFeed } from './live';
import { AdSpendCsv, AiConfigCard, AiCrawlers, AlertsManager, AnomalyBanner, ClickMap, GscImportCard, IntegrationsCard, PaymentsApiKeys, SearchKeywordsPanel, StripeAuditExport, StripeImport } from './extras';
import { AiAnalystDrawer } from './AiAnalystDrawer';
import { ShareCardStudio, type ShareStudioRequest } from './ShareCardStudio';
import { agoText, BarList, CurrencyContext, Delta, Panel, SourceIcon, compact, downloadCsv, num, useMoney, type ListRow } from './ui';

const MODELS = [
	{ id: 'first', label: 'First touch' },
	{ id: 'last', label: 'Last touch' },
	{ id: 'last_non_direct', label: 'Last non-direct' },
	{ id: 'linear', label: 'Linear' },
	{ id: 'time_decay', label: 'Time decay' },
] as const;
const MODES = [
	{ id: 'gross', label: 'Gross' },
	{ id: 'net', label: 'Net' },
	{ id: 'profit', label: 'After fees & ads' },
] as const;
const RANGES = (['24h', '7d', '30d', '90d', '12m'] as const).map((r) => ({ id: r, label: r.toUpperCase() }));
const BUCKET: Record<number, string> = { 3600: 'hour', 86400: 'day', 604800: 'week' };
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const shortDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Any two dates, up to a year apart. Native date inputs, so every browser brings its own calendar. */
function CustomRange({ value, onApply }: { value?: { from: string; to: string }; onApply: (from: string, to: string) => void }) {
	const [open, setOpen] = useState(false);
	const today = isoDay(new Date());
	const [from, setFrom] = useState(value?.from ?? isoDay(new Date(Date.now() - 13 * 86_400_000)));
	const [to, setTo] = useState(value?.to ?? today);
	const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
	const error = !(days >= 1) ? 'The end date is before the start date.' : days > 366 ? 'Pick a year or less.' : '';
	const field = 'rounded-lg bg-band px-2 py-1 font-mono text-[12px] ring-1 ring-line';
	return (
		<div className="relative">
			<button
				type="button"
				className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors hover:bg-band ${value ? 'bg-band font-medium text-ink ring-1 ring-line' : 'text-ink-2 hover:text-ink'}`}
				aria-expanded={open}
				aria-pressed={!!value}
				onClick={() => setOpen(!open)}
			>
				<CalendarDays size={13} aria-hidden="true" />
				{value ? `${shortDay(value.from)} – ${shortDay(value.to)}` : 'Custom'}
			</button>
			{open && (
				<form
					className="absolute left-0 top-full z-50 mt-2 w-64 space-y-2 rounded-xl border border-line-strong bg-card p-3 text-[13px] shadow-lg xl:left-auto xl:right-0"
					onSubmit={(e) => {
						e.preventDefault();
						if (error) return;
						onApply(from, to);
						setOpen(false);
					}}
				>
					<label className="flex items-center justify-between gap-2 text-ink-2">
						From <input className={field} type="date" value={from} max={today} onChange={(e) => setFrom(e.target.value)} required />
					</label>
					<label className="flex items-center justify-between gap-2 text-ink-2">
						To <input className={field} type="date" value={to} max={today} onChange={(e) => setTo(e.target.value)} required />
					</label>
					{error && (
						<p className="text-[12px] text-down" role="alert">
							{error}
						</p>
					)}
					<div className="flex justify-end gap-2 pt-1">
						<button type="button" className="btn btn-quiet !px-2.5 !py-1 !text-[13px]" onClick={() => setOpen(false)}>
							Cancel
						</button>
						<button className="btn btn-primary !px-2.5 !py-1 !text-[13px]" disabled={!!error}>
							Apply
						</button>
					</div>
				</form>
			)}
		</div>
	);
}

const FUNNEL_KINDS: ReadonlyArray<{ id: FunnelStepKind; label: string }> = [
	{ id: 'visit', label: 'Visited site' },
	{ id: 'page', label: 'Viewed page' },
	{ id: 'goal', label: 'Goal' },
	{ id: 'scroll', label: 'Scrolled ≥ %' },
	{ id: 'payment', label: 'Paid' },
];

function FunnelEditor({ initial, onSave, onCancel }: { initial: readonly FunnelStep[]; onSave: (steps: FunnelStep[]) => Promise<void>; onCancel: () => void }) {
	const [steps, setSteps] = useState<FunnelStep[]>(() => initial.map((s) => ({ ...s })));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const field = 'rounded-lg bg-band px-2 py-1 text-[12px] text-ink ring-1 ring-line';
	const update = (i: number, patch: Partial<FunnelStep>) => setSteps((list) => list.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
	const move = (i: number, dir: -1 | 1) => setSteps((list) => {
		const j = i + dir;
		if (j < 0 || j >= list.length) return list;
		const next = [...list];
		[next[i], next[j]] = [next[j]!, next[i]!];
		return next;
	});
	const addStep = () => setSteps((list) => {
		const step: FunnelStep = { label: 'New step', kind: 'page', match: '/' };
		return list.at(-1)?.kind === 'payment' ? [...list.slice(0, -1), step, list.at(-1)!] : [...list, step];
	});
	const submit = async (next: FunnelStep[]) => {
		setBusy(true);
		setError('');
		try {
			await onSave(next);
			onCancel();
		} catch (e) {
			setError((e as Error).message || 'Could not save funnel.');
		} finally {
			setBusy(false);
		}
	};
	return (
		<form
			className="space-y-2.5 px-3 pb-2 text-[12px]"
			onSubmit={(e) => {
				e.preventDefault();
				submit(steps);
			}}
		>
			{steps.map((s, i) => (
				<div key={i} className="space-y-1.5 rounded-lg border border-line bg-band/40 p-2">
					<div className="flex items-center gap-1.5">
						<input
							className={`${field} min-w-0 flex-1`}
							value={s.label}
							onChange={(e) => update(i, { label: e.target.value })}
							placeholder="Step label"
							aria-label={`Step ${i + 1} label`}
							required
							maxLength={60}
						/>
						<select
							className={field}
							value={s.kind}
							onChange={(e) => update(i, { kind: e.target.value as FunnelStepKind, match: e.target.value === 'page' ? s.match || '/pricing' : e.target.value === 'scroll' ? s.match || '50' : undefined })}
							aria-label={`Step ${i + 1} type`}
						>
							{FUNNEL_KINDS.map((k) => (
								<option key={k.id} value={k.id}>
									{k.label}
								</option>
							))}
						</select>
						<button type="button" className="rounded px-1 text-ink-3 hover:text-ink disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move step ${i + 1} up`}>
							↑
						</button>
						<button type="button" className="rounded px-1 text-ink-3 hover:text-ink disabled:opacity-30" disabled={i === steps.length - 1} onClick={() => move(i, 1)} aria-label={`Move step ${i + 1} down`}>
							↓
						</button>
						{steps.length > 2 && (
							<button type="button" className="rounded p-1 text-ink-3 hover:text-down" onClick={() => setSteps((l) => l.filter((_, idx) => idx !== i))} aria-label={`Remove step ${i + 1}`}>
								<X size={13} />
							</button>
						)}
					</div>
					{(s.kind === 'page' || s.kind === 'goal' || s.kind === 'scroll') && (
						<input
							className={`${field} w-full font-mono`}
							value={s.match ?? ''}
							onChange={(e) => update(i, { match: e.target.value })}
							placeholder={s.kind === 'page' ? 'Path prefix, e.g. /plans' : s.kind === 'scroll' ? 'Minimum scroll %, e.g. 50' : 'Goal name (blank = any goal)'}
							aria-label={`Step ${i + 1} match`}
							required={s.kind === 'page' || s.kind === 'scroll'}
							maxLength={200}
						/>
					)}
				</div>
			))}
			{error && (
				<p className="text-down" role="alert">
					{error}
				</p>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
				<div className="flex gap-2">
					{steps.length < MAX_FUNNEL_STEPS && (
						<button type="button" className="text-accent hover:underline" onClick={addStep}>
							+ Add step
						</button>
					)}
					<button type="button" className="text-ink-3 hover:text-ink hover:underline" disabled={busy} onClick={() => submit([])}>
						Reset
					</button>
				</div>
				<div className="flex gap-1.5">
					<button type="button" className="btn btn-quiet !px-2 !py-1 !text-[12px]" onClick={onCancel}>
						Cancel
					</button>
					<button className="btn btn-primary !px-2.5 !py-1 !text-[12px]" disabled={busy}>
						{busy ? 'Saving…' : 'Save'}
					</button>
				</div>
			</div>
		</form>
	);
}

const MODE_LABEL: Record<Mode, string> = { gross: 'Gross revenue', net: 'Net revenue', profit: 'After fees & ad spend' };
const MODE_SHORT: Record<Mode, string> = { gross: 'Gross', net: 'Net', profit: 'Profit' };
const RETENTION_LABEL: Record<number, string> = { 0: 'forever', 730: '2 years', 365: '1 year', 180: '6 months', 90: '90 days' };
const DIM_LABEL: Record<Dimension, string> = {
	source: 'Source',
	page: 'Page',
	country: 'Country',
	device: 'Device',
	campaign: 'Campaign',
	medium: 'Medium',
	category: 'Category',
	browser: 'Browser',
	os: 'OS',
	city: 'City',
	gateway: 'Gateway',
	plan: 'Plan',
};

type Source = 'demo' | 'api';

function Segmented<T extends string>(props: { label: string; value: T; options: ReadonlyArray<{ id: T; label: string }>; onChange: (v: T) => void; className?: string }) {
	return (
		<div className={`seg ${props.className ?? ''}`} role="group" aria-label={props.label}>
			{props.options.map((o) => (
				<button key={o.id} type="button" aria-pressed={props.value === o.id} onClick={() => props.onChange(o.id)}>
					{o.label}
				</button>
			))}
		</div>
	);
}

/** Segmented control that becomes a dropdown on phones, where its options don't fit on one line. */
function Choice<T extends string>(props: Parameters<typeof Segmented<T>>[0]) {
	return (
		<>
			<select className="btn-ledger min-w-0 flex-[1_1_40%] !py-1.5 !text-[12.5px] sm:hidden" aria-label={props.label} value={props.value} onChange={(e) => props.onChange(e.target.value as T)}>
				{props.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
			</select>
			<Segmented {...props} className="max-sm:hidden" />
		</>
	);
}

const bucketLabel = (t: number, step: number, timeZone: string) =>
	step < 86400
		? new Date(t * 1000).toLocaleTimeString('en-US', { hour: 'numeric', timeZone })
		: new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone });

const timeZones = (current: string) => [...new Set(['UTC', current, ...Intl.supportedValuesOf('timeZone')])];

/** Parse URL search params into initial dashboard query settings for shareable deep links. */
function readUrlState(): { range?: Range; custom?: DashCustomRange; model?: Model; mode?: Mode; filters: Filter[] } {
	if (typeof location === 'undefined') return { filters: [] };
	const p = new URLSearchParams(location.search);
	const rawRange = p.get('range');
	const range = rawRange && (DASH_RANGES as readonly string[]).includes(rawRange) ? (rawRange as Range) : undefined;
	const from = p.get('from');
	const to = p.get('to');
	const isoRe = /^\d{4}-\d{2}-\d{2}$/;
	const custom = range === 'custom' && from && to && isoRe.test(from) && isoRe.test(to) ? { from, to } : undefined;
	const rawModel = p.get('model');
	const model = rawModel === 'first' || rawModel === 'last' || rawModel === 'linear' || rawModel === 'last_non_direct' || rawModel === 'time_decay' ? rawModel : undefined;
	const rawMode = p.get('mode');
	const mode = rawMode === 'gross' || rawMode === 'net' || rawMode === 'profit' ? rawMode : undefined;
	const filters: Filter[] = DASH_DIMENSIONS.flatMap((dim) => {
		const value = p.get(dim);
		return value ? [{ dim, value }] : [];
	});
	return { range: range === 'custom' && !custom ? undefined : range, custom, model, mode, filters };
}

/**
 * The dashboard. `source` picks the data: the sample dashboard or the owner's API (/app).
 * `publicDemo` renders the sample dataset using the public share-page chrome (used by `/share/demo`).
 */
class DashboardErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
	state: { error: Error | null } = { error: null };
	static getDerivedStateFromError(error: Error) {
		return { error };
	}
	render() {
		if (!this.state.error) return this.props.children;
		return (
			<div className="mx-auto mt-10 max-w-[460px] rounded-xl bg-card p-7 text-center ring-1 ring-line" role="alert">
				<h2 className="text-[18px] font-semibold">Workspace failed to load</h2>
				<p className="mt-2 text-[13.5px] text-ink-2">{this.state.error.message || 'An unexpected error occurred while rendering this view.'}</p>
				<button type="button" className="btn btn-primary mt-5" onClick={() => location.reload()}>Reload workspace</button>
			</div>
		);
	}
}

export default function DashboardIsland({
	site = 'acme.io',
	variant = 'full',
	source = 'demo',
	publicDemo = false,
}: {
	site?: string;
	variant?: 'full' | 'preview';
	source?: Source;
	publicDemo?: boolean;
}) {
	if (source === 'api') return <DashboardErrorBoundary><OwnerDashboard variant={variant} /></DashboardErrorBoundary>;
	return <Workspace site={site} variant={variant} source={source} publicDemo={publicDemo} />;
}

const ADD_SITE = '__add_site';

function ReleaseNotice({ api }: { api: string }) {
	const [release, setRelease] = useState<{ version: string; latest?: string } | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		fetch(`${api.replace(/\/$/, '')}/api/release?check=1`, { signal: controller.signal, cache: 'no-cache' })
			.then((response) => (response.ok ? response.json() : null))
			.then(setRelease, () => {});
		return () => controller.abort();
	}, [api]);
	if (!release?.version) return null;
	return (
		<aside className="mx-auto mt-4 max-w-7xl px-5 font-mono text-[12px] text-ink-3" aria-label="Installed version">
			<span>Grosslytics {release.version}</span>
			{isReleaseTag(release.latest) && (
				<span>
					{' '}
					·{' '}
					<a className="text-accent underline" href={`${RELEASES_URL}/tag/${release.latest}`}>
						{release.latest} release notes
					</a>
					. Run <code>npx grosslytics@latest update</code>.
				</span>
			)}
		</aside>
	);
}

function OwnerDashboard({ variant }: { variant: 'full' | 'preview' }) {
	const [conn, setConn] = useState<Connection | null | undefined>(undefined);
	const [sites, setSites] = useState<SiteInfo[] | null>(null);
	const [picking, setPicking] = useState(false);
	const [sessionError, setSessionError] = useState('');
	const lockSite = useCallback(
		(siteId: string) =>
			setSites((list) =>
				list?.some((site) => site.id === siteId && !site.locked) ? list.map((site) => (site.id === siteId ? { ...site, locked: true } : site)) : list,
			),
		[],
	);
	useEffect(() => setConn(new URLSearchParams(location.search).has('signup') ? null : loadConnection()), []);
	useEffect(() => {
		if (!conn || conn.token) return;
		const onExpired = () => {
			setSessionError('Your session has ended. Sign in again.');
			setSites(null);
			setPicking(false);
			setConn(null);
		};
		window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
		return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
	}, [conn]);
	useEffect(() => {
		if (!conn) return;
		const controller = new AbortController();
		apiFetch<{ sites: SiteInfo[] }>(conn, '/api/stats/sites', { signal: controller.signal }).then(
			(r) => {
				if (!controller.signal.aborted) setSites(r.sites);
			},
			() => {
				if (!controller.signal.aborted && (conn.token || loadConnection())) setSites([]);
			},
		);
		return () => controller.abort();
	}, [conn?.api, conn?.token, conn?.siteId]); // eslint-disable-line react-hooks/exhaustive-deps

	const connect = (c: Connection | null) => {
		saveConnection(c);
		if (c?.api !== conn?.api || c?.token !== conn?.token || c?.siteId !== conn?.siteId) setSites(null);
		setSessionError('');
		setConn(c);
		setPicking(false);
	};
	if (conn === undefined) return <p className="px-5 pt-14 text-center text-[13px] text-ink-3" role="status">Loading workspace…</p>;
	if (!conn) return <div className="px-5 pt-10"><Connect onConnect={connect} initialError={sessionError} /></div>;
	if (!sites) return <p className="px-5 pt-10 text-center text-[13px] text-ink-3" role="status">Checking your sites…</p>;
	const current = sites.find((s) => s.id === conn.siteId);
	if (picking || !current || current.planPaused) {
		const canReturn = current && !current.planPaused;
		return <div className="px-5 pt-10"><Connect start={conn} onConnect={connect} onCancel={canReturn ? () => setPicking(false) : undefined} onSignOut={() => connect(null)} /></div>;
	}
	const release = <ReleaseNotice key={conn.api} api={conn.api} />;
	if (current?.locked) {
		return (
			<>
				{release}
				<div className="px-5 pt-10">
					<FooterGate
						key={current.id}
						conn={conn}
						site={current}
						onVerified={() => setSites((list) => list?.map((s) => (s.id === conn.siteId ? { ...s, locked: false } : s)) ?? null)}
						onSwitch={() => setPicking(true)}
					/>
				</div>
			</>
		);
	}
	return (
		<>
			{release}
			{!conn.token && <CloudBilling />}
			<Workspace
				key={JSON.stringify([conn.api, conn.token, conn.siteId, current?.timezone])}
				site={current?.domain ?? conn.siteId}
				variant={variant}
				source="api"
				conn={conn}
				sites={sites}
				onSite={(siteId) => (siteId === ADD_SITE ? setPicking(true) : connect({ ...conn, siteId }))}
				onDisconnect={async () => {
					if (!conn.token) await logout(conn.api);
					connect(null);
				}}
				shared={!!current?.shared}
				verifyDomain={current?.verifyDomain}
				onShare={async (enabled) => {
					await apiFetch(conn, `/api/stats/sites/${conn.siteId}/share`, { method: 'POST', body: JSON.stringify({ enabled }) });
					setSites((list) => list?.map((s) => (s.id === conn.siteId ? { ...s, shared: enabled ? 1 : 0 } : s)) ?? null);
				}}
				timezone={current?.timezone}
				onTimezone={async (timezone) => {
					await apiFetch(conn, `/api/stats/sites/${conn.siteId}/timezone`, { method: 'POST', body: JSON.stringify({ timezone }) });
					setSites((list) => list?.map((s) => (s.id === conn.siteId ? { ...s, timezone } : s)) ?? null);
				}}
				retention={current?.retention ?? 0}
				onRetention={async (days) => {
					await apiFetch(conn, `/api/stats/sites/${conn.siteId}/retention`, { method: 'POST', body: JSON.stringify({ days }) });
					setSites((list) => list?.map((s) => (s.id === conn.siteId ? { ...s, retention: days } : s)) ?? null);
				}}
				payments={current?.payments}
				onPayments={(payments) => setSites((list) => list?.map((s) => (s.id === conn.siteId ? { ...s, payments } : s)) ?? null)}
				onFooterLocked={lockSite}
			/>
		</>
	);
}

/** Public share settings & live badge embed kit inside Owner Settings. */
function PublicShareSettings(props: {
	site: string;
	siteId: string;
	shared: boolean;
	verifyDomain?: boolean;
	onToggle: (enabled: boolean) => void;
	onOpenStudio: () => void;
}) {
	const [copied, setCopied] = useState<'url' | 'html' | 'md' | ''>('');
	const [badgeTheme, setBadgeTheme] = useState<'light' | 'dark'>('light');
	const origin = typeof location !== 'undefined' ? location.origin : 'https://grosslytics.com';
	const shareUrl = `${origin}/share/${encodeURIComponent(props.site)}`;
	const badgeUrl = `${origin}/badge/${encodeURIComponent(props.site)}.svg${badgeTheme === 'dark' ? '?theme=dark' : ''}`;
	const htmlSnippet = `<a href="${shareUrl}" target="_blank" rel="noopener"><img src="${badgeUrl}" alt="Public net revenue for ${props.site} on Grosslytics" height="32" /></a>`;
	const mdSnippet = `[![Public revenue on Grosslytics](${badgeUrl})](${shareUrl})`;

	const copy = async (kind: 'url' | 'html' | 'md', text: string) => {
		if (!(await copyText(text))) return;
		setCopied(kind);
		setTimeout(() => setCopied((c) => (c === kind ? '' : c)), 1800);
	};

	return (
		<div className="space-y-3 rounded-[10px] border border-line bg-band/55 p-3.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<label className="flex cursor-pointer items-center gap-2.5 text-[13.5px] font-medium text-ink">
					<input type="checkbox" className="accent-[var(--accent)]" checked={props.shared} onChange={(e) => props.onToggle(e.target.checked)} />
					Public revenue-attribution page
				</label>
				<button type="button" onClick={props.onOpenStudio} className="btn-ledger inline-flex items-center gap-1.5 !py-1 !text-[12px]">
					<Camera size={13} aria-hidden="true" />
					Create share card
				</button>
			</div>

			<p className="text-[12.5px] text-ink-2">
				Share rounded monthly net revenue at{' '}
				<a className="font-mono text-accent hover:underline" href={`/share/${props.site}`}>
					/share/{props.site}
				</a>
				. The public page shows one monthly total when it includes at least five distinct buyers.
			</p>

			{props.verifyDomain && !props.shared && (
				<p className="rounded-lg bg-card px-3 py-2 font-mono text-[12px] text-ink-2 ring-1 ring-line">
					Add a DNS TXT record at <code>_grosslytics.{props.site}</code> with value <code>{props.siteId}</code>, then enable above.
				</p>
			)}

			{props.shared && (
				<div className="space-y-3 border-t border-line pt-3">
					<div className="flex flex-wrap items-center gap-2">
						<code className="min-w-0 flex-1 truncate rounded-lg bg-card px-2.5 py-1.5 font-mono text-[12px] text-ink ring-1 ring-line">{shareUrl}</code>
						<button type="button" onClick={() => copy('url', shareUrl)} className="btn-ledger inline-flex items-center gap-1.5 !py-1.5 !text-[12px]">
							{copied === 'url' ? <Check size={13} className="text-accent" /> : <Link2 size={13} />}
							{copied === 'url' ? 'Copied' : 'Copy link'}
						</button>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-card p-3 ring-1 ring-line">
						<div className="flex items-center gap-3">
							<img
								src={`/badge/${encodeURIComponent(props.site)}.svg?v=4${badgeTheme === 'dark' ? '&theme=dark' : ''}`}
								alt={`Public net revenue badge for ${props.site}`}
								height={32}
								className="h-8 w-auto"
							/>
							<div className="seg" role="group" aria-label="Badge theme">
								<button type="button" aria-pressed={badgeTheme === 'light'} onClick={() => setBadgeTheme('light')}>
									Paper
								</button>
								<button type="button" aria-pressed={badgeTheme === 'dark'} onClick={() => setBadgeTheme('dark')}>
									Ink
								</button>
							</div>
						</div>
						<div className="flex items-center gap-2">
							<button type="button" onClick={() => copy('html', htmlSnippet)} className="btn-ledger inline-flex items-center gap-1 !py-1 !text-[12px]">
								{copied === 'html' ? <Check size={12} className="text-accent" /> : <Copy size={12} />}
								{copied === 'html' ? 'Copied' : 'HTML'}
							</button>
							<button type="button" onClick={() => copy('md', mdSnippet)} className="btn-ledger inline-flex items-center gap-1 !py-1 !text-[12px]">
								{copied === 'md' ? <Check size={12} className="text-accent" /> : <Copy size={12} />}
								{copied === 'md' ? 'Copied' : 'Markdown'}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}

function Workspace(props: {
	site: string;
	variant: 'full' | 'preview';
	source: Source;
	publicDemo?: boolean;
	conn?: Connection;
	sites?: SiteInfo[];
	onSite?: (id: string) => void;
	onDisconnect?: () => Promise<void>;
	payments?: string[];
	onPayments?: (payments: string[]) => void;
	shared?: boolean;
	verifyDomain?: boolean;
	onShare?: (enabled: boolean) => Promise<void>;
	timezone?: string;
	onTimezone?: (timezone: string) => Promise<void>;
	retention?: number;
	onRetention?: (days: number) => Promise<void>;
	onFooterLocked?: (siteId: string) => void;
}) {
	const { site, variant, source, conn, publicDemo = false } = props;
	const isPublicView = publicDemo;
	const page = variant === 'full' && !isPublicView;
	const f = useStore($dashboardFilters);
	const range = f.dateRange as Range;
	const custom = range === 'custom' ? f.custom : undefined;
	const model = f.attributionModel as Model;
	const mode = f.revenueMode as Mode;

	const [metric, setMetric] = useState<Metric>('revenue');
	const [compare, setCompare] = useState(true);
	const [filters, setFilters] = useState<Filter[]>(() => (isPublicView ? readUrlState().filters : []));
	const [tabs, setTabs] = useState({ sources: 'referrers', pages: 'top', geo: 'countries', tech: 'devices' });
	const [sorts, setSorts] = useState<Record<string, 'visitors' | 'revenue'>>({});
	const [sale, setSale] = useState<DashSale | null>(null);
	const [refresh, setRefresh] = useState(0);
	const [demoOnline, setDemoOnline] = useState(27);
	const [spotlightKey, setSpotlightKey] = useState<string | null>(null);
	const [studioReq, setStudioReq] = useState<ShareStudioRequest | null>(null);
	const [studioOpen, setStudioOpen] = useState(false);
	const [askOpen, setAskOpen] = useState(false);
	const [editingFunnel, setEditingFunnel] = useState(false);
	const setupDismissKey = conn ? `gl_setup_dismissed_${conn.siteId}` : '';
	const [setupDismissed, setSetupDismissed] = useState(() => {
		try {
			return typeof localStorage !== 'undefined' && !!setupDismissKey && localStorage.getItem(setupDismissKey) === '1';
		} catch {
			return false;
		}
	});

	const openStudio = useCallback((req?: ShareStudioRequest) => {
		setStudioReq(req ?? null);
		setStudioOpen(true);
	}, []);

	// Sync initial query string on public share pages (/share/[domain]?source=chatgpt.com+(AI)&range=30d...)
	const urlInitialized = useRef(false);
	useEffect(() => {
		if (!isPublicView || urlInitialized.current) return;
		urlInitialized.current = true;
		const parsed = readUrlState();
		if (parsed.range) setDateRange(parsed.range, parsed.custom);
		if (parsed.model) setAttributionModel(parsed.model);
		if (parsed.mode) setRevenueMode(parsed.mode);
		if (parsed.filters.length > 0) setFilters(parsed.filters);
	}, [isPublicView]);

	// Keep the browser URL synchronized on public share pages so copying the address bar shares exact state
	useEffect(() => {
		if (!isPublicView || typeof location === 'undefined') return;
		const p = new URLSearchParams();
		if (range !== '30d') p.set('range', range);
		if (range === 'custom' && custom) {
			p.set('from', custom.from);
			p.set('to', custom.to);
		}
		if (model !== 'first') p.set('model', model);
		if (mode !== 'net') p.set('mode', mode);
		for (const x of filters) p.set(x.dim, x.value);
		const qs = p.toString();
		const next = `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`;
		if (next !== `${location.pathname}${location.search}${location.hash}`) {
			history.replaceState(null, '', next);
		}
	}, [isPublicView, range, custom, model, mode, filters]);

	// Allow the SSR share masthead button ("Share chart card") to open the studio inside this island
	useEffect(() => {
		const onExternalOpen = (e: Event) => {
			const detail = (e as CustomEvent<ShareStudioRequest | undefined>).detail;
			openStudio(detail);
		};
		window.addEventListener('grosslytics:open-share-studio', onExternalOpen);
		return () => window.removeEventListener('grosslytics:open-share-studio', onExternalOpen);
	}, [openStudio]);

	const [view, setViewState] = useState<'dashboard' | 'settings'>(() => (typeof location !== 'undefined' && location.hash === '#settings' ? 'settings' : 'dashboard'));
	const setView = (v: 'dashboard' | 'settings') => {
		setViewState(v);
		history.replaceState(null, '', v === 'settings' ? '#settings' : location.pathname + location.search);
	};
	const [notice, setNotice] = useState('');
	const [signingOut, setSigningOut] = useState(false);
	const act = async (fn: () => Promise<unknown>) => {
		setNotice('');
		try {
			await fn();
		} catch (err) {
			setNotice((err as Error).message || 'That did not save. Try again.');
		}
	};
	const signOut = async () => {
		if (!props.onDisconnect || signingOut) return;
		setSigningOut(true);
		await act(props.onDisconnect);
		setSigningOut(false);
	};

	const q = { range, custom, model, mode, filters };
	const demo = useMemo(() => (source === 'demo' ? buildDemo(range, model, mode, filters, custom) : null), [source, range, model, mode, filters, custom]);
	const remote = useRemoteDashboard(source === 'api' && conn ? { conn } : null, q, refresh);
	useEffect(() => {
		if (remote.footer && conn) props.onFooterLocked?.(conn.siteId);
	}, [remote.footer, conn?.siteId, props.onFooterLocked]);
	const d: DashboardData | null = demo ?? (remote.footer ? null : remote.data);
	const money = useMoney(d?.currency);

	const showLive = !isPublicView;
	const live = useLiveSocket(source === 'api' ? (conn ?? null) : null);
	useEffect(() => {
		if (source !== 'demo' || publicDemo) return;
		const t = setInterval(() => setDemoOnline((n) => Math.max(14, Math.min(48, n + (Math.random() > 0.5 ? 1 : -1)))), 4000);
		return () => clearInterval(t);
	}, [source, publicDemo]);
	const online = source === 'demo' ? demoOnline : (live.online ?? 0);

	const saleCount = live.sales;
	const lastSales = useRef(saleCount);
	useEffect(() => {
		if (saleCount > lastSales.current) setRefresh((r) => r + 1);
		lastSales.current = saleCount;
	}, [saleCount]);

	useEffect(() => {
		if (source !== 'api') return;
		let stale = false;
		const every = range === '24h' || range === '7d' ? 60_000 : range === '30d' ? 300_000 : 900_000;
		const t = setInterval(() => (document.hidden ? (stale = true) : setRefresh((r) => r + 1)), every);
		const onShow = () => {
			if (!document.hidden && stale) (stale = false), setRefresh((r) => r + 1);
		};
		document.addEventListener('visibilitychange', onShow);
		return () => {
			clearInterval(t);
			document.removeEventListener('visibilitychange', onShow);
		};
	}, [source, range]);

	const closeSale = useCallback(() => setSale(null), []);
	const loadJourney = useCallback(async (s: DashSale) => (source === 'api' && conn ? fetchJourney(conn, s) : journeyFor(s.id)), [source, conn]);

	if (!d) {
		return (
			<div className={page ? 'mx-auto mt-6 max-w-7xl px-5' : ''}>
				<div className="ledger-panel p-10 text-center">
					{remote.error ? (
						<>
							<p className="text-[15px] text-ink-2" role="alert">
								{remote.error}
							</p>
							<div className="mt-4 flex justify-center gap-2">
								<button type="button" className="btn btn-primary" onClick={() => setRefresh((r) => r + 1)}>
									Try again
								</button>
								{props.onDisconnect && (
									<button type="button" className="btn btn-quiet" disabled={signingOut} onClick={signOut}>
										{signingOut ? 'Signing out…' : conn?.token ? 'Change connection' : 'Sign out'}
									</button>
								)}
							</div>
							{notice && <p className="mt-3 text-[13px] text-down" role="alert">{notice}</p>}
						</>
					) : (
						<p className="font-mono text-[13px] text-ink-3">Loading {site} ledger…</p>
					)}
				</div>
			</div>
		);
	}

	const pick = (dim: Dimension) => (value: string) =>
		setFilters((list) => {
			const same = list.find((x) => x.dim === dim);
			const rest = list.filter((x) => x.dim !== dim);
			return same?.value === value ? rest : [...rest, { dim, value }];
		});
	const activeOf = (dim: Dimension) => filters.find((x) => x.dim === dim)?.value;
	const sortOf = (id: string) => sorts[id] ?? 'revenue';
	const setSort = (id: string) => (s: 'visitors' | 'revenue') => setSorts((m) => ({ ...m, [id]: s }));
	const setTab = (k: keyof typeof tabs) => (v: string) => setTabs((t) => ({ ...t, [k]: v }));

	const shownMode = mode === 'profit' && !d.adSpendAvailable ? 'net' : mode;
	const t = d.totals;
	const s = d.series;
	const conv = t.visitors ? t.sales / t.visitors : 0;
	const prevConv = d.prev.visitors ? d.prev.sales / d.prev.visitors : 0;
	const rpv = t.revenue / Math.max(1, t.visitors);
	const prevRpv = d.prev.revenue / Math.max(1, d.prev.visitors);
	const keepPct = keepRatePct(t.gross, t.revenue);
	const avgOrder = t.sales > 0 ? t.revenue / t.sales : 0;

	const notes = new Map<number, NonNullable<Point['notes']>>();
	for (const a of d.annotations) {
		const i = Math.floor((a.at - s.start) / s.step);
		if (i < 0 || i >= s.n) continue;
		const date = new Date(a.at * 1000).toLocaleString('en-US', {
			month: 'short', day: 'numeric', year: 'numeric',
			...(s.step < 86400 && { hour: 'numeric', minute: '2-digit' }),
			timeZone: d.timezone || 'UTC',
		});
		const note = { text: a.label, date };
		const bucket = notes.get(i);
		if (bucket) bucket.push(note);
		else notes.set(i, [note]);
	}
	const format: Record<Metric, (v: number) => string> = {
		visitors: (v) => compact(v),
		revenue: (v) => money(v),
		rpv: (v) => money(v, 2),
		conversion: (v) => `${v.toFixed(2)}%`,
	};
	const METRIC_SHORT: Record<Metric, string> = { visitors: 'Visitors', revenue: MODE_SHORT[shownMode], rpv: 'Per visitor', conversion: 'Conversion' };
	const markSales = s.sales.filter((x) => Math.round(x) >= 1).length <= s.n / 2;
	const points: Point[] = Array.from({ length: s.n }, (_, i) => {
		const v = s.visitors[i]!;
		const pv = s.prevVisitors[i]!;
		const by: Record<Metric, [number, number]> = {
			visitors: [v, pv],
			revenue: [s.revenue[i]!, s.prevRevenue[i]!],
			rpv: [s.revenue[i]! / Math.max(1, v), s.prevRevenue[i]! / Math.max(1, pv)],
			conversion: [(s.sales[i]! / Math.max(1, v)) * 100, (s.prevSales[i]! / Math.max(1, pv)) * 100],
		};
		const rows = (['visitors', 'revenue', 'conversion', 'rpv'] as const)
			.filter((m) => m !== metric)
			.map((m): [string, string] => [METRIC_SHORT[m], format[m](by[m][0])]);
		rows.push(['Sales', num(s.sales[i]!)]);
		return { label: bucketLabel(s.start + i * s.step, s.step, d.timezone || 'UTC'), notes: notes.get(i), value: by[metric][0], prev: by[metric][1], rows, sales: markSales ? Math.round(s.sales[i]!) : 0 };
	});

	const unit = BUCKET[s.step] ?? 'day';
	const bestAt = points.reduce((b, p, i) => (p.value > points[b]!.value ? i : b), 0);
	const average = metric === 'visitors' || metric === 'revenue' ? points.reduce((a, p) => a + p.value, 0) / Math.max(1, s.n) : null;
	const csvTime = (ts: number) => new Date(ts * 1000).toLocaleString('sv-SE', { timeZone: d.timezone || 'UTC' }).slice(0, s.step < 86400 ? 16 : 10);
	const fileName = (what: string) => `${site}-${what}-${custom ? `${custom.from}_${custom.to}` : range}.csv`;
	const exportSeries = () =>
		downloadCsv(fileName('over-time'), [
			[s.step < 86400 ? 'hour' : s.step > 86400 ? 'week starting' : 'date', 'visitors', `${MODE_LABEL[shownMode].toLowerCase()} (${d.currency})`, 'sales', 'previous visitors', 'previous revenue', 'previous sales'],
			...Array.from({ length: s.n }, (_, i) => [csvTime(s.start + i * s.step), s.visitors[i]!, (s.revenue[i]! / 100).toFixed(2), +s.sales[i]!.toFixed(2), s.prevVisitors[i]!, (s.prevRevenue[i]! / 100).toFixed(2), +s.prevSales[i]!.toFixed(2)]),
		]);
	const exportRows = (what: string, rows: ListRow[]) =>
		downloadCsv(fileName(what), [[what, 'visitors', `revenue (${d.currency})`, 'revenue per visitor'], ...rows.map((r) => [r.label, r.visitors, (r.revenue / 100).toFixed(2), (r.revenue / 100 / Math.max(1, r.visitors)).toFixed(2)])]);
	const exportButton = (label: string, onClick: () => void) => (
		<button type="button" className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-2 transition-colors hover:text-ink" onClick={onClick} aria-label={`Download ${label} as CSV`} title={`Download ${label} as CSV`}>
			<Download size={12} aria-hidden="true" />
			<span className="max-sm:sr-only">CSV</span>
		</button>
	);

	// Attribution Spotlight (Editorial hero story for the active filter or top AI / revenue channel)
	const activeSourceFilter = activeOf('source');
	const rankedChannels = [...d.sources].filter((x) => x.revenue > 0).sort((a, b) => b.revenue - a.revenue);
	const spotlightSource =
		(activeSourceFilter ? d.sources.find((x) => x.key === activeSourceFilter) : null) ??
		(spotlightKey ? d.sources.find((x) => x.key === spotlightKey) : null) ??
		pickDefaultSpotlight(d);
	const spotlightStory = spotlightSource ? buildChannelStory(d, spotlightSource, range, shownMode, custom) : null;
	const aiSummary = summarizeAiSearch(d);

	// Analytical Insights
	const short = (k: string) => describeChannel(k).name;
	const bySrc = d.sources.filter((x) => x.visitors >= 10);
	const best = [...bySrc].sort((a, b) => b.revenue / b.visitors - a.revenue / a.visitors)[0];
	const biggest = [...bySrc].sort((a, b) => b.visitors - a.visitors)[0];
	const pricingRow = d.behaviour.find((b) => b.label === 'Read /pricing');
	const insights = [
		best && biggest && best.key !== biggest.key && biggest.revenue > 0 && {
			label: 'HIGHEST VALUE',
			text: (
				<>
					Visitors from <b>{short(best.key)}</b> are worth <b>{(best.revenue / best.visitors / (biggest.revenue / biggest.visitors)).toFixed(1)}×</b> those from <b>{short(biggest.key)}</b>, your biggest source.
				</>
			),
			action: () => pick('source')(best.key),
			cta: `Filter to ${short(best.key)}`,
		},
		aiSummary && aiSummary.revenueSharePct > 0 && {
			label: 'AI SEARCH',
			text: (
				<>
					AI search brings <b>{Math.round(aiSummary.visitorSharePct)}%</b> of visitors but <b>{Math.round(aiSummary.revenueSharePct)}%</b> of {MODE_SHORT[shownMode].toLowerCase()} revenue ({money(aiSummary.rpv, 2)}/vis).
				</>
			),
			action: () => openStudio({ preset: 'ai' }),
			cta: 'Share AI search card',
		},
		pricingRow && pricingRow.buyers !== '–' && {
			label: 'BUYER INTENT',
			text: (
				<>
					<b>{pricingRow.buyers}</b> of buyers read /pricing before paying, compared with {pricingRow.others} of other visitors.
				</>
			),
			action: () => pick('page')('/pricing'),
			cta: 'Filter to /pricing',
		},
	].filter(Boolean) as Array<{ label: string; text: ReactNode; action: () => void; cta: string }>;

	const revenueLabel = MODE_SHORT[shownMode];
	const detailRevenueLabel = shownMode === 'profit' ? 'Net' : revenueLabel;
	const sourceRows = tabs.sources === 'channels' ? d.groups : tabs.sources === 'campaigns' ? d.campaigns : d.sources;
	const pageRows = tabs.pages === 'entry' ? d.entry : tabs.pages === 'exit' ? d.exit : d.pages;
	const geoRows = tabs.geo === 'cities' ? d.cities : d.countries;
	const techRows = tabs.tech === 'browsers' ? d.browsers : tabs.tech === 'os' ? d.oses : d.devices;
	const full = variant === 'full';
	const isOwner = source === 'api';
	const now = d.live ? Date.now() / 1000 : DEMO_NOW;
	const hasVisits = t.visitors > 0 || (live.online ?? 0) > 0 || live.entries.length > 0;
	const hasPayments = (props.payments?.length ?? 0) > 0 || d.sales.length > 0 || d.ltv.length > 0;
	const showSetup = isOwner && !!conn && filters.length === 0 && !setupDismissed && (!hasVisits || !hasPayments);
	const openSettingsSection = (id: string) => {
		setView('settings');
		requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }));
	};
	const dismissSetup = () => {
		setSetupDismissed(true);
		try {
			if (setupDismissKey) localStorage.setItem(setupDismissKey, '1');
		} catch {}
	};
	const directMax = Math.max(0.01, ...d.direct.map((r) => r.share));

	const addNote = async () => {
		const label = window.prompt('Add a note to the chart at the current time (e.g. "Launched on Product Hunt"):');
		if (!label?.trim() || !conn) return;
		await act(async () => {
			await apiFetch(conn, '/api/stats/annotations', { method: 'POST', body: JSON.stringify({ siteId: conn.siteId, at: Math.floor(Date.now() / 1000), label: label.trim() }) });
			setRefresh((r) => r + 1);
		});
	};
	const deleteNote = (id: number) =>
		conn &&
		act(async () => {
			await apiFetch(conn, `/api/stats/annotations/${id}/delete`, { method: 'POST', body: JSON.stringify({ siteId: conn.siteId }) });
			setRefresh((r) => r + 1);
		});

	const ownNotes = d.annotations.filter((a) => a.id != null);
	const settings = isOwner && conn && (
		<div className="mx-auto max-w-3xl space-y-5">
			<Panel title="This site" icon={<SettingsIcon size={15} />}>
				<div className="space-y-4 px-3 pb-2 text-[13px] text-ink-2">
					{props.onShare && (
						<PublicShareSettings
							site={site}
							siteId={conn.siteId}
							shared={!!props.shared}
							verifyDomain={props.verifyDomain}
							onToggle={(enabled) => act(() => props.onShare!(enabled))}
							onOpenStudio={() => openStudio({ preset: spotlightSource ? 'channel' : 'overview', sourceKey: spotlightSource?.key })}
						/>
					)}
					{props.onTimezone && props.timezone && (
						<label className="flex items-center gap-2">
							Days and hours in
							<select className="rounded-lg bg-band px-2.5 py-1 text-[13px] text-ink ring-1 ring-line" value={props.timezone} onChange={(e) => act(() => props.onTimezone!(e.target.value))} aria-label="Site timezone">
								{timeZones(props.timezone).map((tz) => (
									<option key={tz}>{tz}</option>
								))}
							</select>
						</label>
					)}
					{props.onRetention && (
						<div>
							<label className="flex flex-wrap items-center gap-2">
								Keep visit data
								<select
									className="rounded-lg bg-band px-2.5 py-1 text-[13px] text-ink ring-1 ring-line"
									value={props.retention}
									onChange={(e) => {
										const days = Number(e.target.value);
										const stricter = days > 0 && (!props.retention || days < props.retention);
										if (!stricter || confirm(`Permanently delete ${site}'s visit data older than ${RETENTION_LABEL[days]}? This starts tonight and can't be undone.`)) act(() => props.onRetention!(days));
									}}
									aria-label="How long to keep visit data"
								>
									{RETENTION_DAYS.map((days) => (
										<option key={days} value={days}>
											{RETENTION_LABEL[days]}
										</option>
									))}
								</select>
							</label>
							<p className="mt-1 text-[12px] text-ink-3">Older page views, clicks and goals are deleted every night, so charts and buyer journeys stop showing them. Sales, revenue and where each visitor came from are kept.</p>
						</div>
					)}
				</div>
			</Panel>
			<InstallSnippet key={`install-${conn.siteId}`} siteId={conn.siteId} api={conn.api} inSettings />
			{props.payments && <PaymentWebhooks key={`payments-${conn.siteId}`} conn={conn} connected={props.payments} onChange={props.onPayments} />}
			<PaymentsApiKeys conn={conn} />
			<AlertsManager conn={conn} />
			<AiConfigCard conn={conn} />
			<IntegrationsCard conn={conn} onSynced={() => setRefresh((r) => r + 1)} />
			<GscImportCard conn={conn} onImported={() => setRefresh((r) => r + 1)} />
			<div id="settings-stripe-import" className="scroll-mt-20">
				<StripeImport conn={conn} onDone={() => setRefresh((r) => r + 1)} />
			</div>
			<AdSpendCsv conn={conn} onSaved={() => setRefresh((r) => r + 1)} />
			<Panel title="Chart notes" icon={<StickyNote size={15} />}>
				{ownNotes.length === 0 && <p className="px-3 pb-2 text-[13px] text-ink-3">No notes in this period. Add one with “Add note” above the chart.</p>}
				<ul className="px-1">
					{ownNotes.map((a) => (
						<li key={a.id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 text-[13px]">
							<span className="tnum w-28 shrink-0 font-mono text-[12px] text-ink-3">{new Date(a.at * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: d.timezone || 'UTC' })}</span>
							<span className="min-w-0 flex-1 truncate">{a.label}</span>
							<button type="button" className="text-[12px] text-down hover:underline" onClick={() => deleteNote(a.id!)} aria-label={`Delete note ${a.label}`}>
								Delete
							</button>
						</li>
					))}
				</ul>
			</Panel>
			<ApiTokens conn={conn} />
		</div>
	);

	const chartSummary =
		points[bestAt] && points[bestAt]!.value > 0 ? (
			<>
				{average !== null && (
					<>
						Avg <span className="text-ink-2">{format[metric](metric === 'visitors' ? Math.round(average) : average)}</span>/{unit} ·{' '}
					</>
				)}
				Peak <span className="text-ink-2">{points[bestAt]!.label}</span> ({format[metric](points[bestAt]!.value)})
			</>
		) : null;

	const chartStamp = `${modeStamp(shownMode, d.adSpendAvailable, t.ad > 0)} · ${modelStamp(model)}`;

	return (
		<CurrencyContext.Provider value={d.currency}>
			<div className="text-ink">
				{/* Toolbar: solid bg-canvas bar on /app (sticky except on phones, where it would cover the data), ledger bar on /share & homepage preview */}
				<div className={page ? 'relative z-40 border-b border-line bg-canvas sm:sticky sm:top-12' : ''}>
					<div className={`flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between ${page ? 'mx-auto max-w-7xl px-5 py-3' : 'ledger-panel px-4 py-3'}`}>
						<div className="flex flex-wrap items-center gap-2.5">
							<span className="flex items-center gap-2 text-[15px] font-semibold">
								<span className="flex h-6 w-6 items-center justify-center rounded-[6px] bg-ink font-mono text-[11px] font-semibold text-canvas" aria-hidden="true">
									{site[0]?.toUpperCase()}
								</span>
								{isOwner && props.sites?.length ? (
									<select className="cursor-pointer rounded-lg bg-transparent py-1 pr-1 font-semibold outline-none hover:bg-band" value={conn?.siteId} onChange={(e) => props.onSite?.(e.target.value)} aria-label="Site">
										{props.sites!.map((x) => (
										<option key={x.id} value={x.id} disabled={x.planPaused}>
											{x.domain}{x.planPaused ? ' (paused)' : ''}
											</option>
										))}
										<option value={ADD_SITE}>Add another site…</option>
									</select>
								) : (
									<span className="font-mono text-[13.5px] font-medium tracking-[-0.01em]">{site}</span>
								)}
							</span>
							{showLive && (
								<span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-band px-2.5 py-0.5 font-mono text-[11.5px] text-ink-2" aria-live="polite">
									<span className="relative flex h-2 w-2">
										{online > 0 && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-60" />}
										<span className={`relative inline-flex h-2 w-2 rounded-full ${online > 0 ? 'bg-up' : 'bg-ink-3'}`} />
									</span>
									<span className="tnum font-semibold text-ink">{online}</span> online
								</span>
							)}
							{isPublicView && (
								<span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-accent-soft/75 px-2.5 py-0.5 font-mono text-[11px] font-medium text-accent">
									<span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
									{publicDemo ? 'Sample public ledger' : 'Verified public ledger'}
								</span>
							)}
							{filters.map((x) => (
								<button
									key={x.dim}
									type="button"
									onClick={() => pick(x.dim)(x.value)}
									className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 font-mono text-[11.5px] text-accent transition-colors hover:opacity-85"
									aria-label={`Remove filter ${DIM_LABEL[x.dim]} ${x.value}`}
								>
									<FilterIcon size={11} aria-hidden="true" />
									{DIM_LABEL[x.dim]}: <span className="font-semibold">{x.value}</span>
									<X size={11} aria-hidden="true" />
								</button>
							))}
							{filters.length > 1 && (
								<button type="button" className="font-mono text-[11.5px] text-ink-2 hover:text-ink" onClick={() => setFilters([])}>
									Clear all
								</button>
							)}
							{remote.loading && remote.data && <span className="font-mono text-[11px] text-ink-3">Updating…</span>}
						</div>

						<div className="flex flex-wrap items-center gap-2">
							<Choice label="Attribution model" value={model} options={MODELS} onChange={setAttributionModel} />
							<Choice label="Revenue" value={mode} options={MODES} onChange={setRevenueMode} />
							<Segmented label="Date range" value={range} options={RANGES} onChange={setDateRange} />
							<CustomRange value={custom} onApply={(from, to) => setDateRange('custom', { from, to })} />
							{full && !isPublicView && view === 'dashboard' && isOwner && conn && (
								<button
									type="button"
									onClick={() => setAskOpen(true)}
									className="btn-ledger inline-flex items-center gap-1.5 !py-1.5 !text-[12.5px]"
								>
									<Sparkles size={13} className="text-accent" aria-hidden="true" />
									<span>Ask AI</span>
								</button>
							)}
							{full && !isPublicView && view === 'dashboard' && (
								<button
									type="button"
									onClick={() => openStudio({ preset: activeSourceFilter || spotlightSource ? 'channel' : 'overview', sourceKey: activeSourceFilter ?? spotlightSource?.key })}
									className="btn-ledger inline-flex items-center gap-1.5 !py-1.5 !text-[12.5px]"
								>
									<Camera size={13} className="text-accent" aria-hidden="true" />
									<span>Share card</span>
								</button>
							)}
							{isOwner && (
								<button
									type="button"
									className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-ink-2 transition-colors hover:bg-band hover:text-ink"
									aria-pressed={view === 'settings'}
									onClick={() => setView(view === 'settings' ? 'dashboard' : 'settings')}
								>
									<SettingsIcon size={13} aria-hidden="true" />
									{view === 'settings' ? 'Dashboard' : 'Settings'}
								</button>
							)}
							{isOwner && (
								<button
									type="button"
									className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-ink-2 transition-colors hover:bg-band hover:text-ink"
									disabled={signingOut}
									onClick={signOut}
								>
									<LogOut size={13} aria-hidden="true" />
									{signingOut ? 'Signing out…' : 'Sign out'}
								</button>
							)}
						</div>
					</div>
				</div>

				<div className={page ? 'mx-auto max-w-7xl space-y-5 px-5 pt-5' : 'space-y-5 pt-5'}>
					{notice && (
						<p className="px-2 text-[13px] text-down" role="alert">
							{notice}
						</p>
					)}
					{remote.error && remote.data && (
						<p className="px-2 text-[13px] text-down" role="alert">
							Showing the last loaded data: {remote.error}
						</p>
					)}

					{view === 'settings' && settings ? (
						settings
					) : (
						<>
							{d.excludedCurrencies.length > 0 && (
								<p className="px-2 font-mono text-[12px] text-ink-2" role="status">
									Reporting in {d.currency}. Payments in {d.excludedCurrencies.join(', ')} have no exchange rate and are excluded.
								</p>
							)}
							{mode === 'profit' && (
								<p className="px-2 font-mono text-[12px] text-ink-2" role="status">
									{d.adSpendAvailable
										? 'Overview and source breakdowns subtract recorded ad spend. Page, campaign, location and technology panels show net revenue.'
										: 'This filtered view shows net revenue because ad spend is recorded by source.'}
								</p>
							)}
							{showSetup && conn && (
								<SetupChecklist
									siteId={conn.siteId}
									domain={site}
									api={conn.api}
									hasVisits={hasVisits}
									hasPayments={hasPayments}
									awaitingSale={d.sales.length === 0 && d.ltv.length === 0}
									onOpenPayments={() => openSettingsSection('settings-payments')}
									onOpenStripeImport={() => openSettingsSection('settings-stripe-import')}
									onDismiss={dismissSetup}
								/>
							)}

							{isOwner && conn && <AnomalyBanner conn={conn} />}

							{/* Editorial Attribution Spotlight Strip — screenshot-ready story bar */}
							{full && spotlightStory && (
								<section
									className="ledger-panel relative overflow-hidden px-5 py-4"
									aria-label="Attribution spotlight"
								>
									<span className="absolute inset-y-0 left-0 w-[3px] bg-accent" aria-hidden="true" />
									<div className="flex flex-col gap-3.5 lg:flex-row lg:items-center lg:justify-between">
										<div className="min-w-0 space-y-1">
											<div className="flex flex-wrap items-center gap-2">
												<span className="eyebrow text-accent">Attribution spotlight</span>
												{spotlightStory.channel.isAi && (
													<span className="rounded-[4px] bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.04em] text-accent">
														AI search
													</span>
												)}
												<span className="font-mono text-[11px] text-ink-3">
													{spotlightStory.rpvText}/vis · {num(spotlightStory.sales)} {spotlightStory.sales === 1 ? 'sale' : 'sales'}
													{!activeSourceFilter && d.sources.length > 1 && ` · ${spotlightStory.sharePct.toFixed(1)}% of total`}
													{!activeSourceFilter && spotlightStory.rpvLift && spotlightStory.rpvLift >= 1.15 ? ` · ${spotlightStory.rpvLift}× avg RPV` : ''}
												</span>
											</div>
											<p className="font-editorial text-[clamp(21px,2.4vw,28px)] leading-[1.2] tracking-[-0.015em] text-ink">
												<span className="font-semibold">{spotlightStory.channel.name}</span> brought{' '}
												<span className="font-semibold italic text-accent">{spotlightStory.amountText}</span> in {spotlightStory.modeText}{' '}
												{spotlightStory.periodText}.
											</p>
										</div>

										<div className="flex flex-wrap items-center gap-2">
											{!activeSourceFilter && rankedChannels.length > 1 && (
												<div className="flex flex-wrap items-center gap-1" role="group" aria-label="Preview spotlight channel">
													{rankedChannels.slice(0, 3).map((ch) => {
														const meta = describeChannel(ch.key, ch.cat);
														const active = spotlightSource?.key === ch.key;
														return (
															<button
																key={ch.key}
																type="button"
																onClick={() => setSpotlightKey(ch.key)}
																className={`rounded-full px-2.5 py-1 font-mono text-[11px] transition-colors ${
																	active ? 'bg-ink text-canvas' : 'bg-band text-ink-2 hover:text-ink'
																}`}
															>
																{meta.name}
															</button>
														);
													})}
													{aiSummary && (
														<button
															type="button"
															onClick={() => openStudio({ preset: 'ai' })}
															className="rounded-full bg-accent-soft px-2.5 py-1 font-mono text-[11px] font-medium text-accent transition-colors hover:opacity-85"
														>
															All AI ({Math.round(aiSummary.revenueSharePct)}%)
														</button>
													)}
												</div>
											)}
											<button
												type="button"
												onClick={() => openStudio({ preset: 'channel', sourceKey: spotlightStory.source.key })}
												className="btn btn-primary !rounded-[9px] !px-3.5 !py-1.5 !text-[12.5px]"
											>
												<Sparkles size={13} aria-hidden="true" />
												Snapshot for X / LinkedIn
											</button>
										</div>
									</div>
								</section>
							)}

							{/* Primary Ledger: Asymmetric KPI header + MainChart + optional Live stream */}
							<div className="grid gap-5 lg:grid-cols-12">
								<section className={`ledger-panel @container overflow-hidden ${showLive ? 'lg:col-span-8' : 'lg:col-span-12'}`} aria-label="Overview">
									{/* Architectural ledger KPI bar — revenue gets primary editorial hierarchy, zero decorative sparklines. One row when the panel is wide enough, otherwise two (3+3, 2+2+2) */}
									<div className="grid grid-cols-2 gap-px border-b border-line bg-line md:grid-cols-6" role="tablist" aria-label="Chart metric">
										{/* Hero Revenue Ledger Cell */}
										<button
											type="button"
											role="tab"
											aria-selected={metric === 'revenue'}
											onClick={() => setMetric('revenue')}
											className={`relative col-span-2 px-5 py-4 text-left md:col-span-3 md:@min-[50rem]:col-span-2 transition-colors ${
												metric === 'revenue' ? 'bg-card' : 'bg-card/70 hover:bg-card'
											}`}
										>
											{metric === 'revenue' && <span className="absolute inset-x-0 bottom-0 h-[2.5px] bg-accent" aria-hidden="true" />}
											<span className="flex items-center justify-between gap-2">
												<span className="flex items-center gap-1.5 font-mono text-xs font-medium uppercase tracking-[0.06em] text-ink-3">
													<Receipt size={12} className="text-accent" aria-hidden="true" />
													{MODE_LABEL[shownMode]}
												</span>
												{keepPct !== null && shownMode !== 'gross' && (
													<span className="rounded-[5px] bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent">
														{keepPct.toFixed(1)}% kept
													</span>
												)}
											</span>
											<span className="tnum mt-1.5 flex flex-wrap items-baseline gap-2.5">
												<span className={`text-[2rem] font-semibold leading-none tracking-tight ${shownMode === 'gross' ? 'text-ink' : 'text-net'}`}>{money(t.revenue)}</span>
												<Delta now={t.revenue} before={d.prev.revenue} />
											</span>
											<span className="tnum mt-2 block font-mono text-[11px] text-ink-3">
												{num(t.sales)} {t.sales === 1 ? 'sale' : 'sales'}
												{avgOrder > 0 && ` · ${money(avgOrder)} avg`}
												{t.gross > 0 && shownMode !== 'gross' && ` · ${money(t.gross)} gross`}
											</span>
										</button>

										{/* Secondary Metric Tabs */}
										{[
											{
												id: 'visitors' as const,
												label: 'Visitors',
												icon: Users,
												value: compact(t.visitors),
												now: t.visitors,
												before: d.prev.visitors,
												sub: d.prev.visitors ? `Prev ${compact(d.prev.visitors)}` : 'Unique visitors',
											},
											{
												id: 'rpv' as const,
												label: 'Rev / visitor',
												icon: Gauge,
												value: money(rpv, 2),
												now: rpv,
												before: prevRpv,
												sub: d.prev.visitors ? `Prev ${money(prevRpv, 2)}` : 'Value per visit',
											},
											{
												id: 'conversion' as const,
												label: 'Conversion',
												icon: ChartColumn,
												value: `${(conv * 100).toFixed(2)}%`,
												now: conv,
												before: prevConv,
												sub: `${num(t.sales)} paid`,
											},
										].map((k) => {
											const on = metric === k.id;
											return (
												<button
													key={k.id}
													type="button"
													role="tab"
													aria-selected={on}
													onClick={() => setMetric(k.id)}
													className={`relative px-4 py-4 text-left transition-colors md:@min-[50rem]:col-span-1 ${k.id === 'visitors' ? 'md:col-span-3' : 'md:col-span-2'} ${on ? 'bg-card' : 'bg-card/70 hover:bg-card'}`}
												>
													{on && <span className="absolute inset-x-0 bottom-0 h-[2.5px] bg-accent" aria-hidden="true" />}
													<span className="flex items-center gap-1.5 font-mono text-xs font-medium uppercase tracking-[0.06em] text-ink-3">
														<k.icon size={11} aria-hidden="true" />
														{k.label}
													</span>
													<span className="tnum mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
														<span className="text-2xl font-semibold leading-tight tracking-[-0.025em] text-ink">{k.value}</span>
														<Delta now={k.now} before={k.before} />
													</span>
													<span className="tnum mt-1.5 block font-mono text-xs text-ink-3">{k.sub}</span>
												</button>
											);
										})}

										{/* Whole-period engagement readings */}
										<div className="flex flex-col justify-between bg-band/40 px-4 py-3.5 md:col-span-2 md:@min-[50rem]:col-span-1">
											<div title="Visits that saw one page and reached no goal">
												<span className="flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.05em] text-ink-3">
													<Undo2 size={10} aria-hidden="true" />
													Bounce
												</span>
												<span className="tnum mt-0.5 flex items-baseline gap-1.5">
													<span className="text-[16px] font-semibold text-ink">{Math.round(t.bounce * 100)}%</span>
													<Delta now={t.bounce} before={d.prev.bounce} goodWhenUp={false} />
												</span>
											</div>
											<div className="border-t border-line pt-2" title="Average time actively reading per visit">
												<span className="flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.05em] text-ink-3">
													<Timer size={10} aria-hidden="true" />
													Read time
												</span>
												<span className="tnum mt-0.5 flex items-baseline gap-1.5">
													<span className="text-[16px] font-semibold text-ink">{formatDuration(t.sessionSec)}</span>
													<Delta now={t.sessionSec} before={d.prev.sessionSec} goodWhenUp />
												</span>
											</div>
										</div>
									</div>

									{/* Main Ledger Bar Chart */}
									<div className="px-4 pt-3.5 pb-3">
										<div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1 font-mono text-[11px] text-ink-2">
											<span className="flex flex-wrap items-center gap-x-3.5 gap-y-1 whitespace-nowrap">
												<span className="inline-flex items-center gap-1.5">
													<span className={`h-2.5 w-2.5 rounded-[2px] ${metric === 'revenue' ? 'bg-net' : 'bg-ink'}`} />
													This period
												</span>
												{compare && (
													<span className="inline-flex items-center gap-1.5">
														<span className="h-2.5 w-2.5 rounded-[2px] bg-gross-bar" />
														Previous
													</span>
												)}
												{notes.size > 0 && (
													<span className="inline-flex items-center gap-1.5">
														<MapPin size={12} aria-hidden="true" />
														Note
													</span>
												)}
												{points.some((p) => p.sales) && (
													<span className="inline-flex items-center gap-1.5">
														<span className="h-2.5 w-2.5 rounded-full bg-up" />
														Sale
													</span>
												)}
											</span>
											<span className="flex items-center gap-3">
												{exportButton('the chart data', exportSeries)}
												{isOwner && (
													<button type="button" className="inline-flex items-center gap-1 text-accent hover:underline" onClick={addNote}>
														<StickyNote size={12} aria-hidden="true" />
														Add note
													</button>
												)}
												<label className="inline-flex cursor-pointer items-center gap-1.5">
													<input type="checkbox" className="accent-[var(--accent)]" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
													Compare
												</label>
											</span>
										</div>

										<MainChart
											points={points}
											color={metric === 'revenue' ? 'var(--net)' : 'var(--ink)'}
											format={format[metric]}
											showPrev={compare}
											partial={d.live && !custom}
											summary={chartSummary}
											stamp={chartStamp}
											shareDomain={publicDemo ? 'demo' : undefined}
										/>
									</div>
								</section>

								{showLive && (
									<Panel title="Live" icon={<Radio size={14} />} className="lg:col-span-4" action={<span className="tnum font-mono text-[11px] text-ink-3">{online} active</span>}>
										<LiveFeed entries={isOwner ? live.entries : undefined} hot={isOwner ? live.hot : 0} conn={isOwner ? conn : undefined} />
									</Panel>
								)}
							</div>

							{/* Analytical Findings Strip */}
							{insights.length > 0 && (
								<section className={`ledger-panel grid divide-line max-md:divide-y md:divide-x ${insights.length === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2'}`} aria-label="Insights">
									{insights.map((ins, i) => (
										<div key={i} className="flex flex-col justify-between gap-2.5 px-5 py-4">
											<div>
												<span className="mb-1.5 flex items-center gap-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.07em] text-ink-3">
													<Lightbulb size={11} className="text-accent" aria-hidden="true" />
													{ins.label}
												</span>
												<p className="text-[13.5px] leading-snug text-ink-2 [&_b]:font-semibold [&_b]:text-ink">{ins.text}</p>
											</div>
											<button type="button" onClick={ins.action} className="inline-flex items-center gap-1 self-start font-mono text-[12px] font-medium text-accent hover:underline">
												{ins.cta} <ArrowRight size={12} aria-hidden="true" />
											</button>
										</div>
									))}
								</section>
							)}

							{/* Sources + Pages Attribution Ledgers */}
							<div className="grid gap-5 lg:grid-cols-2">
								<Panel
									title="Sources"
									subtitle={tabs.sources === 'referrers' ? 'Click row to filter · Camera to share' : undefined}
									icon={<Share2 size={14} />}
									tabs={[
										{ id: 'channels', label: 'Channels' },
										{ id: 'referrers', label: 'Referrers' },
										{ id: 'campaigns', label: 'Campaigns' },
									]}
									tab={tabs.sources}
									onTab={setTab('sources')}
									action={
										<div className="flex items-center gap-2.5">
											{full && (
												<button
													type="button"
													onClick={() => openStudio({ preset: 'channels' })}
													className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-2 transition-colors hover:text-accent"
													title="Share top channels card"
												>
													<Camera size={12} aria-hidden="true" />
													<span className="max-sm:sr-only">Share</span>
												</button>
											)}
											{full && exportButton(`sources (${tabs.sources})`, () => exportRows(tabs.sources, sourceRows))}
										</div>
									}
								>
									<p className="px-3 pb-2 text-[12px] text-ink-3">
										{tabs.sources === 'campaigns'
											? 'Campaigns with no recorded value appear as (not set).'
											: 'Ranked by attributed revenue with share of total and revenue per visitor.'}
									</p>
									<BarList
										rows={sourceRows}
										limit={tabs.sources === 'channels' ? sourceRows.length : 8}
										revenueLabel={tabs.sources === 'campaigns' ? detailRevenueLabel : revenueLabel}
										sortBy={sortOf('sources')}
										onSort={setSort('sources')}
										onPick={tabs.sources === 'referrers' ? pick('source') : undefined}
										onShareRow={full && tabs.sources === 'referrers' ? (row) => openStudio({ preset: 'channel', sourceKey: row.key }) : undefined}
										active={activeOf('source')}
										showIcons={tabs.sources === 'referrers'}
									/>
								</Panel>

								<Panel
									title="Pages"
									icon={<FileText size={14} />}
									tabs={[
										{ id: 'top', label: 'Top' },
										{ id: 'entry', label: 'Entry' },
										{ id: 'exit', label: 'Exit' },
									]}
									tab={tabs.pages}
									onTab={setTab('pages')}
									action={full && exportButton(`pages (${tabs.pages})`, () => tabs.pages === 'exit'
										? downloadCsv(fileName('exit-pages'), [['exit-pages', 'visitors'], ...pageRows.map((r) => [r.label, r.visitors])])
										: exportRows(`${tabs.pages}-pages`, pageRows))}
								>
									<p className="px-3 pb-2 text-[12px] text-ink-3">
										{tabs.pages === 'top'
											? 'Revenue from buyers who viewed each page; pages overlap.'
											: tabs.pages === 'entry'
												? 'First page per visitor in this period; includes untracked buyers.'
												: 'Last page per session; visitors can appear on more than one page.'}
									</p>
									<BarList
										rows={pageRows}
										revenueLabel={detailRevenueLabel}
										sortBy={sortOf('pages')}
										onSort={setSort('pages')}
										onPick={tabs.pages === 'top' ? pick('page') : undefined}
										active={activeOf('page')}
										showIcons={false}
										visitorsOnly={tabs.pages === 'exit'}
									/>
								</Panel>
							</div>

							{!full && (
								<div className="flex flex-wrap items-center justify-center gap-3 pt-2">
									<a href="/app/demo" className="btn btn-primary">
										Open the full dashboard
										<ArrowRight size={15} aria-hidden="true" />
									</a>
									<a href="/share/demo" className="btn-ledger inline-flex items-center gap-1.5">
										View public revenue page
									</a>
								</div>
							)}

							{full && (
								<>
									<div className="grid gap-4 lg:grid-cols-3">
										<Panel title="Locations" icon={<Globe size={14} />} tabs={[{ id: 'countries', label: 'Countries' }, { id: 'cities', label: 'Cities' }]} tab={tabs.geo} onTab={setTab('geo')}>
											<BarList rows={geoRows} revenueLabel={detailRevenueLabel} sortBy={sortOf('geo')} onSort={setSort('geo')} onPick={tabs.geo === 'countries' ? pick('country') : undefined} active={activeOf('country')} limit={7} />
										</Panel>
										<Panel
											title="Technology"
											icon={<Monitor size={14} />}
											tabs={[
												{ id: 'devices', label: 'Devices' },
												{ id: 'browsers', label: 'Browsers' },
												{ id: 'os', label: 'OS' },
											]}
											tab={tabs.tech}
											onTab={setTab('tech')}
										>
											<BarList rows={techRows} revenueLabel={detailRevenueLabel} sortBy={sortOf('tech')} onSort={setSort('tech')} onPick={tabs.tech === 'devices' ? pick('device') : undefined} active={activeOf('device')} limit={7} />
										</Panel>
										<Panel title="Readable Direct" icon={<Bot size={14} />}>
											<p className="px-3 pb-3 text-[12.5px] text-ink-2">What other tools lump together as “Direct”.</p>
											{d.direct.length === 0 && <p className="px-3 text-[13px] text-ink-3">No direct or in-app traffic yet.</p>}
											<ul className="space-y-2.5 px-3">
												{d.direct.map((r) => (
													<li key={r.key} className="grid grid-cols-[1fr_5rem_2.5rem] items-center gap-3 text-[13px]">
														<span className="flex min-w-0 items-center gap-2">
															<SourceIcon icon={r.icon} label={r.key} />
															<span className="truncate">{r.key}</span>
														</span>
														<span className="h-2 overflow-hidden rounded-[4px] bg-band">
															<span className="block h-full rounded-[4px] bg-ink/45" style={{ width: `${(r.share / directMax) * 100}%` }} />
														</span>
														<span className="tnum text-right font-mono text-[12px]">{Math.round(r.share * 100)}%</span>
													</li>
												))}
											</ul>
										</Panel>
									</div>

									<div className="grid gap-5 lg:grid-cols-12">
										{!isPublicView && (
											<Panel
												title="Recent sales"
												icon={<Receipt size={14} />}
												className="lg:col-span-7"
												action={isOwner && conn && filters.length === 0 && <StripeAuditExport conn={conn} range={rangeQuery(range, custom).toString()} name={fileName('stripe-audit')} />}
											>
												{d.sales.length === 0 && <p className="px-3 py-6 text-center text-[13px] text-ink-3">No sales in this period yet.</p>}
												<ul className="tnum divide-y divide-line/60">
													{d.sales.map((x) => (
														<li key={x.id}>
															<button type="button" onClick={() => setSale(x)} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-[13px] transition-colors hover:bg-band">
																<span className="w-[18px] text-[16px] leading-none" aria-hidden="true">
																	{flag(x.country)}
																</span>
																<span className="min-w-0 flex-1">
																	<span className="block truncate font-medium">{x.email}</span>
																	<span className="block truncate font-mono text-[11px] text-ink-3">{[x.plan, gatewayLabel(x.gateway), agoText(now - x.at)].filter(Boolean).join(' · ')}</span>
																	{x.attributionReason && (
																		<span className="block text-[11.5px] text-ink-3" title={ATTRIBUTION_REASONS[x.attributionReason]}>
																			Unattributed
																		</span>
																	)}
																</span>
																<span className="hidden items-center gap-1 text-ink-3 sm:flex" title={`${x.first} → ${x.last}`}>
																	<SourceIcon icon={sourceIcon(x.first)} label={x.first} size={14} />
																	<ArrowRight size={12} aria-hidden="true" />
																	<SourceIcon icon={sourceIcon(x.last)} label={x.last} size={14} />
																	<span className="sr-only">
																		First touch {x.first}, last touch {x.last}
																	</span>
																</span>
																{x.refunded && <span className="rounded-full bg-down/10 px-2 py-0.5 font-mono text-xs font-medium text-down">Refunded</span>}
																{!x.refunded && !!x.refund && <span className="rounded-full bg-down/10 px-2 py-0.5 font-mono text-xs font-medium text-down">Partial refund</span>}
																<span className="w-24 text-right">
																	<span className={`block font-semibold ${x.refunded ? 'text-ink-3 line-through' : 'text-ink'}`}>
																		{money(x.refunded ? x.gross : (x.revenueAfterRefunds ?? x.gross), 2)}
																	</span>
																	{x.originalCurrency && x.originalGross != null && (
																		<span className="block font-mono text-[10.5px] font-normal text-ink-3">
																			from {formatNativeMoney(x.originalGross, x.originalCurrency)}
																		</span>
																	)}
																</span>
															</button>
														</li>
													))}
												</ul>
											</Panel>
										)}
										<div className={`grid gap-4 ${isPublicView ? 'lg:col-span-12 lg:grid-cols-2' : 'lg:col-span-5'}`}>
											<Panel
												title="Where the money goes"
												icon={<Receipt size={14} />}
												action={
													<div className="flex items-center gap-2.5">
														<button
															type="button"
															onClick={() => openStudio({ preset: 'overview' })}
															className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-2 hover:text-accent"
															title="Share gross-to-net ledger card"
														>
															<Camera size={12} aria-hidden="true" />
															<span className="max-sm:sr-only">Share</span>
														</button>
														{isOwner && conn && <AdSpendButton conn={conn} sources={d.sources.map((x) => x.key)} onSaved={() => setRefresh((r) => r + 1)} />}
													</div>
												}
											>
												{t.gross !== 0 || t.fee !== 0 || t.ad !== 0 || (t.aiCogs ?? 0) !== 0 ? (
													<ProfitBridge gross={t.gross} fee={t.fee} ad={t.ad} aiCogs={t.aiCogs ?? 0} />
												) : (
													<p className="px-3 py-4 text-[13px] text-ink-3">Fees and ad spend appear here as they’re recorded.</p>
												)}
												{!!d.feeCoverage?.estimated && <p className="px-3 pt-2 font-mono text-[11px] text-ink-3">Includes estimated fees for {num(d.feeCoverage.estimated)} payments.</p>}
												{!!d.feeCoverage?.unknown && <p className="px-3 pt-2 font-mono text-[11px] text-ink-3">Fee source unavailable for {num(d.feeCoverage.unknown)} payments.</p>}
											</Panel>
											<Panel title="Time to convert" icon={<Hourglass size={14} />}>
												<MiniBars rows={d.timeToConvert} />
											</Panel>
										</div>
									</div>

									<div className="grid gap-5 lg:grid-cols-12">
										<Panel title="When buyers buy" icon={<CalendarDays size={14} />} className="lg:col-span-7">
											<Heatmap grid={d.heat} refunds={d.heatRefunds} total={t.sales} timeZone={d.timezone || 'UTC'} />
										</Panel>
										<Panel title="Buyers vs everyone else" icon={<BookOpen size={14} />} className="lg:col-span-5">
											<table className="tnum w-full text-sm">
												<thead>
													<tr className="font-mono text-xs uppercase tracking-[0.05em] text-ink-3">
														<th scope="col" className="px-3 pb-2 text-left font-medium">
															<span className="sr-only">Measure</span>
														</th>
														<th scope="col" className="px-3 pb-2 text-right font-semibold text-accent">
															Buyers
														</th>
														<th scope="col" className="px-3 pb-2 text-right font-medium">
															Others
														</th>
													</tr>
												</thead>
												<tbody>
													{d.behaviour.map((b) => (
														<tr key={b.label} className="border-t border-line">
															<th scope="row" className="px-3 py-2.5 text-left font-normal text-ink-2">
																{b.label}
															</th>
															<td className="px-3 py-2.5 text-right font-semibold text-ink">{b.buyers}</td>
															<td className="px-3 py-2.5 text-right text-ink-2">{b.others}</td>
														</tr>
													))}
												</tbody>
											</table>
										</Panel>
									</div>

									<div className="grid gap-5 lg:grid-cols-3">
										<Panel
											title="Conversion funnel"
											icon={<Route size={14} />}
											action={
												isOwner && conn && !editingFunnel ? (
													<button type="button" className="text-[12px] text-ink-3 hover:text-ink" onClick={() => setEditingFunnel(true)}>
														Edit steps
													</button>
												) : undefined
											}
										>
											{editingFunnel && conn ? (
												<FunnelEditor
													initial={d.funnelSteps ?? DEFAULT_FUNNEL_STEPS}
													onCancel={() => setEditingFunnel(false)}
													onSave={async (steps) => {
														await apiFetch(conn, `/api/stats/sites/${conn.siteId}/funnel`, { method: 'POST', body: JSON.stringify({ steps }) });
														setRefresh((r) => r + 1);
													}}
												/>
											) : (
												<>
													<p className="px-3 pb-3 text-[12px] text-ink-3">Sequential steps in this period.</p>
													<Milestones steps={d.funnel} />
												</>
											)}
										</Panel>
										<Panel title="Goals" icon={<Target size={14} />}>
											{d.goals.length === 0 ? (
												<p className="px-3 py-4 text-[13px] text-ink-3">
													No goals in this period. Add <code>data-gl-goal="signup"</code> to a button or link to count its clicks here.
												</p>
											) : (
												<table className="tnum w-full table-fixed text-sm">
													<thead>
														<tr className="font-mono text-xs uppercase tracking-[0.05em] text-ink-3">
															<th scope="col" className="px-3 pb-2 text-left font-medium">
																Goal
															</th>
															<th scope="col" className="w-16 px-2 pb-2 text-right font-medium">
																People
															</th>
															<th scope="col" className="w-14 px-2 pb-2 text-right font-medium" title="Share of all visitors who reached it">
																Rate
															</th>
															<th scope="col" className="w-14 px-3 pb-2 text-right font-medium" title="People who reached it and paid in this period">
																Paid
															</th>
														</tr>
													</thead>
													<tbody>
														{d.goals.slice(0, 7).map((g) => (
															<tr key={g.key} className="border-t border-line">
																<th scope="row" className="truncate px-3 py-2 text-left font-normal" title={`${g.key}: ${num(g.completions)} times`}>
																	{g.key}
																</th>
																<td className="px-2 py-2 text-right font-semibold">{num(g.visitors)}</td>
																<td className="px-2 py-2 text-right text-ink-2">{((g.visitors / Math.max(1, t.visitors)) * 100).toFixed(1)}%</td>
																<td className="px-3 py-2 text-right font-medium text-accent">{num(g.buyers)}</td>
															</tr>
														))}
													</tbody>
												</table>
											)}
										</Panel>
										<Panel title="Lifetime value by first source" icon={<Trophy size={14} />}>
											{d.ltv.length === 0 && <p className="px-3 py-4 text-[13px] text-ink-3">Appears after your first sales.</p>}
											<ul className="tnum px-1">
												{d.ltv.map((r) => (
													<li key={r.key} className="flex items-center gap-2 rounded-lg px-2 py-[7px] text-[13.5px]">
														<SourceIcon icon={r.icon} label={r.key} />
														<span className="min-w-0 flex-1 truncate font-medium">{r.key}</span>
														<span className="w-24 text-right font-mono text-[11px] text-ink-3">
															{num(r.customers)} {r.customers === 1 ? 'buyer' : 'buyers'}
														</span>
														<span className="w-20 text-right font-semibold text-accent">{money(r.ltv)}</span>
													</li>
												))}
											</ul>
											<p className="px-3 pt-2 font-mono text-[11px] text-ink-3">Net revenue per customer, all time, renewals included.</p>
										</Panel>
									</div>

									{isOwner && conn && (
										<>
											<div className="grid gap-5 lg:grid-cols-2">
												<AiCrawlers conn={conn} range={String(rangeQuery(range, custom))} />
												<ClickMap conn={conn} range={String(rangeQuery(range, custom))} />
											</div>
											<SearchKeywordsPanel conn={conn} range={String(rangeQuery(range, custom))} />
										</>
									)}
								</>
							)}
						</>
					)}
				</div>

				<JourneyDrawer sale={sale} onClose={closeSale} loadJourney={loadJourney} />

				{isOwner && conn && (
					<AiAnalystDrawer
						open={askOpen}
						onClose={() => setAskOpen(false)}
						conn={conn}
						range={range}
						custom={custom}
						model={model}
						mode={mode}
						filters={filters}
					/>
				)}

				{full && (
					<ShareCardStudio
						open={studioOpen}
						initial={studioReq}
						onClose={() => setStudioOpen(false)}
						domain={site}
						sourceMode={source}
						isPublicPage={isPublicView || !!props.shared}
						conn={conn}
						data={d}
						range={range}
						custom={custom}
						model={model}
						mode={mode}
					/>
				)}
			</div>
		</CurrencyContext.Provider>
	);
}

/** Owner-only: record a day's ad spend for a source. */
function AdSpendButton({ conn, sources, onSaved }: { conn: Connection; sources: string[]; onSaved: () => void }) {
	const currency = useContext(CurrencyContext);
	const [open, setOpen] = useState(false);
	const [source, setSource] = useState(sources[0] ?? '');
	const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
	const [amount, setAmount] = useState('');
	const [error, setError] = useState('');
	if (!open)
		return (
			<button type="button" className="font-mono text-[11px] text-accent hover:underline" onClick={() => setOpen(true)}>
				+ Ad spend
			</button>
		);
	const field = 'rounded-md bg-band px-2 py-1 text-[12px] ring-1 ring-line';
	return (
		<form
			className="flex flex-wrap items-center gap-1.5"
			onSubmit={async (e) => {
				e.preventDefault();
				try {
					await apiFetch(conn, '/api/stats/ad-spend', { method: 'POST', body: JSON.stringify({ siteId: conn.siteId, source, date, amountCents: Math.round(Number(amount) * 100) }) });
					setOpen(false);
					onSaved();
				} catch (err) {
					setError((err as Error).message);
				}
			}}
		>
			<input className={`${field} w-32`} list="gl-ad-sources" value={source} onChange={(e) => setSource(e.target.value)} aria-label="Source" required />
			<datalist id="gl-ad-sources">
				{sources.map((x) => (
					<option key={x} value={x} />
				))}
			</datalist>
			<input className={field} type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date" required />
			<input className={`${field} w-20`} type="number" min="0" step="0.01" placeholder={currency} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`Amount in ${currency}`} required />
			<button className="text-[12px] font-medium text-accent">Save</button>
			{error && <span className="text-[12px] text-down">{error}</span>}
		</form>
	);
}
