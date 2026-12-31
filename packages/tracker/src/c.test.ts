import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

class ClickElement {
	constructor(
		readonly tagName: string,
		readonly attributes: Record<string, string> = {},
		readonly parent?: ClickElement,
	) {}

	get id() { return this.attributes.id || ''; }
	get innerText(): string { throw new Error('The click tracker must never read visible text'); }
	getAttribute(name: string) { return this.attributes[name] ?? null; }
	matches(selector: string) {
		return selector.split(',').some((part) => {
			const rule = part.trim();
			return rule.startsWith('[')
				? Object.hasOwn(this.attributes, rule.slice(1, -1))
				: this.tagName.toLowerCase() === rule;
		});
	}
	closest(selector: string): ClickElement | undefined {
		return this.matches(selector) ? this : this.parent?.closest(selector);
	}
}

test('served click tracker skips editable and private regions and uses explicit labels', () => {
	const sent: { el: string; dead: number; rage: number }[] = [];
	const sources: string[] = [];
	let click: (event: { target: ClickElement; composedPath: () => ClickElement[] }) => void;
	const globals = {
		window: {},
		document: {
			currentScript: new ClickElement('SCRIPT', { 'data-site-id': 'site', 'data-api': 'https://analytics.example.test/api/event' }),
			addEventListener: (_: string, listener: typeof click) => { click = listener; },
		},
		navigator: {},
		localStorage: { getItem: () => 'visitor' },
		sessionStorage: { getItem: () => null },
		location: { pathname: '/pricing' },
		Element: ClickElement,
		getComputedStyle: () => ({ cursor: 'auto' }),
		fetch: (_: string, options: { body: string }) => {
			const payload = JSON.parse(options.body);
			sources.push(payload.src);
			sent.push(JSON.parse(payload.meta));
			return Promise.resolve();
		},
	};
	const script = readFileSync(new URL('../../../apps/web/public/c.js', import.meta.url), 'utf8');
	new Function(...Object.keys(globals), script)(...Object.values(globals));

	const button = new ClickElement('BUTTON', { 'aria-label': ' Compare plans ' });
	const editor = new ClickElement('DIV', { contenteditable: 'true' });
	const span = new ClickElement('SPAN', {}, editor);
	const privateSection = new ClickElement('DIV', { 'data-gl-private': '' });
	const hiddenButton = new ClickElement('BUTTON', { 'aria-label': 'Private label' }, privateSection);
	const unlabeled = new ClickElement('BUTTON');
	click!({ target: span, composedPath: () => [span, editor] });
	click!({ target: hiddenButton, composedPath: () => [hiddenButton, privateSection] });
	click!({ target: button, composedPath: () => [button] });
	click!({ target: unlabeled, composedPath: () => [unlabeled] });
	expect(sources).toEqual(['', '']);
	expect(sent).toEqual([
		{ el: 'Compare plans', dead: 0, rage: 0 },
		{ el: 'button', dead: 0, rage: 0 },
	]);
});

test('served click tracker falls back to window.__glv when localStorage is blocked', () => {
	const payloads: any[] = [];
	let click: (event: { target: ClickElement; composedPath: () => ClickElement[] }) => void;
	const broken = { getItem: () => { throw new Error('blocked'); } };
	const globals = {
		window: { __glv: ['vid-from-mem', 'ses-from-mem'] },
		document: {
			currentScript: new ClickElement('SCRIPT', { 'data-site-id': 'site', 'data-api': 'https://analytics.example.test/api/event' }),
			addEventListener: (_: string, listener: typeof click) => { click = listener; },
		},
		navigator: {},
		localStorage: broken,
		sessionStorage: broken,
		location: { pathname: '/pricing' },
		Element: ClickElement,
		getComputedStyle: () => ({ cursor: 'auto' }),
		fetch: (_: string, options: { body: string }) => {
			payloads.push(JSON.parse(options.body));
			return Promise.resolve();
		},
	};
	const script = readFileSync(new URL('../../../apps/web/public/c.js', import.meta.url), 'utf8');
	new Function(...Object.keys(globals), script)(...Object.values(globals));
	const button = new ClickElement('BUTTON', { 'aria-label': 'Start free' });
	click!({ target: button, composedPath: () => [button] });
	expect(payloads).toHaveLength(1);
	expect(payloads[0]).toMatchObject({ vid: 'vid-from-mem', ses: 'ses-from-mem', t: 'click', src: '' });
});

test('served click tracker ignores clobbered non-script currentScript and cleartext remote data-api', () => {
	class FakeScript extends ClickElement {}
	let registered = false;
	const runWith = (currentScript: unknown) => {
		registered = false;
		const globals = {
			window: {},
			HTMLScriptElement: FakeScript,
			document: { currentScript, addEventListener: () => { registered = true; } },
			navigator: {},
			localStorage: { getItem: () => 'v1' },
			sessionStorage: { getItem: () => 's1' },
			location: { pathname: '/' },
			Element: ClickElement,
			getComputedStyle: () => ({ cursor: 'auto' }),
			fetch: () => Promise.resolve(),
		};
		const script = readFileSync(new URL('../../../apps/web/public/c.js', import.meta.url), 'utf8');
		new Function(...Object.keys(globals), script)(...Object.values(globals));
	};
	runWith(new ClickElement('IMG', { 'data-site-id': 'site', 'data-api': 'https://evil.example/api/event' }));
	expect(registered).toBe(false);
	runWith(new FakeScript('SCRIPT', { 'data-site-id': 'site', 'data-api': 'http://evil.example/api/event' }));
	expect(registered).toBe(false);
});
