import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, ExternalLink, Link2, Moon, Sparkles, Sun, X } from 'lucide-react';
import type { DashboardData, DashCustomRange, DashMode, DashModel, DashRange } from '@grosslytics/shared/dashboard';
import { copyText } from '../../lib/clipboard';
import {
	buildShareUrl,
	describeChannel,
	pickDefaultSpotlight,
	summarizeAiSearch,
} from './attribution-story';
import {
	buildShareCardModel,
	cardDimensions,
	renderShareCardCanvas,
	type ShareCardFormat,
	type ShareCardPreset,
	type ShareCardTheme,
} from './share-card-render';
import { apiFetch, rangeQuery, type Connection } from './api';
import { buildDemo } from './demo';

export interface ShareStudioRequest {
	preset: ShareCardPreset;
	sourceKey?: string;
}

export function ShareCardStudio(props: {
	open: boolean;
	initial?: ShareStudioRequest | null;
	onClose: () => void;
	domain: string;
	sourceMode: 'demo' | 'api';
	isPublicPage?: boolean;
	conn?: Connection;
	data: DashboardData;
	range: DashRange;
	custom?: DashCustomRange;
	model: DashModel;
	mode: DashMode;
}) {
	const { open, onClose, data, domain, sourceMode, conn, range, custom, model, mode } = props;
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const closeBtnRef = useRef<HTMLButtonElement>(null);

	const aiAvailable = useMemo(() => !!summarizeAiSearch(data), [data]);
	const rankedSources = useMemo(
		() => [...data.sources].filter((s) => s.revenue > 0).sort((a, b) => b.revenue - a.revenue),
		[data.sources],
	);
	const defaultChannel = useMemo(() => pickDefaultSpotlight(data)?.key ?? rankedSources[0]?.key ?? '', [data, rankedSources]);

	const [preset, setPreset] = useState<ShareCardPreset>('channel');
	const [sourceKey, setSourceKey] = useState<string>(defaultChannel);
	const [theme, setTheme] = useState<ShareCardTheme>(() =>
		typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
	);
	const [format, setFormat] = useState<ShareCardFormat>('wide');
	const [showVisitors, setShowVisitors] = useState(true);
	const [status, setStatus] = useState<'' | 'copied-img' | 'copied-link' | 'downloaded' | 'err'>('');
	const [channelSeries, setChannelSeries] = useState<Record<string, DashboardData>>({});
	const [loadingSeries, setLoadingSeries] = useState(false);

	// Sync initial preset/source whenever the studio opens
	useEffect(() => {
		if (!open) return;
		const req = props.initial;
		setPreset(req?.preset ?? (defaultChannel ? 'channel' : 'overview'));
		setSourceKey(req?.sourceKey || defaultChannel);
		setStatus('');
		if (typeof document !== 'undefined') {
			setTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
		}
	}, [open, props.initial, defaultChannel]);

	// Keyboard Escape & focus restoration
	useEffect(() => {
		if (!open) return;
		const prev = document.activeElement as HTMLElement | null;
		closeBtnRef.current?.focus();
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', onKey);
		return () => {
			window.removeEventListener('keydown', onKey);
			prev?.focus();
		};
	}, [open, onClose]);

	// Fetch exact per-channel daily series when previewing a specific source card
	const seriesCacheKey = `${sourceMode}:${domain}:${range}:${custom?.from ?? ''}:${custom?.to ?? ''}:${model}:${mode}:${sourceKey}`;
	useEffect(() => {
		if (!open || preset !== 'channel' || !sourceKey) return;
		if (channelSeries[seriesCacheKey]) return;

		if (sourceMode === 'demo') {
			const demoSlice = buildDemo(range, model, mode, [{ dim: 'source', value: sourceKey }], custom);
			setChannelSeries((prev) => ({ ...prev, [seriesCacheKey]: demoSlice }));
			return;
		}

		if (!conn) return;
		const ctl = new AbortController();
		setLoadingSeries(true);
		const p = rangeQuery(range, custom);
		p.set('model', model);
		p.set('mode', mode);
		p.set('source', sourceKey);
		p.set('siteId', conn.siteId);
		const req = apiFetch<DashboardData>(conn, `/api/stats/dashboard?${p}`, { signal: ctl.signal });

		req.then(
			(slice) => {
				if (!ctl.signal.aborted) {
					setChannelSeries((prev) => ({ ...prev, [seriesCacheKey]: slice }));
					setLoadingSeries(false);
				}
			},
			() => {
				if (!ctl.signal.aborted) setLoadingSeries(false);
			},
		);
		return () => {
			ctl.abort();
			setLoadingSeries(false);
		};
	}, [open, preset, sourceKey, seriesCacheKey, sourceMode, conn, domain, range, custom, model, mode, channelSeries]);

	const cardModel = useMemo(
		() =>
			buildShareCardModel(
				data,
				{
					domain,
					isSample: sourceMode === 'demo',
					isPublicPage: props.isPublicPage,
					preset,
					theme,
					format,
					range,
					custom,
					model,
					mode,
					sourceKey,
					showVisitors,
				},
				channelSeries[seriesCacheKey],
			),
		[data, domain, sourceMode, props.isPublicPage, preset, theme, format, range, custom, model, mode, sourceKey, showVisitors, channelSeries, seriesCacheKey],
	);

	// Render Retina canvas preview once fonts are ready
	useEffect(() => {
		if (!open) return;
		let alive = true;
		const draw = () => {
			if (!alive || !canvasRef.current) return;
			renderShareCardCanvas(canvasRef.current, cardModel, theme, format);
		};
		draw();
		if (typeof document !== 'undefined' && 'fonts' in document) {
			document.fonts.ready.then(draw, () => {});
		}
		return () => {
			alive = false;
		};
	}, [open, cardModel, theme, format]);

	const flashStatus = useCallback((next: typeof status) => {
		setStatus(next);
		setTimeout(() => setStatus((cur) => (cur === next ? '' : cur)), 2200);
	}, []);

	const exportBlob = useCallback(async (): Promise<Blob | null> => {
		const canvas = canvasRef.current;
		if (!canvas) return null;
		renderShareCardCanvas(canvas, cardModel, theme, format);
		return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
	}, [cardModel, theme, format]);

	const handleDownload = async () => {
		const blob = await exportBlob();
		if (!blob) return flashStatus('err');
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = cardModel.filename;
		a.click();
		URL.revokeObjectURL(url);
		flashStatus('downloaded');
	};

	const handleCopyPng = async () => {
		try {
			const blob = await exportBlob();
			if (!blob || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
				await handleDownload();
				return;
			}
			await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
			flashStatus('copied-img');
		} catch {
			await handleDownload();
		}
	};

	const shareUrl = useMemo(() => {
		const origin = typeof location !== 'undefined' ? location.origin : 'https://grosslytics.com';
		if (sourceMode !== 'demo') return `${origin}/share/${encodeURIComponent(domain)}`;
		return buildShareUrl({
			origin,
			domain: 'demo',
			range,
			custom,
			model,
			mode,
			source: preset === 'channel' ? sourceKey : undefined,
		});
	}, [sourceMode, domain, range, custom, model, mode, preset, sourceKey]);

	const handleCopyLink = async () => {
		if (await copyText(shareUrl)) flashStatus('copied-link');
	};

	const includeShareUrl = Boolean(props.isPublicPage || sourceMode === 'demo');
	const xIntentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(cardModel.tweetText)}${includeShareUrl ? `&url=${encodeURIComponent(shareUrl)}` : ''}`;

	if (!open) return null;
	const dims = cardDimensions(format);

	const presets: Array<{ id: ShareCardPreset; label: string; disabled?: boolean }> = [
		{ id: 'channel', label: 'Channel story', disabled: rankedSources.length === 0 },
		{ id: 'ai', label: 'AI search', disabled: !aiAvailable },
		{ id: 'channels', label: 'Top channels', disabled: rankedSources.length === 0 },
		{ id: 'overview', label: 'Full ledger' },
	];

	return (
		<div className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-6" role="dialog" aria-modal="true" aria-labelledby="share-studio-title">
			<button
				type="button"
				className="absolute inset-0 cursor-default bg-[oklch(12%_0.01_65/0.55)] backdrop-blur-[2px]"
				onClick={onClose}
				aria-label="Close share card studio"
				tabIndex={-1}
			/>

			<div className="relative flex max-h-[92vh] w-full max-w-[1040px] flex-col overflow-hidden rounded-[16px] border border-line-strong bg-canvas shadow-[0_24px_80px_-20px_rgb(0_0_0/0.35)]">
				<header className="flex items-center justify-between gap-4 border-b border-line bg-card px-5 py-3.5">
					<div className="flex items-center gap-2.5">
						<span className="flex h-7 w-7 items-center justify-center rounded-[8px] bg-accent-soft text-accent" aria-hidden="true">
							<Sparkles size={15} />
						</span>
						<div>
							<h2 id="share-studio-title" className="font-editorial text-[20px] font-semibold leading-tight text-ink">
								Share attribution card
							</h2>
							<p className="font-mono text-[11px] text-ink-3">2× Retina PNG · Ready for X &amp; LinkedIn</p>
						</div>
					</div>
					<button
						ref={closeBtnRef}
						type="button"
						onClick={onClose}
						className="rounded-lg p-2 text-ink-2 transition-colors hover:bg-band hover:text-ink"
						aria-label="Close"
					>
						<X size={18} />
					</button>
				</header>

				<div className="grid flex-1 gap-0 overflow-y-auto lg:grid-cols-[1fr_290px]">
					{/* Left: Live Retina Canvas Preview */}
					<div className="flex flex-col items-center justify-center bg-band/70 p-5 sm:p-7">
						<div className="relative w-full max-w-[680px]">
							<canvas
								ref={canvasRef}
								style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
								className="block w-full rounded-[12px] shadow-[0_14px_40px_-14px_rgb(0_0_0/0.25)] ring-1 ring-line-strong"
								aria-label={cardModel.plainHeadline}
							/>
							{loadingSeries && (
								<span className="absolute top-3 right-3 rounded-full bg-card/95 px-2.5 py-1 font-mono text-[10.5px] text-ink-2 ring-1 ring-line">
									Loading channel series…
								</span>
							)}
						</div>

						{/* Primary Export Action Bar */}
						<div className="mt-5 flex w-full max-w-[680px] flex-wrap items-center justify-between gap-3">
							<div className="flex flex-wrap items-center gap-2">
								<button type="button" onClick={handleCopyPng} className="btn btn-primary !rounded-[10px] !px-4 !py-2">
									{status === 'copied-img' ? <Check size={15} /> : <Copy size={15} />}
									{status === 'copied-img' ? 'Copied PNG' : 'Copy image'}
								</button>
								<button type="button" onClick={handleDownload} className="btn-ledger inline-flex items-center gap-1.5">
									{status === 'downloaded' ? <Check size={14} className="text-accent" /> : <Download size={14} />}
									{status === 'downloaded' ? 'Saved PNG' : 'Download PNG'}
								</button>
								{(props.isPublicPage || sourceMode === 'demo') && (
									<button type="button" onClick={handleCopyLink} className="btn-ledger inline-flex items-center gap-1.5">
										{status === 'copied-link' ? <Check size={14} className="text-accent" /> : <Link2 size={14} />}
										{status === 'copied-link' ? 'Link copied' : 'Copy link'}
									</button>
								)}
							</div>
							<a
								href={xIntentUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex items-center gap-1.5 font-mono text-[12px] font-medium text-ink-2 transition-colors hover:text-accent"
							>
								Post on X
								<ExternalLink size={13} aria-hidden="true" />
							</a>
						</div>
					</div>

					{/* Right: Crisp Editorial Card Controls */}
					<aside className="space-y-5 border-t border-line bg-card p-5 lg:border-t-0 lg:border-l">
						<div>
							<p className="eyebrow mb-2">Card story</p>
							<div className="grid grid-cols-2 gap-1.5">
								{presets.map((item) => (
									<button
										key={item.id}
										type="button"
										disabled={item.disabled}
										aria-pressed={preset === item.id}
										onClick={() => setPreset(item.id)}
										className={`rounded-[8px] border px-3 py-2 text-left text-[12.5px] font-medium transition-colors disabled:opacity-40 ${
											preset === item.id
												? 'border-accent bg-accent-soft text-accent'
												: 'border-line bg-canvas text-ink-2 hover:bg-band hover:text-ink'
										}`}
									>
										{item.label}
									</button>
								))}
							</div>
						</div>

						{preset === 'channel' && rankedSources.length > 0 && (
							<div>
								<label htmlFor="share-card-channel" className="eyebrow mb-2 block">
									Spotlight channel
								</label>
								<select
									id="share-card-channel"
									value={sourceKey}
									onChange={(e) => setSourceKey(e.target.value)}
									className="w-full rounded-[8px] border border-line-strong bg-canvas px-3 py-2 text-[13px] font-medium text-ink outline-none focus:border-accent"
								>
									{rankedSources.slice(0, 15).map((s) => {
										const ch = describeChannel(s.key, s.cat);
										return (
											<option key={s.key} value={s.key}>
												{ch.name} {ch.isAi ? '(AI)' : ''} — {s.key}
											</option>
										);
									})}
								</select>
								<div className="mt-2 flex flex-wrap gap-1.5">
									{rankedSources.slice(0, 4).map((s) => {
										const ch = describeChannel(s.key, s.cat);
										const active = sourceKey === s.key;
										return (
											<button
												key={s.key}
												type="button"
												onClick={() => setSourceKey(s.key)}
												className={`rounded-full px-2.5 py-1 font-mono text-[11px] transition-colors ${
													active ? 'bg-accent text-on-accent' : 'bg-band text-ink-2 hover:text-ink'
												}`}
											>
												{ch.name}
											</button>
										);
									})}
								</div>
							</div>
						)}

						<div>
							<p className="eyebrow mb-2">Ledger theme</p>
							<div className="grid grid-cols-2 gap-1.5">
								<button
									type="button"
									aria-pressed={theme === 'light'}
									onClick={() => setTheme('light')}
									className={`inline-flex items-center justify-center gap-1.5 rounded-[8px] border px-3 py-2 text-[12.5px] font-medium transition-colors ${
										theme === 'light' ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-canvas text-ink-2 hover:bg-band'
									}`}
								>
									<Sun size={14} aria-hidden="true" />
									Warm paper
								</button>
								<button
									type="button"
									aria-pressed={theme === 'dark'}
									onClick={() => setTheme('dark')}
									className={`inline-flex items-center justify-center gap-1.5 rounded-[8px] border px-3 py-2 text-[12.5px] font-medium transition-colors ${
										theme === 'dark' ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-canvas text-ink-2 hover:bg-band'
									}`}
								>
									<Moon size={14} aria-hidden="true" />
									Deep ink
								</button>
							</div>
						</div>

						<div>
							<p className="eyebrow mb-2">Aspect ratio</p>
							<div className="grid grid-cols-2 gap-1.5">
								<button
									type="button"
									aria-pressed={format === 'wide'}
									onClick={() => setFormat('wide')}
									className={`rounded-[8px] border px-3 py-2 text-[12.5px] font-medium transition-colors ${
										format === 'wide' ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-canvas text-ink-2 hover:bg-band'
									}`}
								>
									16:9 · X / LinkedIn
								</button>
								<button
									type="button"
									aria-pressed={format === 'feed'}
									onClick={() => setFormat('feed')}
									className={`rounded-[8px] border px-3 py-2 text-[12.5px] font-medium transition-colors ${
										format === 'feed' ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-canvas text-ink-2 hover:bg-band'
									}`}
								>
									4:3 · Compact
								</button>
							</div>
						</div>

						<div className="border-t border-line pt-4">
							<label className="flex cursor-pointer items-center justify-between gap-3 text-[13px] text-ink-2">
								<span>Show visitor counts</span>
								<input
									type="checkbox"
									className="accent-[var(--accent)]"
									checked={showVisitors}
									onChange={(e) => setShowVisitors(e.target.checked)}
								/>
							</label>
							<p className="mt-2 font-mono text-[11px] leading-relaxed text-ink-3">
								Customer emails and individual sales are never included in share cards.
							</p>
						</div>
					</aside>
				</div>
			</div>
		</div>
	);
}
