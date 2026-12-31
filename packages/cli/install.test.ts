import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { download, secureOrigin, unpack, verifyArchive } from './src/install.js';

test('licensed downloads require an HTTPS origin before any credential is sent', async () => {
	const original = globalThis.fetch;
	let requests = 0;
	globalThis.fetch = (async () => { requests++; throw new Error('Unexpected request'); }) as typeof fetch;
	try {
		await expect(download('http://releases.example.test', 'synthetic-license')).rejects.toThrow('HTTPS origin');
		expect(requests).toBe(0);
		expect(secureOrigin('http://127.0.0.1:8787', true)).toBe('http://127.0.0.1:8787');
		expect(() => secureOrigin('https://releases.example.test/another-path')).toThrow('HTTPS origin');
	} finally {
		globalThis.fetch = original;
	}
});

test('Lifetime installer rejects an archive with bytes that differ from the official manifest', async () => {
	const original = globalThis.fetch;
	const official = Buffer.from('synthetic official archive');
	const manifest = { version: 'v1.0.0', sha256: createHash('sha256').update(official).digest('hex') };
	expect(await verifyArchive(new Response(official), manifest)).toEqual(official);
	globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
		if (new URL(url).hostname === 'github.com') {
			expect(new Headers(init?.headers).has('authorization')).toBe(false);
			return Response.json(manifest);
		}
		expect(init?.redirect).toBe('error');
		return new Response('mismatched fixture');
	}) as typeof fetch;
	try {
		await expect(download('https://releases.example.test', 'synthetic-license')).rejects.toThrow('release checksum');
	} finally {
		globalThis.fetch = original;
	}
});

test('unpack rejects tarballs containing symlinks before reading or deploying files', () => {
	const prev = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'gl-unpack-test-'));
	try {
		const src = join(dir, 'src');
		mkdirSync(src);
		writeFileSync(join(src, 'VERSION'), '1.0.0\n');
		symlinkSync('/etc/hosts', join(src, 'evil-link'));
		const archive = join(dir, 'evil.tgz');
		execFileSync('tar', ['-czf', archive, '-C', src, '.']);
		process.chdir(dir);
		expect(() => unpack(archive)).toThrow(/Unsafe archive entry/);
	} finally {
		process.chdir(prev);
		rmSync(dir, { recursive: true, force: true });
	}
});
