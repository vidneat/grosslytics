import { useEffect, useRef, useState } from 'react';
import { Send, Sparkles, X } from 'lucide-react';
import type { DashCustomRange, DashFilter, DashMode, DashModel, DashRange } from '@grosslytics/shared/dashboard';
import { apiFetch, type Connection } from './api';
import { num, useMoney } from './ui';

interface AskResult {
	answer: string;
	chart?: { title: string; rows: Array<{ label: string; value: number; formatted: string }> };
	receipt: {
		range: string;
		model: string;
		mode: string;
		currency: string;
		visitors: number;
		sales: number;
		keptCents: number;
		aiCogsCents: number;
		provider: string;
	};
}

const PROMPTS = [
	'Which channel drives the highest real profit?',
	'Where is my funnel leaking revenue?',
	'Summarize AI Search and LLM COGS impact',
];

function FormattedText({ text }: { text: string }) {
	const lines = text.split('\n').filter((l) => l.trim());
	return (
		<div className="space-y-2 text-[13.5px] leading-relaxed text-ink">
			{lines.map((line, lineIdx) => (
				<p key={`${lineIdx}-${line.slice(0, 24)}`}>
					{line.split(/(\*\*[^*]+\*\*)/g).map((part, partIdx) =>
						part.startsWith('**') && part.endsWith('**') ? (
							<strong key={`${partIdx}-${part.slice(0, 16)}`} className="font-semibold text-ink">{part.slice(2, -2)}</strong>
						) : (
							<span key={`${partIdx}-${part.slice(0, 16)}`}>{part}</span>
						),
					)}
				</p>
			))}
		</div>
	);
}

/** Grounded "Ask Grosslytics" AI Profit Analyst drawer. Never runs LLM-generated SQL. */
export function AiAnalystDrawer(props: {
	open: boolean;
	onClose: () => void;
	conn: Connection;
	range: DashRange;
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
	filters: DashFilter[];
}) {
	const { open, onClose, conn, range, custom, model, mode, filters } = props;
	const money = useMoney();
	const inputRef = useRef<HTMLInputElement>(null);
	const [question, setQuestion] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [result, setResult] = useState<AskResult | null>(null);

	useEffect(() => {
		if (!open) return;
		const prev = document.activeElement as HTMLElement | null;
		inputRef.current?.focus();
		const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
		window.addEventListener('keydown', onKey);
		return () => {
			window.removeEventListener('keydown', onKey);
			prev?.focus();
		};
	}, [open, onClose]);

	if (!open) return null;

	const ask = async (q: string) => {
		const trimmed = q.trim();
		if (trimmed.length < 2 || busy) return;
		setQuestion(trimmed);
		setBusy(true);
		setError('');
		try {
			const body: Record<string, unknown> = {
				siteId: conn.siteId,
				question: trimmed,
				range,
				model,
				mode,
				...(range === 'custom' && custom ? custom : {}),
				...Object.fromEntries(filters.map((f) => [f.dim, f.value])),
			};
			setResult(await apiFetch<AskResult>(conn, '/api/stats/ask', { method: 'POST', body: JSON.stringify(body) }));
		} catch (err) {
			setError((err as Error).message || 'Could not reach the AI analyst.');
		} finally {
			setBusy(false);
		}
	};

	const maxChart = Math.max(1, ...(result?.chart?.rows.map((r) => Math.abs(r.value)) ?? [1]));

	return (
		<dialog open className="fixed inset-0 z-[60] m-0 flex h-full w-full max-w-none justify-end bg-transparent p-0" aria-modal="true" aria-labelledby="ai-analyst-title">
			<button type="button" className="absolute inset-0 cursor-default bg-black/30 backdrop-blur-[2px]" onClick={onClose} aria-label="Close AI analyst" tabIndex={-1} />
			<aside className="relative flex h-full w-full max-w-[460px] flex-col overflow-y-auto bg-card shadow-2xl ring-1 ring-line">
				<header className="sticky top-0 flex items-center justify-between gap-3 border-b border-line bg-card/95 px-6 py-4 backdrop-blur">
					<div className="flex items-center gap-2">
						<Sparkles size={16} className="text-accent" aria-hidden="true" />
						<h2 id="ai-analyst-title" className="text-[16px] font-semibold tracking-[-0.015em]">Ask Grosslytics</h2>
					</div>
					<button type="button" onClick={onClose} className="rounded-full p-1.5 text-ink-2 hover:bg-band" aria-label="Close">
						<X size={18} />
					</button>
				</header>

				<div className="flex-1 space-y-5 px-6 py-5">
					<p className="text-[12.5px] text-ink-2">
						Answers come strictly from your current site’s verified ledger ({range.toUpperCase()} · {mode} · {model}).
					</p>

					<form
						className="flex gap-2"
						onSubmit={(e) => {
							e.preventDefault();
							void ask(question);
						}}
					>
						<input
							ref={inputRef}
							className="min-w-0 flex-1 rounded-lg bg-band px-3 py-2 text-[13.5px] text-ink ring-1 ring-line placeholder:text-ink-3"
							placeholder="Ask about profit, channels, funnel, or AI COGS…"
							value={question}
							onChange={(e) => setQuestion(e.target.value)}
							maxLength={500}
							required
						/>
						<button type="submit" className="btn btn-primary shrink-0 !px-3 !py-2 !text-[13px]" disabled={busy || question.trim().length < 2}>
							<Send size={14} aria-hidden="true" />
							{busy ? 'Thinking…' : 'Ask'}
						</button>
					</form>

					<div className="flex flex-wrap gap-1.5">
						{PROMPTS.map((p) => (
							<button
								key={p}
								type="button"
								disabled={busy}
								onClick={() => void ask(p)}
								className="rounded-full border border-line bg-band/70 px-2.5 py-1 text-left text-[11.5px] text-ink-2 transition-colors hover:border-line-strong hover:text-ink"
							>
								{p}
							</button>
						))}
					</div>

					{error && <p className="rounded-lg bg-down/10 px-3 py-2 text-[13px] text-down" role="alert">{error}</p>}

					{result && (
						<div className="space-y-4">
							<div className="rounded-xl border border-line bg-band/40 p-4">
								<FormattedText text={result.answer} />
							</div>

							{result.chart && result.chart.rows.length > 0 && (
								<div className="rounded-xl border border-line p-4">
									<div className="mb-2.5 font-mono text-[11px] uppercase tracking-[0.05em] text-ink-3">{result.chart.title}</div>
									<ul className="tnum space-y-2 text-[12.5px]">
										{result.chart.rows.map((r) => (
											<li key={r.label} className="grid grid-cols-[1fr_5.5rem_5rem] items-center gap-2">
												<span className="truncate text-ink-2" title={r.label}>{r.label}</span>
												<span className="h-2 overflow-hidden rounded bg-band">
													<span className="block h-full rounded bg-net" style={{ width: `${(Math.abs(r.value) / maxChart) * 100}%` }} />
												</span>
												<span className="text-right font-mono font-medium">{r.formatted}</span>
											</li>
										))}
									</ul>
								</div>
							)}

							<details className="rounded-xl border border-line bg-band/30 px-3.5 py-2.5 text-[12px] text-ink-2">
								<summary className="cursor-pointer font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-ink-3">
									Verified Data Receipt · {result.receipt.provider}
								</summary>
								<dl className="tnum mt-2 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11.5px]">
									<dt className="text-ink-3">Visitors</dt><dd className="text-right">{num(result.receipt.visitors)}</dd>
									<dt className="text-ink-3">Sales</dt><dd className="text-right">{num(result.receipt.sales)}</dd>
									<dt className="text-ink-3">Kept ({result.receipt.mode})</dt><dd className="text-right">{money(result.receipt.keptCents, 2)}</dd>
									{result.receipt.aiCogsCents > 0 && (
										<>
											<dt className="text-ink-3">AI COGS</dt><dd className="text-right">{money(result.receipt.aiCogsCents, 2)}</dd>
										</>
									)}
									<dt className="text-ink-3">Window</dt><dd className="text-right">{result.receipt.range} / {result.receipt.model}</dd>
								</dl>
							</details>
						</div>
					)}
				</div>
			</aside>
		</dialog>
	);
}
