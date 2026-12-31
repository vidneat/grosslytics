import pc from 'picocolors';
import { stripTerminalControl } from './analytics.js';
import { secureOrigin } from './install.js';

export interface DoctorCheck {
	id: string;
	status: 'pass' | 'warn' | 'fail';
	title: string;
	detail: string;
	fix?: string;
}

export interface DoctorReport {
	ok: boolean;
	domain: string;
	siteId?: string;
	checks: DoctorCheck[];
}

function normalizeDomain(input: string): string {
	return input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

function rootDomain(host: string): string {
	const parts = host.replace(/^www\./, '').split('.');
	return parts.length >= 2 ? parts.slice(-2).join('.') : host;
}

/** Runs a 6-point diagnostic verifying tracker tag, first-party routing, CORS, webhooks, and footer credit. */
export async function runDoctor(
	opts: { domain: string; api?: string; token?: string; siteId?: string },
	fetchImpl: typeof fetch = fetch,
): Promise<DoctorReport> {
	const domain = normalizeDomain(opts.domain);
	const checks: DoctorCheck[] = [];
	const origin = `https://${domain}`;
	let html = '';
	let scriptSrc = '';
	let dataApi = '';
	let detectedSiteId = opts.siteId;

	// 1. Fetch homepage HTML and inspect tracker snippet
	try {
		const res = await fetchImpl(`${origin}/`, { redirect: 'follow', signal: AbortSignal.timeout(10_000) });
		if (!res.ok) {
			checks.push({ id: 'site_html', status: 'fail', title: 'Site homepage reachable', detail: `GET ${origin}/ returned HTTP ${res.status}`, fix: `Ensure ${origin}/ serves HTTP 200 publicly.` });
		} else {
			html = await res.text();
			const scriptMatch = html.match(/<script\b[^>]*data-site-id=["']([^"']+)["'][^>]*>/i)
				?? html.match(/<script\b[^>]*src=["']([^"']*\/g\.js(?:\?[^"']*)?)["'][^>]*>/i);
			if (!scriptMatch) {
				checks.push({
					id: 'tracker_tag',
					status: 'fail',
					title: 'Grosslytics tracker snippet installed',
					detail: `No <script ... data-site-id="…"> tag found in ${origin}/ HTML.`,
					fix: 'Paste the Grosslytics <script defer src="…/g.js" data-site-id="…"></script> snippet into <head>.',
				});
			} else {
				const tag = scriptMatch[0];
				detectedSiteId = tag.match(/data-site-id=["']([^"']+)["']/i)?.[1] ?? detectedSiteId;
				scriptSrc = tag.match(/src=["']([^"']+)["']/i)?.[1] ?? '';
				dataApi = tag.match(/data-api=["']([^"']+)["']/i)?.[1] ?? '';
				if (scriptSrc && !/^https?:\/\//i.test(scriptSrc)) scriptSrc = new URL(scriptSrc, origin).href;
				if (dataApi && !/^https?:\/\//i.test(dataApi)) dataApi = new URL(dataApi, origin).href;
				checks.push({
					id: 'tracker_tag',
					status: 'pass',
					title: 'Grosslytics tracker snippet installed',
					detail: `Found siteId=${detectedSiteId || '(missing)'}${scriptSrc ? ` src=${scriptSrc}` : ''}`,
				});
			}
		}
	} catch (err) {
		checks.push({ id: 'site_html', status: 'fail', title: 'Site homepage reachable', detail: `Could not fetch ${origin}/: ${(err as Error).message}` });
	}

	// 2. Verify g.js reachability and bundle size
	const resolvedScript = scriptSrc || (opts.api ? `${opts.api.replace(/\/$/, '')}/g.js` : '');
	if (resolvedScript) {
		try {
			const res = await fetchImpl(resolvedScript, { redirect: 'follow', signal: AbortSignal.timeout(8_000) });
			const body = await res.text();
			if (!res.ok || body.length < 200) {
				checks.push({ id: 'tracker_script', status: 'fail', title: 'Tracker script reachable', detail: `${resolvedScript} returned HTTP ${res.status} (${body.length} bytes)` });
			} else {
				checks.push({ id: 'tracker_script', status: 'pass', title: 'Tracker script reachable', detail: `HTTP ${res.status}, ${(body.length / 1024).toFixed(2)} KB raw` });
			}
		} catch (err) {
			checks.push({ id: 'tracker_script', status: 'fail', title: 'Tracker script reachable', detail: `Could not load ${resolvedScript}: ${(err as Error).message}` });
		}
	}

	// 3. First-party ad-blocker resilience check
	const eventUrl = dataApi || (resolvedScript ? `${new URL(resolvedScript).origin}/api/event` : opts.api ? `${opts.api.replace(/\/$/, '')}/api/event` : '');
	if (eventUrl) {
		const apiHost = new URL(eventUrl).hostname;
		const sameRoot = rootDomain(apiHost) === rootDomain(domain);
		checks.push(
			sameRoot
				? { id: 'first_party', status: 'pass', title: 'First-party collection domain', detail: `${apiHost} shares root domain with ${domain} (ad-blocker resilient).` }
				: {
					id: 'first_party',
					status: 'warn',
					title: 'First-party collection domain',
					detail: `${apiHost} is third-party relative to ${domain}.`,
					fix: `Serve Grosslytics on analytics.${rootDomain(domain)} to bypass strict third-party ad blockers.`,
				},
		);

		// 4. Collector CORS preflight
		try {
			const res = await fetchImpl(eventUrl, {
				method: 'OPTIONS',
				headers: { origin, 'access-control-request-method': 'POST' },
				signal: AbortSignal.timeout(8_000),
			});
			const acao = res.headers.get('access-control-allow-origin');
			await res.body?.cancel();
			if ((res.status === 204 || res.status === 200) && acao) {
				checks.push({ id: 'cors', status: 'pass', title: 'Collector CORS preflight', detail: `OPTIONS ${eventUrl} -> HTTP ${res.status} (ACAO: ${acao})` });
			} else {
				checks.push({ id: 'cors', status: 'fail', title: 'Collector CORS preflight', detail: `OPTIONS ${eventUrl} -> HTTP ${res.status} (missing CORS header)` });
			}
		} catch (err) {
			checks.push({ id: 'cors', status: 'fail', title: 'Collector CORS preflight', detail: `OPTIONS ${eventUrl} failed: ${(err as Error).message}` });
		}
	}

	// 5. Authenticated API & payment webhook status (only against an explicitly configured HTTPS origin)
	if (opts.token && detectedSiteId) {
		if (!opts.api) {
			checks.push({
				id: 'api_auth',
				status: 'warn',
				title: 'Authenticated API check skipped',
				detail: 'Credentials are never sent to origins discovered in webpage HTML.',
				fix: 'Pass --api https://your-analytics-host or run `grosslytics login` to check webhooks and API auth.',
			});
		} else {
			let apiOrigin = '';
			try {
				apiOrigin = secureOrigin(opts.api, true);
			} catch (err) {
				checks.push({ id: 'api_auth', status: 'fail', title: 'API origin uses HTTPS', detail: (err as Error).message });
			}
			if (apiOrigin) {
				try {
					const res = await fetchImpl(`${apiOrigin}/api/stats/sites`, {
						redirect: 'error',
						headers: { authorization: `Bearer ${opts.token}` },
						signal: AbortSignal.timeout(8_000),
					});
					if (res.ok) {
						const { sites } = (await res.json()) as { sites: Array<{ id: string; payments?: string[]; locked?: boolean }> };
						const site = sites.find((s) => s.id === detectedSiteId);
						if (!site) {
							checks.push({ id: 'api_site', status: 'warn', title: 'Site registered in API', detail: `Site ${detectedSiteId} was not returned by /api/stats/sites.` });
						} else {
							const gateways = site.payments ?? [];
							checks.push(
								gateways.length > 0
									? { id: 'webhooks', status: 'pass', title: 'Payment webhooks configured', detail: `Connected: ${gateways.join(', ')}` }
									: { id: 'webhooks', status: 'warn', title: 'Payment webhooks configured', detail: 'No payment provider webhook secrets configured yet.', fix: 'Open /app -> Settings -> Payments or use POST /api/payments.' },
							);
							if (site.locked) {
								const hasFooter = /href=["']https:\/\/grosslytics\.com\/?["']/i.test(html);
								checks.push(
									hasFooter
										? { id: 'footer', status: 'warn', title: 'Free self-host footer verification', detail: 'Footer link found in HTML; click Verify in /app to unlock.' }
										: { id: 'footer', status: 'fail', title: 'Free self-host footer verification', detail: 'Site dashboard is locked awaiting footer link.', fix: 'Add <a href="https://grosslytics.com" rel="sponsored">Powered by Grosslytics</a> to your footer.' },
								);
							}
						}
					} else if (res.status === 403) {
						// Per-site read-only gl_pat_ cannot read /sites; verify via /dashboard instead
						const dRes = await fetchImpl(`${apiOrigin}/api/stats/dashboard?siteId=${encodeURIComponent(detectedSiteId)}&range=24h`, {
							redirect: 'error',
							headers: { authorization: `Bearer ${opts.token}` },
							signal: AbortSignal.timeout(8_000),
						});
						await dRes.body?.cancel();
						checks.push(
							dRes.ok
								? { id: 'api_auth', status: 'pass', title: 'API token verified', detail: `Read access confirmed for ${detectedSiteId}.` }
								: { id: 'api_auth', status: 'fail', title: 'API token verified', detail: `Dashboard check returned HTTP ${dRes.status}.` },
						);
					}
				} catch (err) {
					checks.push({ id: 'api_auth', status: 'warn', title: 'API health check', detail: `Could not verify API: ${(err as Error).message}` });
				}
			}
		}
	}

	const ok = checks.length > 0 && checks.every((c) => c.status !== 'fail');
	return { ok, domain, siteId: detectedSiteId, checks };
}

export function formatDoctorReport(report: DoctorReport): string {
	const icon = (s: DoctorCheck['status']) => (s === 'pass' ? pc.green('✓') : s === 'warn' ? pc.yellow('!') : pc.red('✗'));
	const lines: string[] = [pc.bold(`Grosslytics Doctor · ${stripTerminalControl(report.domain)}`), ''];
	for (const c of report.checks) {
		lines.push(`  ${icon(c.status)} ${pc.bold(stripTerminalControl(c.title))}`);
		lines.push(`    ${pc.dim(stripTerminalControl(c.detail))}`);
		if (c.fix) lines.push(`    ${pc.cyan(`Fix: ${stripTerminalControl(c.fix)}`)}`);
	}
	lines.push('');
	lines.push(report.ok ? pc.green('All critical checks passed.') : pc.red('One or more critical checks failed.'));
	return lines.join('\n');
}
