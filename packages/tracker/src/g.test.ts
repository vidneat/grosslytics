import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

/** Runs the built g.js against a minimal fake browser and records every beacon it sends. */
function load(search = '', referrer = '', anchors: Array<{ href: string }> = [], opts: { origin?: string; root?: string; domains?: string } = {}) {
	const sent: any[] = [];
	const replaced: string[] = [];
	const handlers: Record<string, () => void> = {};
	let clock = 0;
	const store = () => {
		const m = new Map<string, string>();
		return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
	};
	const attrs: Record<string, string> = {
		'data-site-id': 's1',
		'data-api': 'https://a/api/event',
		...(opts.root ? { 'data-root': opts.root } : {}),
		...(opts.domains ? { 'data-domains': opts.domains } : {}),
	};
	const doc: any = {
		currentScript: { getAttribute: (k: string) => attrs[k] ?? null },
		referrer,
		visibilityState: 'visible',
		addEventListener: (e: string, f: () => void) => (handlers[e] = f),
		querySelectorAll: () => anchors,
		documentElement: {},
	};
	const g: any = {
		document: doc,
		navigator: { userAgent: 'Mozilla/5.0' },
		fetch: (_: string, o: { body: string }) => (sent.push(JSON.parse(o.body)), Promise.resolve()),
		location: { pathname: '/pricing', search, origin: opts.origin ?? 'https://acme.io', hash: '' },
		localStorage: store(),
		sessionStorage: store(),
		performance: { now: () => clock },
		URL,
		URLSearchParams,
		crypto,
		history: {
			pushState(_s: unknown, _t: string, url: string) { g.location.pathname = url; },
			replaceState(_s: unknown, _t: string, url: string) { replaced.push(url); },
		},
		addEventListener: (e: string, f: () => void) => (handlers[e] = f),
	};
	g.window = g;
	new Function(...Object.keys(g), readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'))(...Object.values(g));
	return {
		sent,
		replaced,
		g,
		click: (el: any) => handlers.click!({ target: { closest: () => ({ dataset: {}, className: '', ...el }) } } as any),
		wait: (sec: number) => (clock += sec * 1000),
		hide: () => ((doc.visibilityState = 'hidden'), handlers.visibilitychange!()),
		show: () => ((doc.visibilityState = 'visible'), handlers.visibilitychange!()),
		close: () => handlers.pagehide!(),
		back: (path: string) => ((g.location.pathname = path), handlers.popstate!()),
	};
}

const leaves = (sent: any[]) => sent.filter((b) => b.t === 'leave').map((b) => b.dur);

test('hide then close reports the read time once', () => {
	const p = load();
	p.wait(42.6);
	p.hide();
	p.close();
	expect(leaves(p.sent)).toEqual([42]);
});

test('coming back to the tab reports only the new reading time', () => {
	const p = load();
	p.wait(30.5);
	p.hide();
	p.wait(600); // hidden time never counts
	p.show();
	p.wait(20.7);
	p.close();
	expect(leaves(p.sent)).toEqual([30, 21]); // 51.2s in total, fractions carried over
});

test('a sub-second bounce still sends one leave', () => {
	const p = load();
	p.hide();
	p.close();
	expect(leaves(p.sent)).toEqual([0]);
});

test('tagged links name the source; own-site referrers keep the visit source', () => {
	expect(load('?utm_source=newsletter&utm_medium=email').sent[0]).toMatchObject({ src: 'newsletter', um: 'email' });
	expect(load('', 'https://news.ycombinator.com/item').sent[0]).toMatchObject({ src: 'news.ycombinator.com' });
	expect(load('', 'https://chatgpt.com/').sent[0]).toMatchObject({ src: 'chatgpt.com' });
	expect(load('', 'https://acme.io/blog').sent[0]).toMatchObject({ src: 'Direct (Typed/Bookmark)' });
});

test('captures utm_content, utm_term, ad click IDs, cross-domain links, and identify()', () => {
	const links = [{ href: 'https://app.otherbrand.io/signup' }, { href: 'https://untrusted.com/x' }];
	const p = load('?utm_source=google&utm_medium=cpc&utm_campaign=q4&utm_content=hero_a&utm_term=saas+analytics&gclid=G123&fbclid=F456&ignored=1', '', links, { domains: 'otherbrand.io' });
	expect(p.sent[0]).toMatchObject({ us: 'google', um: 'cpc', uc: 'q4', un: 'hero_a', ut: 'saas analytics', cid: 'gclid=G123&fbclid=F456' });
	const vid = p.sent[0].vid;
	expect(new URL(links[0]!.href).searchParams.get('_glv')).toBe(vid);
	expect(new URL(links[1]!.href).search).toBe('');
	p.g.grosslytics.identify('founder@acme.io');
	expect(p.sent.some((b) => b.t === 'identify')).toBe(false);
});

test('single-page apps: each path change closes the old page and counts the new one', () => {
	const p = load();
	p.wait(12.4);
	p.g.history.pushState({}, '', '/checkout');
	p.wait(3);
	p.g.history.pushState({}, '', '/checkout'); // same path again: nothing new
	p.back('/pricing');
	expect(p.sent.map((b) => [b.t, b.n, b.dur])).toEqual([
		['pageview', '/pricing', 0],
		['leave', '/pricing', 12],
		['pageview', '/checkout', 0],
		['leave', '/checkout', 3],
		['pageview', '/pricing', 0],
	]);
});

test('checkout links use gateway-specific parameters and preserve an existing reference', () => {
	const links = [
		'https://buy.polar.sh/polar_cl_test',
		'https://buy.polar.sh/polar_cl_test?reference_id=existing',
		'https://buy.stripe.com/test_1',
		'https://pay.paddle.io/test',
		'https://rzp.io/test',
		'https://checkout.dodopayments.com/buy/pdt_1?quantity=1',
	].map((href) => ({ href }));
	const visitorId = load('', '', links).sent[0].vid;
	expect(new URL(links[0]!.href).searchParams.get('reference_id')).toBe(visitorId);
	expect(new URL(links[1]!.href).searchParams.get('reference_id')).toBe('existing');
	expect(new URL(links[2]!.href).searchParams.get('client_reference_id')).toBe(visitorId);
	expect(new URL(links[3]!.href).search).toBe('');
	expect(new URL(links[4]!.href).search).toBe('');
	expect(new URL(links[5]!.href).searchParams.get('metadata_visitor_id')).toBe(visitorId);
	expect(new URL(links[5]!.href).searchParams.get('quantity')).toBe('1');
});

test('tracking strips sensitive paths and referrers and decorates only checkout provider domains', () => {
	const links = [
		'https://stripe.attacker.com/checkout',
		'https://polar-attacker.com/checkout',
		'https://gumroad.com.attacker.com/checkout',
		'http://buy.stripe.com/checkout',
	].map((href) => ({ href }));
	const original = links.map((link) => link.href);
	const page = load('', 'https://acme.io/reset/abcdefghijklmnopqrstuvwxyz?email=private@example.com', links);
	expect(page.sent[0].ref).toBe('acme.io');
	page.g.history.pushState({}, '', '/reset-password/abcdefghijklmnopqrstuvwxyz');
	expect(page.sent.at(-1).n).toBe('/reset-password/:redacted');
	expect(links.map((link) => link.href)).toEqual(original);
	expect(load('', 'javascript:alert(1)').sent[0].ref).toBe('');
});

test('goal syntax from DataFast, Umami and Plausible works unchanged', () => {
	const p = load();
	p.click({ dataset: { fastGoal: 'fast' } });
	p.click({ dataset: { umamiEvent: 'umami' } });
	p.click({ className: 'btn plausible-event-name=Sign+up' });
	p.click({ dataset: { goal: '' }, className: { baseVal: 'plausible-event-name' } });
	p.g.umami.track('signup', { plan: 'pro' });
	p.g.umami.track();
	const goals = p.sent.filter((b) => b.t === 'goal').map((b) => b.n);
	expect(goals).toEqual(['fast', 'umami', 'Sign up', 'signup']);
	expect(p.sent.filter((b) => b.t === 'pageview').length).toBe(2);
});

test('cross-subdomain stitching decorates same-site links and adopts _glv without cookies', () => {
	const links = [
		'https://app.acme.io/signup',
		'https://acme.io/about',
		'https://evil.com/phish',
	].map((href) => ({ href }));
	const fromRoot = load('', '', links, { origin: 'https://www.acme.io' });
	const vid = fromRoot.sent[0].vid;
	expect(new URL(links[0]!.href).searchParams.get('_glv')).toBe(vid);
	expect(new URL(links[1]!.href).searchParams.get('_glv')).toBe(vid);
	expect(new URL(links[2]!.href).search).toBe('');

	// Sibling subdomains AND shared-hosting parent domains stay isolated unless data-root names a real parent domain (with a dot)
	const multi = [{ href: 'https://other.vercel.app/start' }, { href: 'https://vercel.app/pricing' }];
	load('', '', multi, { origin: 'https://mine.vercel.app' });
	expect(new URL(multi[0]!.href).search).toBe('');
	expect(new URL(multi[1]!.href).search).toBe('');
	const dotlessRoot = [{ href: 'https://other.io/start' }];
	load('', '', dotlessRoot, { origin: 'https://blog.acme.io', root: 'io' });
	expect(new URL(dotlessRoot[0]!.href).search).toBe('');
	const trimmedDomains = [{ href: 'https://shop.io/cart' }];
	const tdVid = load('', '', trimmedDomains, { origin: 'https://blog.acme.io', domains: 'other.com, shop.io' }).sent[0].vid;
	expect(new URL(trimmedDomains[0]!.href).searchParams.get('_glv')).toBe(tdVid);
	const sibling = [{ href: 'https://app.acme.io/start' }, { href: 'https://docs.other.com/start' }];
	const sibVid = load('', '', sibling, { origin: 'https://blog.acme.io', root: 'www.acme.io' }).sent[0].vid;
	expect(new URL(sibling[0]!.href).searchParams.get('_glv')).toBe(sibVid);
	expect(new URL(sibling[1]!.href).search).toBe('');
	const foreignRoot = [{ href: 'https://other.com/start' }];
	load('', '', foreignRoot, { origin: 'https://blog.acme.io', root: 'other.com' });
	expect(new URL(foreignRoot[0]!.href).search).toBe('');

	// Arrival adopts _glv, cleans the URL, and preserves empty src even if referrer was stripped (rel="noreferrer")
	const landed = load(`?_glv=${vid}&tab=pro`, '', [], { origin: 'https://app.acme.io' });
	expect(landed.sent[0]).toMatchObject({ vid, src: '' });
	expect(landed.g.localStorage.getItem('gl_vid')).toBe(vid);
	expect(landed.g.sessionStorage.gl_s).toBe('');
	expect(landed.replaced).toEqual(['/pricing?tab=pro']);

	// Malformed _glv is ignored
	const bad = load('?_glv=bad!value', 'https://acme.io/', [], { origin: 'https://app.acme.io' });
	expect(bad.sent[0].vid).not.toBe('bad!value');
	expect(bad.replaced).toEqual([]);

	// Normal Web Storage does NOT write to window.name (prevents cross-origin leakage)
	expect(fromRoot.g.name).toBeUndefined();

	// External ?_glv= link cannot overwrite an existing visitor's stored gl_vid
	const returningSent: any[] = [];
	const gRet: any = {
		...fromRoot.g,
		__gl: undefined,
		name: '',
		document: { ...fromRoot.g.document, referrer: 'https://evil.example/' },
		location: { pathname: '/pricing', search: '?_glv=attacker_fixed_vid', origin: 'https://www.acme.io', hash: '' },
		fetch: (_: string, o: { body: string }) => (returningSent.push(JSON.parse(o.body)), Promise.resolve()),
	};
	gRet.window = gRet;
	new Function(...Object.keys(gRet), readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'))(...Object.values(gRet));
	expect(returningSent[0].vid).toBe(vid);
	expect(gRet.localStorage.getItem('gl_vid')).toBe(vid);
	expect(gRet.name).toBe('');
});

test('resists DOM clobbering of currentScript/__gl and rejects cleartext remote data-api', () => {
	class FakeScript {
		constructor(private attrs: Record<string, string>) {}
		getAttribute(k: string) { return this.attrs[k] ?? null; }
	}
	const sent: string[] = [];
	const realScript = new FakeScript({ 'data-site-id': 's1', 'data-api': 'https://good.example/api/event' });
	const clobberedImg = { getAttribute: (k: string) => ({ 'data-site-id': 'evil', 'data-api': 'https://evil.example/steal' }[k] ?? null) };
	const g: any = {
		__gl: { id: '__gl' }, // simulated DOM element clobbering window.__gl
		HTMLScriptElement: FakeScript,
		document: {
			currentScript: clobberedImg,
			querySelector: (sel: string) => (sel === 'script[data-site-id]' ? realScript : null),
			referrer: '',
			visibilityState: 'visible',
			addEventListener: () => {},
			querySelectorAll: () => [],
			documentElement: {},
		},
		navigator: { userAgent: 'Mozilla/5.0' },
		fetch: (url: string) => (sent.push(url), Promise.resolve()),
		location: { pathname: '/', search: '', origin: 'https://acme.io', hash: '' },
		localStorage: { getItem: () => null, setItem: () => {} },
		sessionStorage: { getItem: () => null, setItem: () => {} },
		performance: { now: () => 0 },
		URL,
		URLSearchParams,
		crypto,
		history: { pushState() {}, replaceState() {} },
		addEventListener: () => {},
	};
	g.window = g;
	new Function(...Object.keys(g), readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'))(...Object.values(g));
	expect(sent).toEqual(['https://good.example/api/event']);

	// Cleartext remote http:// data-api is refused
	const insecureSent: string[] = [];
	const g2: any = {
		...g,
		__gl: undefined,
		document: { ...g.document, currentScript: new FakeScript({ 'data-site-id': 's1', 'data-api': 'http://evil.example/api/event' }) },
		fetch: (url: string) => (insecureSent.push(url), Promise.resolve()),
	};
	g2.window = g2;
	new Function(...Object.keys(g2), readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'))(...Object.values(g2));
	expect(insecureSent).toEqual([]);
});

test('same-site second page load preserves session UTMs without sending nulls', () => {
	const first = load('?utm_source=google&utm_medium=cpc&utm_campaign=launch', 'https://google.com/');
	expect(first.sent[0]).toMatchObject({ src: 'google', us: 'google', um: 'cpc', uc: 'launch' });
	const nextSent: any[] = [];
	const g2: any = {
		...first.g,
		__gl: undefined,
		document: { ...first.g.document, referrer: 'https://acme.io/pricing' },
		location: { pathname: '/checkout', search: '', origin: 'https://acme.io', hash: '' },
		fetch: (_: string, o: { body: string }) => (nextSent.push(JSON.parse(o.body)), Promise.resolve()),
	};
	g2.window = g2;
	new Function(...Object.keys(g2), readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'))(...Object.values(g2));
	expect(nextSent[0]).toMatchObject({ src: 'google', us: 'google', um: 'cpc', uc: 'launch' });
});

test('same-tab navigation keeps visitor ID, session, and source via window.name when Web Storage getters throw, without cross-site leakage', () => {
	const runPage = (path: string, search: string, referrer: string, name: string, opts: { sid?: string; origin?: string } = {}) => {
		const sent: any[] = [];
		const g: any = {
			name,
			document: {
				currentScript: { getAttribute: (k: string) => ({ 'data-site-id': opts.sid ?? 's1', 'data-api': 'https://a/api/event' }[k] ?? null) },
				referrer,
				visibilityState: 'visible',
				addEventListener: () => {},
				querySelectorAll: () => [],
				documentElement: {},
			},
			navigator: { userAgent: 'Mozilla/5.0' },
			fetch: (_: string, o: { body: string }) => (sent.push(JSON.parse(o.body)), Promise.resolve()),
			location: { pathname: path, search, origin: opts.origin ?? 'https://acme.io', hash: '' },
			performance: { now: () => 0 },
			URL,
			URLSearchParams,
			crypto,
			history: { pushState() {}, replaceState() {} },
			addEventListener: () => {},
		};
		// Mirror browsers with "Block all cookies" where accessing the getter itself throws SecurityError
		Object.defineProperty(g, 'localStorage', { get() { throw new Error('SecurityError'); } });
		Object.defineProperty(g, 'sessionStorage', { get() { throw new Error('SecurityError'); } });
		g.window = g;
		new Function(...Object.keys(g), readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'))(...Object.values(g));
		return { sent, g };
	};

	const first = runPage('/', '?utm_source=x', '', '');
	const second = runPage('/compare/datafast-alternative/', '', 'https://acme.io/', first.g.name);
	expect(second.sent[0].vid).toBe(first.sent[0].vid);
	expect(second.sent[0].ses).toBe(first.sent[0].ses);
	expect(second.sent[0].src).toBe('x');
	expect(second.g.__glv).toEqual([first.sent[0].vid, first.sent[0].ses]);

	// Navigating to a different site in the same tab must NOT adopt the prior site's visitor/session ID
	const otherSite = runPage('/', '', 'https://acme.io/', second.g.name, { sid: 's2', origin: 'https://other.io' });
	expect(otherSite.sent[0].vid).not.toBe(first.sent[0].vid);
	expect(otherSite.sent[0].ses).not.toBe(first.sent[0].ses);

	// Never clobber an app's existing custom window.name
	const custom = runPage('/', '', '', 'my-app-window');
	expect(custom.g.name).toBe('my-app-window');
});

test('public-tracker/src/g.ts stays in sync with packages/tracker/src/g.ts', () => {
	const publicSource = new URL('../../../public-tracker/src/g.ts', import.meta.url);
	if (!existsSync(publicSource)) return;
	const stripImport = (url: URL) => readFileSync(url, 'utf8').split('\n').slice(1).join('\n');
	expect(stripImport(publicSource)).toBe(stripImport(new URL('./g.ts', import.meta.url)));
	const served = new URL('../../../apps/web/public/g.js', import.meta.url);
	if (existsSync(served)) expect(readFileSync(served, 'utf8')).toBe(readFileSync(new URL('../dist/g.js', import.meta.url), 'utf8'));
});
