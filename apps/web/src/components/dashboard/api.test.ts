import { expect, mock, test } from 'bun:test';
import { apiFetch, logout, SESSION_EXPIRED_EVENT } from './api';

test('sign-out requires a successful API acknowledgment', async () => {
	const originalFetch = globalThis.fetch;
	const post = mock(async () => Response.json({ ok: true }));
	globalThis.fetch = post as unknown as typeof fetch;
	try {
		const origin = 'https://grosslytics.example';
		await expect(logout(origin)).resolves.toBeUndefined();
		expect(post).toHaveBeenCalledWith(`${origin}/api/auth/logout`, expect.objectContaining({
			method: 'POST',
			mode: 'same-origin',
			redirect: 'error',
		}));

		post.mockResolvedValueOnce(Response.json({ ok: true }, { status: 503 }));
		post.mockResolvedValueOnce(new Response('<html>Unexpected page</html>'));
		post.mockRejectedValueOnce(new TypeError('Network unavailable'));
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(logout(origin)).rejects.toThrow('Could not confirm sign-out. Try again.');
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('apiFetch omits Authorization for cookie sessions, sends Bearer for tokens, and handles 401 without reloading', async () => {
	const originalFetch = globalThis.fetch;
	const originalLocalStorage = globalThis.localStorage;
	const originalWindow = globalThis.window;
	const originalLocation = globalThis.location;

	const store = new Map<string, string>([['gl_connection', JSON.stringify({ api: 'https://grosslytics.example', token: '', siteId: 'gl_1' })]]);
	const dispatched: string[] = [];
	const reload = mock(() => {});
	const calls: Array<{ url: string; headers: Headers }> = [];
	const fakeFetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(input), headers: new Headers(init?.headers) });
		return Response.json({ sites: [] });
	});

	globalThis.fetch = fakeFetch as unknown as typeof fetch;
	globalThis.localStorage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
		key: () => null,
		length: 0,
	};
	globalThis.window = {
		dispatchEvent: (ev: Event) => {
			dispatched.push(ev.type);
			return true;
		},
	} as unknown as Window & typeof globalThis;
	globalThis.location = { origin: 'https://grosslytics.example', reload } as unknown as Location;

	try {
		// Cookie session (empty token): must NOT send an Authorization header
		await expect(apiFetch({ api: 'https://grosslytics.example', token: '' }, '/api/stats/sites')).resolves.toEqual({ sites: [] });
		expect(calls[0]?.headers.has('authorization')).toBe(false);
		expect(calls[0]?.headers.get('content-type')).toBe('application/json');

		// Explicit token: sends Authorization: Bearer <token>
		await expect(apiFetch({ api: 'https://grosslytics.example', token: 'gl_pat_secret' }, '/api/stats/sites')).resolves.toEqual({ sites: [] });
		expect(calls[1]?.headers.get('authorization')).toBe('Bearer gl_pat_secret');

		// 401 on cookie session: clears gl_connection, dispatches session-expired event, NEVER calls location.reload()
		fakeFetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
		await expect(apiFetch({ api: 'https://grosslytics.example', token: '' }, '/api/stats/sites')).rejects.toThrow('Your session has ended. Sign in again.');
		expect(store.has('gl_connection')).toBe(false);
		expect(dispatched).toEqual([SESSION_EXPIRED_EVENT]);
		expect(reload).not.toHaveBeenCalled();

		// 401 on explicit token: throws token error without dispatching session-expired
		fakeFetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
		await expect(apiFetch({ api: 'https://grosslytics.example', token: 'gl_pat_bad' }, '/api/stats/sites')).rejects.toThrow('The API token was rejected.');
		expect(dispatched).toEqual([SESSION_EXPIRED_EVENT]);
		expect(reload).not.toHaveBeenCalled();
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.localStorage = originalLocalStorage;
		globalThis.window = originalWindow;
		globalThis.location = originalLocation;
	}
});
