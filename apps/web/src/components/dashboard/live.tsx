import { useEffect, useRef, useState } from 'react';
import { CreditCard, CircleDollarSign, Eye, LogOut, MousePointerClick, Pause, Play, X } from 'lucide-react';
import type { DashSale } from '@grosslytics/shared/dashboard';
import { sourceIcon } from '@grosslytics/shared/dashboard';
import { formatNativeMoney } from '@grosslytics/shared/money';
import { apiFetch, type Connection, type LiveEntry } from './api';
import { flag, LIVE_POOL, type JourneyStep } from './demo';
import { SourceIcon, useMoney } from './ui';
import { projectGeo, WORLD_LAND_PATH, WORLD_MAP_VIEWBOX } from './world-map-data';

const ago = (s: number) => (s < 5 ? 'now' : s < 60 ? `${Math.floor(s)}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`);
const GATEWAY_LABEL: Record<string, string> = { stripe: 'Stripe', razorpay: 'Razorpay', paddle: 'Paddle', polar: 'Polar', dodo: 'Dodo Payments', kelviq: 'Kelviq', lemonsqueezy: 'Lemon Squeezy', creem: 'Creem', gumroad: 'Gumroad', paypal: 'PayPal', cashfree: 'Cashfree', revenuecat: 'RevenueCat', custom: 'Payments API' };
export const gatewayLabel = (g: string) => GATEWAY_LABEL[g] ?? g;
export const ATTRIBUTION_REASONS = {
	no_visitor_id: 'The payment arrived without a visitor ID.',
	visitor_not_found: 'No visit on this site matched the payment’s visitor ID.',
	buyer_not_matched: 'The payment had no visitor ID and no previous buyer matched its email.',
};

/** Simulated stream for the demo; the real one comes from useLiveSocket. */
function useDemoFeed(enabled: boolean): LiveEntry[] {
	const base = useRef(Date.now() / 1000);
	const [entries, setEntries] = useState<LiveEntry[]>(() =>
		[4, 19, 41, 72, 130, 205].map((age, i) => ({ ...LIVE_POOL[i]!, id: String(i), at: base.current - age, sale: i === 2 ? 99_00 : undefined })),
	);
	const next = useRef(6);
	useEffect(() => {
		if (!enabled) return;
		const t = setInterval(() => {
			const i = next.current++;
			const fresh: LiveEntry = { ...LIVE_POOL[i % LIVE_POOL.length]!, id: String(i), at: Date.now() / 1000, sale: i % 5 === 0 ? 99_00 : undefined };
			setEntries((list) => [fresh, ...list].slice(0, 7));
		}, 4000);
		return () => clearInterval(t);
	}, [enabled]);
	return entries;
}

type ReplayBucket = { at: number; points: Array<{ lat: number; lon: number; count: number }> };
type MapPoint = { lat: number; lon: number; hot?: boolean; count?: number; place?: string };

const formatCoord = (lat: number, lon: number) =>
	`${Math.abs(lat).toFixed(0)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(0)}°${lon >= 0 ? 'E' : 'W'}`;

const LAT_LINES = [60, 30, 0, -30];
const LON_LINES = [-90, 0, 90];

/** Editorial Natural Earth 110m vector world map with accurate equirectangular pins and hover details. */
function LiveGeoMap({
	points,
	label,
	mode,
	stamp,
}: {
	points: MapPoint[];
	label: string;
	mode: 'live' | 'replay';
	stamp?: string;
}) {
	const [hovered, setHovered] = useState<number | null>(null);
	const totalVisits = points.reduce((sum, p) => sum + (p.count ?? 1), 0);
	const activePoint = hovered !== null ? points[hovered] : undefined;

	return (
		<div className="mb-2.5 overflow-hidden rounded-xl border border-line bg-band/45">
			<div className="flex items-center justify-between gap-2 border-b border-line/70 px-3 py-1.5 font-mono text-[10.5px] tracking-wide">
				<span className="flex items-center gap-1.5 text-ink-2">
					<span
						className={`h-1.5 w-1.5 rounded-full ${mode === 'live' ? 'bg-up' : 'bg-accent'}`}
						aria-hidden="true"
					/>
					<span className="uppercase">{mode === 'live' ? 'Live map' : `Replay · ${stamp ?? ''}`}</span>
				</span>
				<span className="tnum text-ink-3">
					{activePoint
						? `${activePoint.place ?? formatCoord(activePoint.lat, activePoint.lon)} · ${activePoint.count ?? 1} ${(activePoint.count ?? 1) === 1 ? 'visit' : 'visits'}`
						: `${totalVisits} ${totalVisits === 1 ? (mode === 'live' ? 'active' : 'visit') : (mode === 'live' ? 'active' : 'visits')}`}
				</span>
			</div>

			<div className="relative px-1.5 pt-1.5 pb-1">
				<svg viewBox={WORLD_MAP_VIEWBOX} className="block h-[132px] w-full select-none" role="img" aria-label={label}>
					{/* Hairline cartographic graticule */}
					<g stroke="var(--line)" strokeWidth="0.45" strokeDasharray="2 3">
						{LAT_LINES.map((lat) => {
							const { y } = projectGeo(lat, 0);
							return (
								<line
									key={`lat-${lat}`}
									x1={0}
									x2={360}
									y1={y}
									y2={y}
									strokeDasharray={lat === 0 ? '3 2' : '1.5 3.5'}
									opacity={lat === 0 ? 0.9 : 0.6}
								/>
							);
						})}
						{LON_LINES.map((lon) => {
							const { x } = projectGeo(0, lon);
							return <line key={`lon-${lon}`} x1={x} x2={x} y1={2} y2={154} opacity={0.55} />;
						})}
					</g>

					{/* Simplified Natural Earth 110m landmasses */}
					<path
						d={WORLD_LAND_PATH}
						fill="var(--ink)"
						fillOpacity="0.11"
						stroke="var(--ink)"
						strokeOpacity="0.18"
						strokeWidth="0.45"
						strokeLinejoin="round"
					/>

					{/* Visitor & replay pins */}
					{points.map((p, i) => {
						const { x, y } = projectGeo(p.lat, p.lon);
						const cx = Math.max(4, Math.min(356, x));
						const cy = Math.max(4, Math.min(152, y));
						const baseR = Math.min(5.2, 2.2 + Math.log2((p.count ?? 1) + 1) * 0.9);
						const color = p.hot ? 'var(--accent)' : 'var(--up)';
						const isHovered = hovered === i;
						return (
							<g
								key={`${cx.toFixed(1)}-${cy.toFixed(1)}-${i}`}
								className="cursor-pointer outline-none"
								tabIndex={0}
								role="button"
								aria-label={`${p.place ?? formatCoord(p.lat, p.lon)}: ${p.count ?? 1} ${(p.count ?? 1) === 1 ? 'visit' : 'visits'}`}
								onMouseEnter={() => setHovered(i)}
								onMouseLeave={() => setHovered((cur) => (cur === i ? null : cur))}
								onFocus={() => setHovered(i)}
								onBlur={() => setHovered((cur) => (cur === i ? null : cur))}
							>
								{/* Soft radar halo */}
								<circle cx={cx} cy={cy} r={baseR * (isHovered ? 3.1 : 2.4)} fill={color} opacity={isHovered ? 0.24 : 0.16} />
								{mode === 'live' && (
									<circle
										cx={cx}
										cy={cy}
										r={baseR * 2.1}
										fill="none"
										stroke={color}
										strokeWidth="0.7"
										opacity="0.45"
									/>
								)}
								{/* Crisp cartographic dot with card-toned halo ring */}
								<circle
									cx={cx}
									cy={cy}
									r={isHovered ? baseR + 0.7 : baseR}
									fill={color}
									stroke="var(--card)"
									strokeWidth="0.85"
								/>
							</g>
						);
					})}
				</svg>
			</div>
		</div>
	);
}

export function LiveFeed({ entries: real, hot = 0, conn }: { entries?: LiveEntry[]; hot?: number; conn?: Connection }) {
	const money = useMoney();
	const demo = useDemoFeed(!real);
	const entries = real ?? demo;
	const [now, setNow] = useState(() => Date.now() / 1000);
	const [replayOpen, setReplayOpen] = useState(false);
	const [playing, setPlaying] = useState(false);
	const [buckets, setBuckets] = useState<ReplayBucket[]>([]);
	const [bucketIdx, setBucketIdx] = useState(0);
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now() / 1000), 5000);
		return () => clearInterval(t);
	}, []);
	useEffect(() => {
		if (!replayOpen) {
			setPlaying(false);
			return;
		}
		if (!conn) return;
		let live = true;
		apiFetch<{ buckets: ReplayBucket[] }>(conn, `/api/stats/live-replay?siteId=${encodeURIComponent(conn.siteId)}`)
			.then((r) => {
				if (!live) return;
				setBuckets(r.buckets);
				setBucketIdx(Math.max(0, r.buckets.length - 1));
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [replayOpen, conn]);

	useEffect(() => {
		if (!playing || !replayOpen || buckets.length <= 1) return;
		const timer = setInterval(() => {
			setBucketIdx((i) => {
				if (i >= buckets.length - 1) {
					setPlaying(false);
					return i;
				}
				return i + 1;
			});
		}, 650);
		return () => clearInterval(timer);
	}, [playing, replayOpen, buckets.length]);

	const liveDots: MapPoint[] = entries
		.filter((e) => e.lat != null && e.lon != null)
		.map((e) => ({
			lat: e.lat!,
			lon: e.lon!,
			hot: e.intentTier === 'hot',
			place: [e.city, e.cc].filter(Boolean).join(', ') || undefined,
		}));
	const replayBucket = replayOpen ? buckets[bucketIdx] : undefined;
	const mapDots: MapPoint[] = replayOpen ? (replayBucket?.points ?? []) : liveDots;
	const formatTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const bucketTotals = buckets.map((b) => b.points.reduce((s, p) => s + p.count, 0));
	const maxBucketTotal = Math.max(1, ...bucketTotals);

	const togglePlay = () => {
		if (buckets.length <= 1) return;
		if (!playing && bucketIdx >= buckets.length - 1) setBucketIdx(0);
		setPlaying((v) => !v);
	};

	return (
		<div className="px-1">
			{(hot > 0 || conn) && (
				<div className="mb-2 flex items-center justify-between gap-2 px-2 font-mono text-[11px]">
					<span className="text-ink-3">
						{hot > 0 ? <span className="rounded bg-accent-soft px-1.5 py-0.5 font-medium text-accent">{hot} high-intent</span> : 'Real-time stream'}
					</span>
					{conn && (
						<button type="button" className="text-accent hover:underline" onClick={() => setReplayOpen((v) => !v)}>
							{replayOpen ? 'Back to live' : '8h replay'}
						</button>
					)}
				</div>
			)}

			{(replayOpen || liveDots.length > 0) && (
				<LiveGeoMap
					points={mapDots}
					label={replayOpen ? '8-hour visitor replay map' : 'Live visitor map'}
					mode={replayOpen ? 'replay' : 'live'}
					stamp={replayBucket ? formatTime(replayBucket.at) : undefined}
				/>
			)}

			{replayOpen && (
				<div className="mb-3 rounded-xl border border-line bg-band/35 px-3 py-2.5 font-mono text-[11px] text-ink-2">
					{buckets.length > 0 ? (
						<div className="space-y-2">
							<div className="flex items-center gap-2.5">
								<button
									type="button"
									onClick={togglePlay}
									disabled={buckets.length <= 1}
									className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-card text-ink transition-colors hover:border-accent hover:text-accent disabled:opacity-40"
									aria-label={playing ? 'Pause 8-hour replay' : 'Play 8-hour replay'}
								>
									{playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} className="translate-x-[0.5px]" aria-hidden="true" />}
								</button>
								<div className="min-w-0 flex-1">
									{/* Mini activity density bars aligned to each 15m replay bucket */}
									<div className="mb-1 flex h-4 items-end gap-[2px]" aria-hidden="true">
										{bucketTotals.map((total, idx) => {
											const pct = total > 0 ? Math.max(20, Math.round((total / maxBucketTotal) * 100)) : 8;
											const active = idx === bucketIdx;
											const past = idx < bucketIdx;
											return (
												<button
													key={buckets[idx]!.at}
													type="button"
													tabIndex={-1}
													onClick={() => {
														setPlaying(false);
														setBucketIdx(idx);
													}}
													className="flex h-full flex-1 items-end rounded-[1px] focus:outline-none"
												>
													<span
														className={`block w-full rounded-[1px] transition-colors ${
															active ? 'bg-accent' : past && total > 0 ? 'bg-up/70' : total > 0 ? 'bg-ink/25' : 'bg-line'
														}`}
														style={{ height: `${pct}%` }}
													/>
												</button>
											);
										})}
									</div>
									<input
										type="range"
										className="gl-scrubber block w-full"
										min={0}
										max={Math.max(0, buckets.length - 1)}
										value={bucketIdx}
										onChange={(e) => {
											setPlaying(false);
											setBucketIdx(Number(e.target.value));
										}}
										aria-label="8-hour replay timeline"
									/>
								</div>
							</div>
							<div className="tnum flex items-center justify-between text-[10.5px] text-ink-3">
								<span>{formatTime(buckets[0]!.at)}</span>
								<span className="font-medium text-ink">
									{replayBucket ? formatTime(replayBucket.at) : ''}
								</span>
								<span>{formatTime(buckets.at(-1)!.at)}</span>
							</div>
						</div>
					) : (
						<p className="text-ink-3">No geo-located visits recorded in the last 8 hours.</p>
					)}
				</div>
			)}

			{!entries.length ? (
				<p className="px-2 py-5 text-center text-[13px] text-ink-3">
					{replayOpen ? 'No live visitors right now — scrub or press play to inspect the 8-hour replay above.' : 'Nobody on the site right now. Visits and sales appear here the moment they happen.'}
				</p>
			) : (
				<ul className="space-y-0.5" aria-live="polite" aria-label="Live visitors and sales">
					{entries.map((e) => {
						const label = sourceIcon(e.src) || e.src || 'Direct';
						return (
							<li key={e.id} className={`flex items-center gap-3 rounded-lg px-2 py-2 text-[13px] ${now - e.at < 5 ? 'animate-[fadein_0.6s_ease-out]' : ''}`}>
								<span className="w-[18px] text-[15px] leading-none" aria-hidden="true">{flag(e.cc)}</span>
								<span className="min-w-0 flex-1">
									{e.sale ? (
										<span className="flex items-center gap-1.5 font-medium">
											<CircleDollarSign size={14} className="text-up" aria-hidden="true" />
											{money(e.sale)} sale{e.city ? ` from ${e.city}` : ''}
										</span>
									) : (
										<span className="flex items-center gap-1.5 truncate">
											<span className="truncate"><span className="text-ink-2">{e.city || 'Someone'} on</span> {e.page}</span>
											{e.intentTier === 'hot' && (
												<span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-accent" title={`Intent score ${e.intentScore ?? 0}/100`}>
													Hot
												</span>
											)}
											{e.intentTier === 'warm' && (
												<span className="shrink-0 rounded bg-band px-1.5 py-0.5 font-mono text-[10px] text-ink-2 ring-1 ring-line" title={`Intent score ${e.intentScore ?? 0}/100`}>
													Warm
												</span>
											)}
										</span>
									)}
									<span className="flex items-center gap-1.5 text-[12px] text-ink-3">
										<SourceIcon icon={sourceIcon(e.src)} label={label} size={12} />
										{label}
									</span>
								</span>
								<span className="tnum shrink-0 text-[12px] text-ink-3">{ago(Math.max(0, now - e.at))}</span>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

const KIND_ICON = { visit: Eye, leave: LogOut, goal: MousePointerClick, pay: CreditCard } as const;

/** Slide-over showing how one buyer found you, what they read, and what you kept. */
export function JourneyDrawer({ sale, onClose, loadJourney }: { sale: DashSale | null; onClose: () => void; loadJourney: (s: DashSale) => Promise<JourneyStep[]> }) {
	const money = useMoney();
	const closeRef = useRef<HTMLButtonElement>(null);
	const [journey, setJourney] = useState<JourneyStep[] | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (!sale) return;
		let live = true;
		setJourney(null);
		setFailed(false);
		loadJourney(sale).then(
			(j) => live && setJourney(j),
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [sale, loadJourney]);
	useEffect(() => {
		if (!sale) return;
		const prev = document.activeElement as HTMLElement | null;
		closeRef.current?.focus();
		const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
		window.addEventListener('keydown', onKey);
		return () => {
			window.removeEventListener('keydown', onKey);
			prev?.focus();
		};
	}, [sale, onClose]);
	if (!sale) return null;

	const days = Math.floor(sale.hours / 24);
	return (
		<div className="fixed inset-0 z-[60] flex justify-end" role="dialog" aria-modal="true" aria-labelledby="journey-title">
			<button type="button" className="absolute inset-0 cursor-default bg-black/30 backdrop-blur-[2px]" onClick={onClose} aria-label="Close journey" tabIndex={-1} />
			<aside className="relative flex h-full w-full max-w-[440px] flex-col overflow-y-auto bg-card shadow-2xl ring-1 ring-line">
				<header className="sticky top-0 flex items-start justify-between gap-4 border-b border-line bg-card/90 px-6 py-5 backdrop-blur">
					<div>
						<h2 id="journey-title" className="text-[19px] font-semibold tracking-[-0.02em]">{sale.email}</h2>
						<p className="mt-0.5 text-[13px] text-ink-2">
							{flag(sale.country)}{' '}
							{[
								sale.city,
								sale.plan,
								gatewayLabel(sale.gateway),
								sale.originalCurrency && sale.originalGross != null && `Converted from ${formatNativeMoney(sale.originalGross, sale.originalCurrency)}`,
							].filter(Boolean).join(' · ')}
						</p>
					</div>
					<button ref={closeRef} type="button" onClick={onClose} className="rounded-full p-1.5 text-ink-2 hover:bg-band" aria-label="Close">
						<X size={18} />
					</button>
				</header>

				<div className="space-y-7 px-6 py-6">
					<section className="grid grid-cols-2 gap-3 text-[13px]">
						{[
							{ k: 'First touch', v: sale.first, i: sourceIcon(sale.first) },
							{ k: 'Last touch', v: sale.last, i: sourceIcon(sale.last) },
						].map((t) => (
							<div key={t.k} className="rounded-xl bg-band px-3 py-2.5">
								<div className="text-[11px] text-ink-3">{t.k}</div>
								<div className="mt-1 flex items-center gap-1.5 font-medium">
									<SourceIcon icon={t.i} label={t.v} size={14} />
									<span className="truncate">{t.v}</span>
								</div>
							</div>
						))}
						<p className="col-span-2 text-[12px] text-ink-3">
							{sale.attributionReason ? ATTRIBUTION_REASONS[sale.attributionReason] : sale.first === 'Unattributed' ? 'No visit was linked to this sale.'
								: sale.renewal ? 'Renewal credited to the original sources.' : days === 0 ? 'Bought on the first day.' : `${days} day${days === 1 ? '' : 's'} from first visit to payment.`}
						</p>
					</section>
					{sale.charged !== undefined && <dl className="space-y-2 text-[13px]">
						<div className="flex justify-between"><dt>Amount charged</dt><dd>{money(sale.charged, 2)}</dd></div>
						{!!sale.refund && <div className="flex justify-between"><dt>{sale.refunded ? 'Full refund' : 'Partial refund'}</dt><dd>{money(sale.refund, 2)}</dd></div>}
						<div className="flex justify-between"><dt>{sale.feeSource === 'processor' ? 'Processor-reported fees' : sale.feeSource === 'estimated' ? 'Estimated fees' : 'Payment fees (source unknown)'}</dt><dd>{money(sale.fee, 2)}</dd></div>
						<div className="flex justify-between font-semibold"><dt>Revenue after refunds, tax and fees</dt><dd>{money((sale.revenueAfterRefunds ?? sale.gross) - sale.fee, 2)}</dd></div>
					</dl>}

					<section>
						<h3 className="mb-3 text-[13px] font-semibold">Journey</h3>
						{!journey && <p className="text-[13px] text-ink-3">{failed ? 'Could not load this journey.' : 'Loading…'}</p>}
						{journey?.length === 0 && <p className="text-[13px] text-ink-3">No visits were linked to this payment.</p>}
						<ol className="relative space-y-4 border-l border-line pl-5">
							{(journey ?? []).map((step, i) => {
								const Icon = KIND_ICON[step.kind as keyof typeof KIND_ICON] ?? Eye;
								return (
									<li key={i} className="relative">
										<span className={`absolute top-0 -left-[31px] flex h-5 w-5 items-center justify-center rounded-full ring-4 ring-card ${step.kind === 'pay' ? 'bg-accent text-on-accent' : 'bg-band text-ink-2'}`}>
											<Icon size={11} strokeWidth={2.25} aria-hidden="true" />
										</span>
										<div className="text-[11px] text-ink-3">{step.t}</div>
										<div className="text-[14px]">{step.what}</div>
										{(step.src || step.detail) && (
											<div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-ink-2">
												{step.src && <span>via {step.src}</span>}
												{step.detail && <span>{step.detail}</span>}
											</div>
										)}
									</li>
								);
							})}
						</ol>
					</section>

					<section className="tnum rounded-xl bg-band px-4 py-3 text-[14px]">
						<div className="flex justify-between py-1"><span className="text-ink-2">Gross</span><span>{money(sale.gross, 2)}{sale.originalCurrency && sale.originalGross != null && <span className="ml-1.5 text-[12px] text-ink-3">({formatNativeMoney(sale.originalGross, sale.originalCurrency)})</span>}</span></div>
						{!!sale.refund && <div className="flex justify-between py-1"><span className="text-ink-2">{sale.refunded ? 'Refunded' : 'Partial refund'}</span><span className="text-ink-2">−{money(sale.refund, 2)}</span></div>}
						<div className="flex justify-between py-1"><span className="text-ink-2">{gatewayLabel(sale.gateway)} fee</span><span className="text-ink-2">−{money(sale.fee, 2)}</span></div>
						<div className="mt-1 flex justify-between border-t border-line pt-2 font-semibold"><span>You kept</span><span>{money((sale.revenueAfterRefunds ?? sale.gross) - sale.fee, 2)}</span></div>
					</section>
				</div>
			</aside>
		</div>
	);
}
