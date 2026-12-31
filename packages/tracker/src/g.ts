import { analyticsPath, referrerHost } from '@grosslytics/shared/privacy';

const w = window as any;
const d = document;
const n = navigator;
const l = location;
const on = (t: any, e: string, f: any, o?: any) => t.addEventListener(e, f, o);

if (w.__gl !== 1 && !n.webdriver) {
	w.__gl = 1;

	const cs: any = d.currentScript;
	const H = w.HTMLScriptElement;
	const s = (cs && (!H || cs instanceof H) ? cs : d.querySelector?.('script[data-site-id]')) as HTMLScriptElement | null;
	const attr = (k: string) => s?.getAttribute('data-' + k);
	const sid = attr('site-id') || attr('domain');
	const api = attr('api') || (s?.src ? new URL(s.src).origin : '') + '/api/event';

	if (sid && /^(https:\/\/[^/\s]|\/(?!\/)|http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$))/i.test(api)) {
		const strip = (x: string) => x.trim().replace(/^www\./, '');
		const sub = (a: string, b: string) => a === b || a.endsWith('.' + b);
		const rawHost = referrerHost(l.origin);
		const host = strip(rawHost);
		const r = strip((attr('root') || '').toLowerCase());
		const siteRoot = r.includes('.') && sub(host, r) ? r : host;
		const xdom = attr('domains')?.toLowerCase().split(',');
		const same = (x: string) => {
			x = strip(x);
			return sub(x, siteRoot) || !!xdom?.some((y) => (y = strip(y)) && sub(x, y));
		};
		const h = history as any;
		const J = JSON.stringify;
		const PV = 'pageview';
		const id = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
		const ok = (v: any) => (typeof v === 'string' && /^[\w-]{8,64}$/.test(v) ? v : '');
		let wsFail = 0;
		const rd = (k: string, s?: boolean, v?: string) => {
			try {
				const t = s ? w.sessionStorage : w.localStorage;
				return v ? (t.setItem(k, v), v) : t.getItem(k) || '';
			} catch { wsFail = 1; return v || ''; }
		};
		// Same-tab fallback scoped to this site+root when Web Storage is blocked or cleared on navigation.
		let wn: any[] = [];
		let wnOk = !w.name;
		try {
			const p = w.name && JSON.parse(w.name);
			if (p?.[0] === '__gl') {
				wnOk = true;
				if (p[1] === sid && p[2] && same(p[2])) wn = p;
			}
		} catch {}

		let pth = l.pathname;
		const sp = new URLSearchParams(l.search);
		const q = (k: string) => sp.get(k) || void 0;
		const hv = ok(q('_glv'));
		const qs = (hv && sp.delete('_glv'), '' + sp);
		if (hv) h.replaceState?.(null, '', pth + (qs && '?' + qs) + (l.hash || ''));
		const V = 'gl_vid';
		const S = 'gl_ses';
		const refHost = referrerHost(d.referrer);
		const own = !!refHost && same(refHost);
		const curV = rd(V) || rd(V, true);
		const adopt = (own || !curV) && hv;
		const vid = rd(V, false, adopt || curV || ok(wn[3]) || id());
		const ses = rd(S, true, rd(S, true) || ok(wn[4]) || id());
		rd(V, true, vid);
		w.__glv = [vid, ses];
		let u = 'source,medium,campaign,content,term'.split(',').map((k) => q('utm_' + k));
		let cid = '';
		for (const [k, v] of sp) if (v && /^([gf]b?cl|ttcl|twcl|msclk|li_fat_|rdt_c)id$/.test(k)) cid += (cid ? '&' : '') + k + '=' + v;
		// A tagged link (?utm_source=, ?ref=, ?via=) names its source even when the referrer is stripped (email, ads, apps)
		const tag = u[0] || q('ref') || q('via');
		// The channel (search, social, AI, email…) is worked out on the server from the source and utm_medium
		const DIRECT = 'Direct (Typed/Bookmark)';
		let src = '';

		const m = /insta|fba|linked|byted|music|tele|twitt|x-cl/i.exec(n.userAgent);
		if (m) {
			const k = m[0].toLowerCase();
			src = (k[1] === 'e' ? 'telegram.org' : ({ i: 'instagram', f: 'facebook', l: 'linkedin', b: 'tiktok', m: 'tiktok' }[k[0]!] || 'x') + '.com') + ' (in-app)';
		} else if (tag) {
			src = tag.slice(0, 50);
		} else if (refHost) {
			src = strip(refHost);
		} else {
			src = pth !== '/' || qs ? 'Direct (Shared Link)' : DIRECT;
		}
		// Clicking between your own pages keeps the source and UTMs the visit arrived with, so your site never takes credit for itself
		const keep = (own || adopt) && !tag && !m;
		const fb = adopt ? '' : typeof wn[5] === 'string' ? wn[5] : DIRECT;
		try {
			const ss = w.sessionStorage;
			if (keep) {
				src = ss.gl_s ?? (adopt ? (ss.gl_s = '') : fb);
				if (!u[1] && !u[2] && ss.gl_u) u = JSON.parse(ss.gl_u).map((x: any) => x || void 0);
			} else {
				ss.gl_s = src;
				ss.gl_u = u.some((x) => x) ? J(u) : '';
			}
		} catch {
			if (keep) src = fb;
		}
		src = src.slice(0, 100);
		if (wnOk && wsFail) try { w.name = J(['__gl', sid, siteRoot, vid, ses, src]); } catch {}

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
			if (vis) ms += -last + (last = now());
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
				body: J({
					sid, vid, ses, t,
					n: (t !== 'goal' ? analyticsPath(nme) : nme).slice(0, 100),
					src,
					ref: refHost.slice(0, 100),
					sd, dur, us: u[0], um: u[1], uc: u[2], un: u[3], ut: u[4], cid: cid || void 0, meta,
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
			try {
				const u = new URL(a.href);
				const hostName = u.hostname;
				const p = u.protocol !== 'https:' ? 0 :
					/^(buy|checkout)\.stripe\.com$/.test(hostName) ? 'client_reference_id' :
					/^(buy\.)?polar\.sh$/.test(hostName) ? 'reference_id' :
					hostName === 'checkout.dodopayments.com' ? 'metadata_visitor_id' :
					sub(hostName, 'gumroad.com') ? 'visitor_id' :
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
				const g = ds.glGoal || ds.fastGoal || ds.goal || ds.umamiEvent || /plausible-event-name=(\S+)/.exec('' + el.className)?.[1]?.replace(/\+/g, ' ');
				if (g) send('goal', g);
			}
		}, { passive: 1 });

		// No name, or 'pageview', is a page view (umami.track() with no arguments)
		const fn: any = (ev?: string, m?: any) => !ev || ev === PV ? send(PV, pth) : send('goal', ev, 0, m && J(m));
		// Identity stitching moved to authenticated POST /api/payments/identify; keep no-op so existing callers don't throw.
		fn.identify = () => {};
		w.grosslytics = w.datafast = w.databull = w.plausible = w.grosslytics || fn;
		w.umami ||= { track: fn };

		send(PV, pth);
		on(w, 'pagehide', leave);

		// Single-page apps change the path without reloading: close the old page, count the new one
		const nav = () => {
			if (l.pathname !== pth) leave(), (pth = l.pathname), (ms = sent = left = sd = 0), (last = now()), send(PV, pth);
		};
		const push = h.pushState;
		h.pushState = (...a: any[]) => (push.apply(h, a), nav());
		on(w, 'popstate', nav);
	}
}
