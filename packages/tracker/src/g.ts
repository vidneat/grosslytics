import { analyticsPath, referrerHost } from '@grosslytics/shared/privacy';

const w = window as any;
const d = document;
const n = navigator;
const l = location;
const on = (t: any, e: string, f: any, o?: any) => t.addEventListener(e, f, o);

if (!w.__gl && !n.webdriver) {
	w.__gl = 1;

	const s = d.currentScript as HTMLScriptElement || d.querySelector('[data-site-id]');
	const attr = (k: string) => s?.getAttribute('data-' + k);
	const sid = attr('site-id') || attr('domain');

	if (sid) {
		const api = attr('api') || (s?.src ? new URL(s.src).origin : '') + '/api/event';
		const strip = (x: string) => x.replace(/^www\./, '');
		const sub = (a: string, b: string) => a === b || a.endsWith('.' + b);
		const rawHost = referrerHost(l.origin);
		const host = strip(rawHost);
		const r = strip((attr('root') || '').toLowerCase());
		const siteRoot = r && sub(host, r) ? r : host;
		const same = (x: string) => {
			x = strip(x);
			return sub(x, siteRoot) || sub(siteRoot, x);
		};
		const h = history as any;
		const id = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
		const get = (k: string, isSes?: boolean, set?: string) => {
			try {
				const st = isSes ? sessionStorage : localStorage;
				const v = set || st.getItem(k) || id();
				st.setItem(k, v);
				return v;
			} catch { return set || id(); }
		};

		let pth = l.pathname;
		const sp = new URLSearchParams(l.search);
		const q = (k: string) => sp.get(k) || void 0;
		const hv = q('_glv');
		const handoff = /^[\w-]{8,64}$/.test(hv || '');
		if (handoff) {
			sp.delete('_glv');
			h.replaceState?.(null, '', pth + ('' + sp ? '?' + sp : '') + (l.hash || ''));
		}
		const qs = '' + sp;
		const vid = get('gl_vid', false, handoff ? hv : '');
		const ses = get('gl_ses', true);
		const refHost = referrerHost(d.referrer);
		const own = !!refHost && (refHost === rawHost || same(refHost));
		let [us, um, uc] = ['source', 'medium', 'campaign'].map((k) => q('utm_' + k));
		// A tagged link (?utm_source=, ?ref=, ?via=) names its source even when the referrer is stripped (email, ads, apps)
		const tag = us || q('ref') || q('via');
		// The channel (search, social, email…) is worked out on the server from the source and utm_medium
		const DIRECT = 'Direct (Typed/Bookmark)';
		let src = '';

		const m = /insta|fba|linked|byted|music|tele|twitt|x-cl/i.exec(n.userAgent);
		if (m) {
			const k = m[0].toLowerCase();
			const map: Record<string, string> = { i: 'instagram', f: 'facebook', l: 'linkedin', b: 'tiktok', m: 'tiktok' };
			src = (k[1] === 'e' ? 'telegram.org' : (map[k[0]!] || 'x') + '.com') + ' (in-app)';
		} else if (tag) {
			src = tag.slice(0, 50);
		} else if (refHost) {
			const rh = strip(refHost);
			src = rh + (/chatgpt|perplexity|claude|gemini|copilot/i.test(rh) ? ' (AI)' : '');
		} else {
			src = pth !== '/' || qs ? 'Direct (Shared Link)' : DIRECT;
		}
		// Clicking between your own pages keeps the source and UTMs the visit arrived with, so your site never takes credit for itself
		try {
			const ss = sessionStorage;
			if ((own || handoff) && !tag && !m) {
				src = ss.gl_s ?? (handoff ? (ss.gl_s = '') : DIRECT);
				if (!um && !uc && ss.gl_u) [us, um, uc] = JSON.parse(ss.gl_u).map((x: any) => x || void 0);
			} else {
				ss.gl_s = src;
				ss.gl_u = us || um || uc ? JSON.stringify([us, um, uc]) : '';
			}
		} catch {}

		const now = () => performance.now();
		const isVis = () => d.visibilityState === 'visible';
		let ms = 0; // visible time on this page
		let sent = 0; // seconds already reported
		let left = 0;
		let last = now();
		let vis = isVis();
		let sd = 0;
		let lock = 0;

		const tick = () => {
			if (vis) {
				const cur = now();
				ms += cur - last;
				last = cur;
			}
		};

		on(d, 'visibilitychange', () => {
			tick();
			(vis = isVis()) ? (last = now()) : leave();
		});

		const root = d.documentElement;
		on(w, 'scroll', () => {
			if (!lock) {
				lock = 1;
				w.requestAnimationFrame(() => {
					const max = root.scrollHeight - root.clientHeight;
					if (max > 0) sd = Math.max(sd, Math.min(100, (root.scrollTop / max * 100) | 0));
					lock = 0;
				});
			}
		}, { passive: 1 });

		const send = (t: string, nme: string, dur = 0, meta?: string) =>
			// fetch, not sendBeacon: EasyPrivacy blocks every third-party beacon (`*$ping,third-party`); keepalive still delivers on page close
			fetch(api, {
				method: 'POST',
				body: JSON.stringify({
					sid, vid, ses, t,
					n: (t === 'goal' ? nme : analyticsPath(nme)).slice(0, 100),
					src,
					ref: refHost.slice(0, 100),
					sd, dur, us, um, uc, meta,
				}),
				keepalive: true, mode: 'no-cors', referrerPolicy: 'strict-origin',
			}).catch(() => {});

		// Hiding the tab and closing it both fire; each leave reports only the new reading time, and empty repeats are dropped
		const leave = () => {
			tick();
			const sec = (ms / 1000) | 0;
			if (sec > sent || !left) send('leave', pth, sec - sent), (sent = sec), (left = 1);
		};

		const decor = (a: HTMLAnchorElement) => {
			if (/^https:\/\//i.test(a.href)) try {
				const u = new URL(a.href);
				const hostName = u.hostname;
				const V = 'visitor_id';
				const p = /^(buy|checkout)\.stripe\.com$/.test(hostName) ? 'client_reference_id' :
					/^(buy\.)?polar\.sh$/.test(hostName) ? 'reference_id' :
					hostName === 'checkout.dodopayments.com' ? 'metadata_' + V :
					sub(hostName, 'gumroad.com') ? V :
					hostName !== rawHost && same(hostName) ? '_glv' : 0;
				if (p && !u.searchParams.has(p)) {
					u.searchParams.set(p, vid);
					a.href = u.href;
				}
			} catch {}
		};

		const scan = () => d.querySelectorAll('a[href]').forEach(decor as any);
		scan();

		if (w.MutationObserver) new MutationObserver(scan).observe(d.body || root, { childList: true, subtree: true });

		on(d, 'click', (e: any) => {
			// Goal attributes from Grosslytics, DataFast, Umami and Plausible (class="plausible-event-name=Signup") all work unchanged
			const el = e.target?.closest?.('[data-gl-goal],[data-fast-goal],[data-goal],[data-umami-event],[class*=plausible-event-name]');
			if (el) {
				const ds = el.dataset;
				const g = ds.glGoal || ds.fastGoal || ds.goal || ds.umamiEvent || /plausible-event-name=(\S+)/.exec(typeof el.className === 'string' ? el.className : '')?.[1]?.replace(/\+/g, ' ');
				if (g) send('goal', g);
			}
		}, { passive: 1 });

		// No name, or 'pageview', is a page view (umami.track() with no arguments)
		const fn = (ev?: string, m?: any) => !ev || ev === 'pageview' ? send('pageview', pth) : send('goal', ev, 0, m && JSON.stringify(m));
		w.grosslytics = w.datafast = w.databull = w.plausible = w.grosslytics || fn;
		w.umami = w.umami || { track: fn };

		send('pageview', pth);
		on(w, 'pagehide', leave);

		// Single-page apps change the path without reloading: close the old page, count the new one
		const nav = () => {
			if (l.pathname !== pth) leave(), (pth = l.pathname), (ms = sent = left = sd = 0), (last = now()), send('pageview', pth);
		};
		const push = h.pushState;
		h.pushState = function (this: any) {
			push.apply(this, arguments);
			nav();
		};
		on(w, 'popstate', nav);
	}
}
