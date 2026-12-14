import { expect, mock, test } from 'bun:test';
import { logout } from './api';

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
