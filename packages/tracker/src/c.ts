import { analyticsPath } from '@grosslytics/shared/privacy';

// Opt-in click map for pricing and checkout pages. Add it after g.js on the pages you want mapped:
// <script defer src="https://YOUR-HOST/c.js" data-site-id="gl_…"></script>
// Records what was clicked (a label, never typed text), clicks on things that do nothing ("dead"), and 3 fast clicks ("rage").
const w = window as any;
const d = document;
const cs = d.currentScript;
const s = cs && (typeof HTMLScriptElement < 'u' ? cs instanceof HTMLScriptElement : (cs as Element).tagName === 'SCRIPT' || !(cs as Element).tagName)
	? (cs as HTMLScriptElement)
	: null;
const sid = s?.getAttribute('data-site-id');
const safeApi = (raw: string) => {
	if (!raw) return '';
	if (raw[0] === '/' && raw[1] !== '/') return raw;
	try {
		const u = new URL(raw);
		return u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) ? u.href : '';
	} catch { return ''; }
};
const api = sid ? safeApi(s!.getAttribute('data-api') || (s!.src ? new URL(s!.src).origin : '') + '/api/event') : '';

if (sid && api && typeof w.__glc !== 'number' && !navigator.webdriver) {
	w.__glc = 1;
	const get = (st: () => Storage, k: string) => {
		try {
			return st().getItem(k);
		} catch {
			return null;
		}
	};
	let last: Element | null = null;
	let n = 0;
	let t = 0;

	d.addEventListener('click', (e) => {
		const el = e.target as Element;
		const mem = w.__glv;
		const vid = mem?.[0] || get(() => localStorage, 'gl_vid') || get(() => sessionStorage, 'gl_vid');
		if (!el?.closest || !vid) return; // g.js not loaded: nothing to attach clicks to
		if (d.designMode === 'on' || e.composedPath().some((node) => node instanceof Element && node.matches('[contenteditable], [data-gl-private]'))) return;
		const hit = el.closest('a,button,input,select,textarea,label,summary,[role=button],[onclick],[data-gl-goal],[tabindex]');
		const tgt = hit || el;
		const now = Date.now();
		n = tgt === last && now - t < 700 ? n + 1 : 1;
		last = tgt;
		t = now;
		if (n !== 1 && n !== 3) return; // the first click, and once more when it turns into a rage click
		const field = /^(INPUT|TEXTAREA|SELECT)$/.test(tgt.tagName);
		const a = (k: string) => tgt.getAttribute(k);
		const label = (a('aria-label') || a('data-gl-goal') || (field ? a('name') || a('placeholder') || a('type') : '') || tgt.id)
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 60) || tgt.tagName.toLowerCase();
		const meta = JSON.stringify({ el: label, dead: hit || getComputedStyle(el).cursor === 'pointer' ? 0 : 1, rage: n === 3 ? 1 : 0 });
		fetch(api, {
			method: 'POST',
			keepalive: true,
			mode: 'no-cors',
			referrerPolicy: 'strict-origin',
			// Empty src lets the server inherit the visitor's real source/category without overwriting last-touch attribution.
			body: JSON.stringify({ sid, vid, ses: mem?.[1] || get(() => sessionStorage, 'gl_ses') || vid, t: 'click', n: analyticsPath(location.pathname), src: '', ref: '', sd: 0, dur: 0, meta }),
		}).catch(() => {});
	}, { capture: true, passive: true });
}

export {};
