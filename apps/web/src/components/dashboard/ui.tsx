import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { formatMoney } from '@grosslytics/shared/money';
import { ArrowDownRight, ArrowUpRight, Bookmark, Camera, CreditCard, Monitor, Share2, Smartphone, Tablet } from 'lucide-react';
import { isAiCategory } from './attribution-story';

const GLYPHS = { '@desktop': Monitor, '@mobile': Smartphone, '@tablet': Tablet } as const;

export const CurrencyContext = createContext('USD');
export function useMoney(currency?: string) {
	const inherited = useContext(CurrencyContext);
	return (amount: number, digits = 0) => formatMoney(amount, currency ?? inherited, digits);
}
export const num = (n: number) => Math.round(n).toLocaleString('en-US');
export const compact = (n: number) => n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** Subtle two-bar Grosslytics brand mark (muted gross bar above brass net bar). */
export function GrosslyticsMark({ size = 16, label, subtle = false }: { size?: number; label?: string; subtle?: boolean }) {
	return (
		<span className={`inline-flex items-center gap-1.5 ${subtle ? 'text-ink-3' : 'text-ink'}`}>
			<svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true" className="shrink-0">
				<rect x="2" y="4.5" width="16" height="4.5" rx="1.5" fill="currentColor" opacity={subtle ? '0.32' : '0.24'} />
				<rect x="2" y="11" width="11" height="4.5" rx="1.5" fill="var(--accent)" opacity={subtle ? '0.82' : '1'} />
			</svg>
			{label && <span className={subtle ? 'font-mono text-[11px] tracking-[0.02em]' : 'font-editorial text-[15px] font-semibold tracking-[-0.015em]'}>{label}</span>}
		</span>
	);
}

/** Site favicon (or emoji flag / Direct glyph), falling back to a warm ledger monogram tile if the image fails. */
export function SourceIcon({ icon, label, size = 16 }: { icon?: string; label: string; size?: number }) {
	const [failed, setFailed] = useState(false);
	const box = { width: size, height: size };
	if (icon && /\p{Regional_Indicator}/u.test(icon)) return <span className="inline-block text-center leading-none" style={{ ...box, fontSize: size - 2 }} aria-hidden="true">{icon}</span>;
	if (icon && icon in GLYPHS) {
		const Glyph = GLYPHS[icon as keyof typeof GLYPHS];
		return <span className="inline-flex items-center justify-center text-ink-2" style={box} aria-hidden="true"><Glyph size={size - 2} strokeWidth={1.75} /></span>;
	}
	if (!icon) {
		const Glyph = /typed|bookmark/i.test(label) ? Bookmark : /checkout/i.test(label) ? CreditCard : Share2;
		return <span className="inline-flex items-center justify-center rounded-[4px] bg-band text-ink-2 ring-1 ring-line" style={box} aria-hidden="true"><Glyph size={size - 5} strokeWidth={2} /></span>;
	}
	if (failed) return <span className="inline-flex items-center justify-center rounded-[4px] bg-band font-mono text-[10px] font-semibold text-ink-2 ring-1 ring-line" style={box} aria-hidden="true">{label[0]?.toUpperCase()}</span>;
	// shortcut: favicons load from DuckDuckGo, which sees which domains a dashboard shows; proxy and cache them on the edge API before real customer data is displayed.
	return (
		<img
			src={`https://icons.duckduckgo.com/ip3/${icon}.ico`}
			alt=""
			width={size}
			height={size}
			loading="lazy"
			className="rounded-[4px]"
			onError={() => setFailed(true)}
		/>
	);
}

/** Percent change chip. `goodWhenUp` flips the colour for metrics where down is good. */
export function Delta({ now, before, goodWhenUp = true }: { now: number; before: number; goodWhenUp?: boolean }) {
	if (!before) return null;
	const pct = ((now - before) / before) * 100;
	const up = pct >= 0;
	const good = up === goodWhenUp;
	const Icon = up ? ArrowUpRight : ArrowDownRight;
	return (
		<span className={`tnum inline-flex items-center gap-0.5 font-mono text-[11.5px] font-medium ${good ? 'text-up' : 'text-down'}`}>
			<Icon size={12} strokeWidth={2.4} aria-hidden="true" />
			{Math.abs(pct).toFixed(1)}%
			<span className="sr-only">{up ? 'up' : 'down'} vs previous period</span>
		</span>
	);
}

export function Sparkline({ values, active }: { values: number[]; active?: boolean }) {
	const w = 72;
	const h = 22;
	const max = Math.max(...values, 1);
	const min = Math.min(...values);
	const flat = max - min < max * 0.02;
	const pts = values.map((v, i) => `${((i / Math.max(1, values.length - 1)) * w).toFixed(2)},${(flat ? h / 2 : h - 2 - ((v - min) / (max - min)) * (h - 4)).toFixed(2)}`).join(' ');
	return (
		<svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="overflow-visible">
			<polyline points={pts} fill="none" stroke={active ? 'var(--accent)' : 'var(--ink-3)'} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
		</svg>
	);
}

export function Panel(props: {
	title: string;
	subtitle?: string;
	icon?: ReactNode;
	tabs?: ReadonlyArray<{ id: string; label: string }>;
	tab?: string;
	onTab?: (id: string) => void;
	action?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<section className={`ledger-panel flex min-w-0 flex-col ${props.className ?? ''}`} aria-label={props.title}>
			<header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3">
				<div className="flex min-w-0 items-baseline gap-2.5">
					<h3 className="flex items-center gap-2 text-base font-semibold tracking-[-0.01em] text-ink">
						{props.icon && <span className="text-ink-3" aria-hidden="true">{props.icon}</span>}
						{props.title}
					</h3>
					{props.subtitle && <span className="ledger-stamp hidden text-ink-3 sm:inline">{props.subtitle}</span>}
				</div>
				<div className="flex items-center gap-3">
					{props.tabs && (
						<div className="flex gap-3 text-[0.8125rem]" role="tablist" aria-label={`${props.title} view`}>
							{props.tabs.map((t) => (
								<button
									key={t.id}
									type="button"
									role="tab"
									aria-selected={props.tab === t.id}
									onClick={() => props.onTab?.(t.id)}
									className={`border-b-2 pb-0.5 transition-colors ${props.tab === t.id ? 'border-accent font-semibold text-ink' : 'border-transparent text-ink-3 hover:text-ink-2'}`}
								>
									{t.label}
								</button>
							))}
						</div>
					)}
					{props.action}
				</div>
			</header>
			<div className="flex-1 px-2 pt-2.5 pb-3">{props.children}</div>
		</section>
	);
}

export interface ListRow {
	key: string;
	label: string;
	icon?: string;
	visitors: number;
	revenue: number;
	sales?: number;
	note?: string;
}

/**
 * Ranked ledger list with revenue-tinted attribution bars, AI Search badge detection,
 * best-RPV highlight, and optional 1-click snapshot button per row.
 */
export function BarList(props: {
	rows: ListRow[];
	revenueLabel: string;
	sortBy: 'visitors' | 'revenue';
	onSort: (s: 'visitors' | 'revenue') => void;
	onPick?: (key: string) => void;
	onShareRow?: (row: ListRow) => void;
	active?: string;
	showIcons?: boolean;
	limit?: number;
}) {
	const money = useMoney();
	const rows = [...props.rows].sort((a, b) => b[props.sortBy] - a[props.sortBy]).slice(0, props.limit ?? 8);
	const max = Math.max(...rows.map((r) => Math.max(0, r[props.sortBy])), 1);
	const totalRev = props.rows.reduce((sum, r) => sum + Math.max(0, r.revenue), 0);

	// Highlight the single highest RPV row among qualifying rows (>= 10 visitors, positive revenue)
	const bestRpvKey =
		rows.length > 1
			? rows
					.filter((r) => r.visitors >= 10 && r.revenue > 0)
					.sort((a, b) => b.revenue / b.visitors - a.revenue / a.visitors)[0]?.key
			: undefined;

	const head = (id: 'visitors' | 'revenue', label: string) => (
		<button
			type="button"
			onClick={() => props.onSort(id)}
			className={`w-[4.75rem] text-right transition-colors hover:text-ink ${props.sortBy === id ? 'font-semibold text-ink' : ''}`}
			aria-pressed={props.sortBy === id}
		>
			{label}
			{props.sortBy === id && <span className="text-accent" aria-hidden="true"> ↓</span>}
		</button>
	);

	return (
		<div className="tnum text-sm">
			<div className="flex items-center justify-end gap-2 px-3 pb-2 font-mono text-xs uppercase tracking-[0.05em] text-ink-3">
				{head('visitors', 'Visitors')}
				{head('revenue', props.revenueLabel)}
				<span className="hidden w-[4.5rem] text-right sm:inline">Rev / vis</span>
				{props.onShareRow && <span className="w-7 shrink-0" aria-hidden="true" />}
			</div>
			<ul className="space-y-0.5">
				{rows.map((r, idx) => {
					const isActive = props.active === r.key;
					const dim = props.active && !isActive;
					const ai = isAiCategory(r.note) || /\(ai\)/i.test(r.key);
					const sharePct = totalRev > 0 && r.revenue > 0 ? Math.round((r.revenue / totalRev) * 100) : 0;
					const rpv = r.revenue / Math.max(1, r.visitors);
					const isBestRpv = bestRpvKey === r.key;
					const barRatio = Math.max(0, r[props.sortBy]) / max;
					const revSort = props.sortBy === 'revenue';
					const barBg = revSort
						? idx === 0 || ai
							? 'color-mix(in srgb, var(--net) 16%, transparent)'
							: 'color-mix(in srgb, var(--net) 10%, transparent)'
						: 'var(--gross-bar)';

					return (
						<li key={r.key} className={`group/row flex items-center gap-1 transition-opacity ${dim ? 'opacity-40' : ''}`}>
							<button
								type="button"
								onClick={() => props.onPick?.(r.key)}
								disabled={!props.onPick}
								title={props.onPick ? `Filter by ${r.label}` : undefined}
								className={`relative flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-[8px] px-3 py-[8px] text-left transition-colors enabled:hover:bg-band/70 ${isActive ? 'ring-1 ring-accent/40 bg-accent-soft/45' : ''}`}
							>
								<span
									className="absolute inset-y-[3px] left-1 rounded-[5px] transition-all duration-300"
									style={{
										width: `calc(${barRatio * 100}% * 0.62)`,
										background: barBg,
										borderLeft: revSort && barRatio > 0.04 ? '2px solid var(--net)' : undefined,
									}}
									aria-hidden="true"
								/>
								<span className="relative flex min-w-0 flex-1 items-center gap-2">
									{props.showIcons !== false && <SourceIcon icon={r.icon} label={r.label} />}
									<span className="truncate font-medium text-ink">{r.label}</span>
									{ai ? (
										<span className="hidden shrink-0 rounded-[4px] bg-accent-soft px-1.5 py-[1px] font-mono text-[10px] font-medium uppercase tracking-[0.04em] text-accent sm:inline">
											AI
										</span>
									) : (
										r.note && <span className="hidden shrink-0 truncate font-mono text-[11px] text-ink-3 lg:inline">{r.note}</span>
									)}
								</span>
								<span className="relative w-[4.75rem] text-right text-ink-2">{compact(r.visitors)}</span>
								<span className="relative flex w-[4.75rem] flex-col items-end leading-tight">
									<span className="font-semibold text-ink">{money(r.revenue)}</span>
									{revSort && sharePct >= 1 && (
										<span className="font-mono text-[10px] text-ink-3">{sharePct}%</span>
									)}
								</span>
								<span
									className={`relative hidden w-[4.5rem] text-right sm:inline ${isBestRpv ? 'font-semibold text-accent' : 'text-ink-2'}`}
									title={isBestRpv ? 'Highest revenue per visitor' : undefined}
								>
									{money(rpv, 2)}
								</span>
							</button>
							{props.onShareRow && (
								<button
									type="button"
									disabled={r.revenue <= 0}
									onClick={() => props.onShareRow?.(r)}
									aria-label={`Create share card for ${r.label}`}
									title={r.revenue > 0 ? `Share ${r.label} attribution card` : 'No revenue to share'}
									className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-ink-3 opacity-60 transition-all hover:bg-accent-soft hover:text-accent hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-0 sm:opacity-0 sm:group-hover/row:opacity-100"
								>
									<Camera size={13} aria-hidden="true" />
								</button>
							)}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

/** Width of an element, for SVG charts drawn in real pixels (keeps rounded corners undistorted). */
export function useWidth<T extends HTMLElement>() {
	const ref = useRef<T>(null);
	const [width, setWidth] = useState(0);
	useEffect(() => {
		if (!ref.current) return;
		const ro = new ResizeObserver(([e]) => setWidth(e!.contentRect.width));
		ro.observe(ref.current);
		return () => ro.disconnect();
	}, []);
	return [ref, width] as const;
}

/** RFC 4180 CSV. Text that a spreadsheet would run as a formula (a referrer named "=cmd…") gets a leading apostrophe. */
export function toCsv(rows: Array<Array<string | number>>): string {
	const cell = (v: string | number) => {
		const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) && Number.isNaN(Number(v)) ? `'${v}` : String(v);
		return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
	};
	return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

export function downloadCsv(name: string, rows: Array<Array<string | number>>) {
	const a = document.createElement('a');
	a.href = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }));
	a.download = name;
	a.click();
	URL.revokeObjectURL(a.href);
}
