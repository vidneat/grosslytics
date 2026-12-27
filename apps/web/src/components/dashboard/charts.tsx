import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { StickyNote, Tag } from 'lucide-react';
import { Delta, GrosslyticsMark, num, useMoney, useWidth } from './ui';
import { keepRatePct } from './attribution-story';

export interface Point {
	label: string;
	value: number;
	prev?: number;
	/** Extra tooltip lines: [label, formatted value] */
	rows?: Array<[string, string]>;
	notes?: Array<{ date: string; text: string }>;
	/** Sales in this bucket, drawn as a brass marker above the bar; 0 or missing draws nothing */
	sales?: number;
}

const H = 272;
const PAD = { top: 30, right: 12, bottom: 28, left: 56 };
const TICKS = [0.25, 0.5, 0.75, 1];

function niceCeil(v: number): number {
	if (v <= 0) return 1;
	const mag = 10 ** Math.floor(Math.log10(v));
	return [1, 2, 4, 5, 8, 10].map((m) => m * mag).find((x) => x >= v) ?? 10 * mag;
}

const PIN_SIZE = 28;

function SourcePin({ notes, center, width }: { notes: NonNullable<Point['notes']>; center: number; width: number }) {
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLDivElement>(null);
	const tooltipId = useId();
	const first = notes[0]!;
	const productHunt = notes.length === 1 && /\bproduct\s*hunt\b/i.test(first.text);
	const pricing = /\b(pricing|price)\b/i.test(first.text);
	const tipWidth = Math.min(240, width - 8);
	const tipLeft = Math.min(Math.max(4, center - tipWidth / 2), width - tipWidth - 4);

	useEffect(() => {
		if (!open) return;
		const dismiss = (event: PointerEvent) => {
			if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setOpen(false);
		};
		document.addEventListener('pointerdown', dismiss);
		document.addEventListener('keydown', escape);
		return () => {
			document.removeEventListener('pointerdown', dismiss);
			document.removeEventListener('keydown', escape);
		};
	}, [open]);

	return (
		<div ref={root} className={`absolute top-0 ${open ? 'z-20' : 'z-10'}`} style={{ left: center - PIN_SIZE / 2 }}
			onPointerEnter={(e) => { if (e.pointerType !== 'touch') setOpen(true); }}
			onPointerLeave={(e) => { if (e.pointerType !== 'touch') setOpen(false); }}
			onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
			<button type="button" className={`relative grid size-7 cursor-pointer place-items-center rounded-lg font-sans text-sm font-bold after:absolute after:-bottom-1 after:size-2 after:rotate-45 after:bg-inherit ${productHunt ? 'bg-[#b64126] text-white' : 'bg-ink text-canvas'}`}
				onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
				aria-label={notes.length === 1 ? `Chart note: ${first.text}` : `View ${notes.length} chart notes`}
				aria-describedby={open ? tooltipId : undefined}>
				{notes.length > 1 ? notes.length : productHunt ? 'P' : pricing ? <Tag size={15} aria-hidden="true" /> : <StickyNote size={15} aria-hidden="true" />}
			</button>
			{open && (
				<div className="absolute top-full pt-2" style={{ left: tipLeft - center + PIN_SIZE / 2, width: tipWidth }}>
					<div id={tooltipId} role="tooltip" className="max-h-44 overflow-y-auto rounded-lg bg-ink px-3 py-2 text-canvas shadow-md">
						{notes.map((note, i) => (
							<div key={i} className="py-1">
								<div className="font-mono text-[11px] uppercase tracking-wide opacity-80">{note.date}</div>
								<div className="mt-0.5 whitespace-pre-wrap text-sm font-medium [overflow-wrap:anywhere]">{note.text}</div>
							</div>
						))}
					</div>
				</div>
			)}
		</div>
	);
}

/**
 * Editorial Financial Ledger bar chart.
 * Previous period sits as a wider recessed warm-graphite bar behind the crisp brass/ink active column —
 * echoing the Grosslytics two-bar mark with zero tangled lines.
 */
export function MainChart(props: {
	points: Point[];
	color: string;
	format: (v: number) => string;
	showPrev: boolean;
	/** The last bucket is still filling up (today, or this hour) */
	partial?: boolean;
	/** Subtle branded footer strip rendered inside the chart frame for clean direct screenshots */
	summary?: ReactNode;
	stamp?: string;
	shareDomain?: string;
}) {
	const [ref, width] = useWidth<HTMLDivElement>();
	const [hover, setHover] = useState<number | null>(null);
	const pts = props.points;
	const n = pts.length;
	const innerW = Math.max(0, width - PAD.left - PAD.right);
	const innerH = H - PAD.top - PAD.bottom;
	const values = pts.flatMap((p) => (props.showPrev ? [p.value, p.prev ?? 0] : [p.value]));
	const peak = Math.max(0, ...values);
	const trough = Math.min(0, ...values);
	const ceil = peak > 0 ? niceCeil(peak) : 0;
	const floor = trough < 0 ? -niceCeil(-trough) : 0;
	const chartMax = ceil === floor ? 1 : ceil;
	const ticks = [
		...(floor < 0 ? TICKS.map((t) => floor * t) : []),
		0,
		...(ceil > 0 ? TICKS.map((t) => ceil * t) : []),
	];
	const step = innerW / Math.max(1, n);
	const x = (i: number) => PAD.left + step * (i + 0.5);
	const y = (v: number) => PAD.top + ((chartMax - v) / (chartMax - floor)) * innerH;
	const barW = Math.max(3, Math.min(24, step * 0.54));
	const ghostW = Math.min(step * 0.88, barW + Math.max(3, barW * 0.48));
	const peakIdx = pts.reduce((best, p, i) => (p.value > (pts[best]?.value ?? -Infinity) ? i : best), 0);

	// Crisp chamfered ledger bar anchored flush to the zero baseline.
	const bar = (i: number, v: number, w: number, radius = 3) => {
		const end = y(v);
		const base = y(0);
		const r = Math.min(radius, w / 2, Math.abs(base - end) / 2);
		const arc = v < 0 ? -r : r;
		return `M${x(i) - w / 2},${base} V${end + arc} q0,${-arc} ${r},${-arc} h${w - 2 * r} q${r},0 ${r},${arc} V${base} Z`;
	};

	// Nearby dates share one target when the chart is too narrow for separate pins.
	const pins: Array<{ center: number; notes: NonNullable<Point['notes']> }> = [];
	pts.forEach((point, i) => {
		if (!point.notes?.length) return;
		const center = Math.min(x(i), width - PIN_SIZE / 2);
		const previous = pins.at(-1);
		if (previous && center - previous.center < PIN_SIZE + 4) previous.notes.push(...point.notes);
		else pins.push({ center, notes: [...point.notes] });
	});
	const labelEvery = Math.ceil(n / Math.max(2, Math.floor(innerW / 84)));
	const h = hover;
	const at = h === null ? undefined : pts[h];
	const move = (e: React.PointerEvent<SVGSVGElement>) => {
		const i = Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - PAD.left) / step);
		setHover(i >= 0 && i < n ? i : null);
	};

	return (
		<div>
			<div ref={ref} className="relative w-full select-none" style={{ height: H }}>
				{width > 0 && (
					<svg
						width={width}
						height={H}
						role="img"
						aria-label="Chart of the selected metric over time"
						className="touch-pan-y"
						onPointerMove={move}
						onPointerDown={move}
						onPointerLeave={() => setHover(null)}
					>
						{/* Architectural ledger gridlines */}
						{ticks.map((t) => (
							<g key={t}>
								<line
									x1={PAD.left}
									x2={width - PAD.right}
									y1={y(t)}
									y2={y(t)}
									stroke={t === 0 ? 'var(--line-strong)' : 'var(--line)'}
									strokeWidth={t === 0 ? 1.25 : 1}
									strokeDasharray={t ? '2 4' : undefined}
								/>
								<text
									x={PAD.left - 10}
									y={y(t)}
									dy="0.32em"
									textAnchor="end"
									fontSize="10.5"
									fontFamily="var(--font-mono)"
									fill="var(--ink-3)"
								>
									{props.format(t)}
								</text>
							</g>
						))}

						{/* Hover crosshair hairline */}
						{h !== null && (
							<line
								x1={x(h)}
								x2={x(h)}
								y1={PAD.top - 4}
								y2={PAD.top + innerH}
								stroke="var(--line-strong)"
								strokeDasharray="2 3"
							/>
						)}

						{/* X-axis dates in mono */}
						{pts.map((p, i) =>
							i % labelEvery === 0 ? (
								<text
									key={`l${i}`}
									x={x(i)}
									y={H - 7}
									textAnchor="middle"
									fontSize="10.5"
									fontFamily="var(--font-mono)"
									fill={h === i ? 'var(--ink)' : 'var(--ink-3)'}
									fontWeight={h === i ? '600' : '400'}
								>
									{p.label}
								</text>
							) : null,
						)}

						{pts.map((p, i) => p.notes?.length ? (
							<line key={i} x1={x(i)} x2={x(i)} y1={PAD.top} y2={PAD.top + innerH} stroke="var(--ink-3)" strokeDasharray="2 3" opacity="0.55" />
						) : null)}

						{/* Recessed previous-period baseline bars */}
						{props.showPrev &&
							pts.map((p, i) => (
								<path key={`p${i}`} d={bar(i, p.prev ?? 0, ghostW, 2.5)} fill="var(--gross-bar)" opacity={h !== null && h !== i ? 0.45 : 0.85} />
							))}

						{/* Primary brass / ink ledger bars */}
						{pts.map((p, i) => {
							const isHovered = h === i;
							const isPeak = h === null && i === peakIdx && p.value > 0 && n > 3;
							const opacity = (h !== null && !isHovered ? 0.36 : 1) * (props.partial && i === n - 1 ? 0.55 : 1);
							return (
								<g key={i}>
									<path d={bar(i, p.value, barW, 2.5)} fill={props.color} opacity={opacity} />
									{(isHovered || isPeak) && p.value > 0 && (
										<rect
											x={x(i) - barW / 2}
											y={y(p.value)}
											width={barW}
											height={2.5}
											rx={1}
											fill="var(--ink)"
											opacity={isHovered ? 0.55 : 0.25}
										/>
									)}
								</g>
							);
						})}

						{/* Sparse sale markers */}
						{pts.map((p, i) =>
							p.sales ? (
								<g key={`s${i}`} transform={`translate(${x(i)},${Math.max(PAD.top + 8, y(Math.max(p.value, props.showPrev ? p.prev ?? 0 : 0)) - 12)})`}>
									<circle r="7.5" fill="var(--up)" stroke="var(--card)" strokeWidth="2" />
									<text textAnchor="middle" dy="0.34em" fontSize="9" fontWeight="700" fontFamily="var(--font-mono)" fill="var(--on-accent)">
										{p.sales > 1 ? (p.sales > 99 ? '99+' : p.sales) : '$'}
									</text>
								</g>
							) : null,
						)}
					</svg>
				)}

				{width > 0 && pins.map((pin) => (
					<SourcePin key={`${pin.notes[0]!.date}:${pin.notes[0]!.text}`} {...pin} width={width} />
				))}

				{at && (
					<div
						className="tnum pointer-events-none absolute top-1 z-10 w-56 rounded-[10px] border border-line-strong bg-card px-3.5 py-2.5 text-[12px] shadow-[0_8px_24px_-8px_rgb(0_0_0/0.16)]"
						style={{ left: Math.max(0, x(h!) > width / 2 ? x(h!) - step / 2 - 232 : Math.min(width - 224, x(h!) + step / 2 + 10)) }}
						role="status"
					>
						<div className="flex items-baseline justify-between gap-2 border-b border-line pb-1.5">
							<span className="font-mono text-[11.5px] font-semibold text-ink">{at.label}</span>
							{props.partial && h === n - 1 && <span className="font-mono text-[10.5px] uppercase text-ink-3">so far</span>}
						</div>
						{at.notes?.map((note, i) => <div key={i} className="mt-1.5 text-[11.5px] font-medium text-accent [overflow-wrap:anywhere]">{note.text}</div>)}
						<div className="mt-1.5 flex items-center justify-between gap-3">
							<span className="flex items-center gap-1.5 text-ink-2">
								<span className="h-2.5 w-2.5 rounded-[2px]" style={{ background: props.color }} />
								This period
							</span>
							<span className="flex items-center gap-1.5 font-semibold text-ink">
								{props.format(at.value)}
								{props.showPrev && <Delta now={at.value} before={at.prev ?? 0} />}
							</span>
						</div>
						{props.showPrev && at.prev !== undefined && (
							<div className="mt-0.5 flex justify-between gap-3">
								<span className="flex items-center gap-1.5 text-ink-2">
									<span className="h-2.5 w-2.5 rounded-[2px] bg-gross-bar" />
									Previous
								</span>
								<span className="text-ink-2">{props.format(at.prev)}</span>
							</div>
						)}
						{at.rows && at.rows.length > 0 && (
							<dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 border-t border-dashed border-line pt-1.5 text-ink-2">
								{at.rows.map(([k, v]) => (
									<div key={k} className="contents">
										<dt>{k}</dt>
										<dd className="text-right font-medium text-ink">{v}</dd>
									</div>
								))}
							</dl>
						)}
					</div>
				)}
			</div>

			{/* Subtle Grosslytics signature ledger footer inside the chart frame */}
			{(props.summary || props.stamp) && (
				<div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-line px-1 pt-2.5 text-[11.5px] text-ink-3">
					<div className="tnum font-mono text-[11px]">{props.summary}</div>
					<div className="flex items-center gap-2.5">
						{props.stamp && <span className="hidden font-mono text-[10.5px] uppercase tracking-[0.05em] text-ink-3 sm:inline">{props.stamp}</span>}
						<GrosslyticsMark
							size={13}
							subtle
							label={props.shareDomain ? `grosslytics.com/share/${props.shareDomain}` : 'Grosslytics'}
						/>
					</div>
				</div>
			)}
		</div>
	);
}

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * 7×24 sales heatmap: green for sales, crimson for refunds (darker = more).
 * The three busiest sales hours get a crisp ink outline.
 */
export function Heatmap({ grid, refunds, total, timeZone = 'UTC' }: { grid: number[][]; refunds?: number[][]; total: number; timeZone?: string }) {
	const [hover, setHover] = useState<[number, number] | null>(null);
	const flat = grid.flat();
	const sum = flat.reduce((a, b) => a + b, 0) || 1;
	const max = Math.max(...flat, 0.0001);
	const maxR = Math.max(...(refunds?.flat() ?? []), 0.0001);
	const top3 = [...flat].filter((v) => v > 0).sort((a, b) => b - a)[2] ?? Math.min(...flat.filter((v) => v > 0), Infinity);
	const sales = (v: number) => (v / sum) * total;
	const hourLabel = (hr: number) => `${hr % 12 || 12}${hr < 12 ? 'am' : 'pm'}`;
	const tint = (color: string, share: number) => `color-mix(in srgb, ${color} ${20 + share * 72}%, var(--band))`;
	const tip = (d: number, hr: number) => {
		const s = sales(grid[d]![hr]!);
		const r = refunds?.[d]?.[hr] ?? 0;
		const sTxt = `${Number.isInteger(s) ? s : s.toFixed(1)} ${s === 1 ? 'sale' : 'sales'}`;
		return `${DAYS[d]} ${hourLabel(hr)} ${timeZone}: ${sTxt}${r ? `, ${r} ${r === 1 ? 'refund' : 'refunds'}` : ''}`;
	};
	return (
		<div className="tnum px-3">
			<div className="grid grid-cols-[2.25rem_repeat(24,minmax(0,1fr))] gap-[3px]" onMouseLeave={() => setHover(null)}>
				{grid.map((row, d) => (
					<div key={d} className="contents">
						<span className="self-center font-mono text-[10.5px] text-ink-3">{DAYS[d]}</span>
						{row.map((v, hr) => {
							const r = refunds?.[d]?.[hr] ?? 0;
							const bg = v > 0 ? tint('var(--up)', v / max) : r > 0 ? tint('var(--down)', r / maxR) : 'var(--band)';
							return (
								<span
									key={hr}
									onMouseEnter={() => setHover([d, hr])}
									className={`relative aspect-square rounded-[3px] ${v > 0 && v >= top3 ? 'ring-[1.5px] ring-ink' : ''}`}
									style={{ background: bg }}
								>
									{v > 0 && r > 0 && <span className="absolute top-[2px] right-[2px] h-1.5 w-1.5 rounded-full bg-down" aria-hidden="true" />}
								</span>
							);
						})}
					</div>
				))}
				<span />
				{Array.from({ length: 24 }, (_, hr) => (
					<span key={hr} className="text-center font-mono text-[9.5px] text-ink-3">{hr % 6 === 0 ? hourLabel(hr) : ''}</span>
				))}
			</div>
			<p className="mt-2.5 flex min-h-4 flex-wrap items-center gap-x-3 font-mono text-[11px] text-ink-2" role="status">
				{hover ? (
					tip(hover[0], hover[1])
				) : (
					<>
						<span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[2px] bg-up" />Sales</span>
						<span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[2px] bg-down" />Refunds</span>
						<span className="text-ink-3">Outlined: busiest hours ({timeZone})</span>
					</>
				)}
			</p>
		</div>
	);
}

export function Milestones({ steps }: { steps: Array<{ label: string; count: number; revenue?: number }> }) {
	const money = useMoney();
	const max = Math.max(1, ...steps.map((step) => step.count));
	return (
		<ol className="tnum space-y-3 px-3">
			{steps.map((s, idx) => {
				const prev = idx > 0 ? steps[idx - 1]!.count : 0;
				const rate = prev > 0 && s.count <= prev ? Math.round((s.count / prev) * 100) : null;
				return (
					<li key={`${idx}-${s.label}`}>
						<div className="mb-1 flex items-baseline justify-between text-[13px]">
							<span className="text-ink-2">{s.label}</span>
							<span className={`font-semibold ${idx === steps.length - 1 ? 'text-accent' : 'text-ink'}`}>
								{num(s.count)}
								{rate !== null && <span className="ml-1.5 font-mono text-[11px] font-normal text-ink-3">{rate}%</span>}
								{s.revenue !== undefined && s.revenue > 0 && (
									<span className="ml-1.5 font-mono text-[11px] font-normal text-accent">{money(s.revenue)}</span>
								)}
							</span>
						</div>
						<div className="h-2 overflow-hidden rounded-[4px] bg-band">
							<div
								className={`h-full rounded-[4px] ${idx === steps.length - 1 ? 'bg-net' : 'bg-ink/40'}`}
								style={{ width: `${(s.count / max) * 100}%` }}
							/>
						</div>
					</li>
				);
			})}
		</ol>
	);
}

/** Editorial Gross → Net financial waterfall ledger. */
export function ProfitBridge({ gross, fee, ad, aiCogs = 0 }: { gross: number; fee: number; ad: number; aiCogs?: number }) {
	const money = useMoney();
	const profit = gross - fee - ad - aiCogs;
	const keepPct = keepRatePct(gross, profit);
	const steps = [
		{ label: 'Gross revenue', from: 0, to: gross, tone: 'bg-gross-bar', value: money(gross, 2), divider: false, bold: false },
		{ label: 'Payment fees', from: gross - fee, to: gross, tone: 'bg-fee', value: money(-fee, 2), divider: false, bold: false },
		{ label: 'Ad spend', from: gross - fee - ad, to: gross - fee, tone: 'bg-fee/65', value: money(-ad, 2), divider: false, bold: false },
		...(aiCogs > 0 ? [{ label: 'AI COGS', from: profit, to: gross - fee - ad, tone: 'bg-fee/45', value: money(-aiCogs, 2), divider: false, bold: false }] : []),
		{ label: 'Kept net', from: 0, to: profit, tone: 'bg-net', value: money(profit, 2), divider: true, bold: true },
	];
	const min = Math.min(0, profit, gross - fee, gross - fee - ad);
	const scale = Math.max(1, gross - min, gross - fee - min);
	return (
		<div className="tnum px-3">
			{keepPct !== null && (
				<div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b border-line pb-2.5">
					<p className="font-editorial text-[17px] leading-snug text-ink">
						You kept <span className="font-semibold italic text-accent">{keepPct.toFixed(1)}%</span> of gross
					</p>
					{ad > 0 && (
						<span className="rounded-[6px] bg-band px-2 py-0.5 font-mono text-[11px] font-medium text-ink-2 ring-1 ring-line">
							MER {(gross / ad).toFixed(2)}×
						</span>
					)}
				</div>
			)}
			<ul className="space-y-2.5">
				{steps.map((s) => (
					<li
						key={s.label}
						className={`grid grid-cols-[6.75rem_1fr_5.25rem] items-center gap-3 text-[13px] ${s.divider ? 'border-t border-dashed border-line-strong pt-2.5' : ''}`}
					>
						<span className={s.bold ? 'font-semibold text-ink' : 'text-ink-2'}>{s.label}</span>
						<span className="relative h-5 rounded-[5px] bg-band">
							<span
								className={`absolute inset-y-0 rounded-[4px] ${s.tone}`}
								style={{
									left: `${((Math.min(s.from, s.to) - min) / scale) * 100}%`,
									width: `${(Math.abs(s.to - s.from) / scale) * 100}%`,
								}}
							/>
						</span>
						<span className={`text-right ${s.bold ? 'font-semibold text-accent' : 'text-ink'}`}>{s.value}</span>
					</li>
				))}
				<li className="pt-1 font-mono text-[11px] text-ink-3">
					Gross excludes sales tax and reflects refunds.
				</li>
			</ul>
		</div>
	);
}

export function MiniBars({ rows }: { rows: Array<{ label: string; share: number }> }) {
	const max = Math.max(0.0001, ...rows.map((r) => r.share));
	return (
		<ul className="tnum space-y-2.5 px-3">
			{rows.map((r, i) => (
				<li key={r.label} className="grid grid-cols-[5.5rem_1fr_2.75rem] items-center gap-3 text-[13px]">
					<span className="text-ink-2">{r.label}</span>
					<span className="h-2 overflow-hidden rounded-[4px] bg-band">
						<span className={`block h-full rounded-[4px] ${i === 0 ? 'bg-net' : 'bg-ink/45'}`} style={{ width: `${(r.share / max) * 100}%` }} />
					</span>
					<span className="text-right font-mono text-[12px] font-medium">{Math.round(r.share * 100)}%</span>
				</li>
			))}
		</ul>
	);
}
