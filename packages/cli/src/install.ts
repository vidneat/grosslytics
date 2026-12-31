import { execFileSync } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchReleaseAsset, latestRelease, RELEASE_ARCHIVE, RELEASES_URL, type ReleaseManifest } from '@grosslytics/shared/release';

export type Edition = 'free' | 'lifetime' | 'operator';

/** Saved next to the bundle so re-running `install` updates the same deployment instead of asking again. */
export interface InstallState {
	license: string;
	host: string;
	zone: string;
	version?: string;
	edition?: Edition;
	accountId?: string;
	databaseId?: string;
	releaseOrigin?: string;
	pending?: boolean;
	passwordSet?: boolean;
	/** Operator only (grosslytics.com): the R2 bucket that Lifetime keys download releases from. Set by hand in state.json. */
	releasesBucket?: string;
}

export const DIR = 'grosslytics-install';
const STATE = join(DIR, 'state.json');

export const loadState = (): Partial<InstallState> => {
	if (!existsSync(STATE)) return {};
	return JSON.parse(readFileSync(STATE, 'utf8')) as InstallState;
};
export const saveState = (s: InstallState) => {
	const staged = `${STATE}.tmp`;
	writeFileSync(staged, JSON.stringify(s, null, 2), { mode: 0o600 });
	chmodSync(staged, 0o600);
	renameSync(staged, STATE);
};

export function savedEdition(s: Partial<InstallState>): Edition | undefined {
	return s.edition ?? (s.host === 'grosslytics.com' ? 'operator' : s.license ? 'lifetime' : s.host ? 'free' : undefined);
}

/** Same format as the API's hashPassword (apps/edge-api/src/routes/auth.ts), so /app accepts it. */
export function hashPassword(password: string): string {
	const salt = randomBytes(16);
	return `pbkdf2$100000$${salt.toString('hex')}$${pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('hex')}`;
}

/** "analytics.acme.co.uk" → "acme.co.uk" is not guessable from labels alone, so this is only the prompt's default. */
export const guessZone = (host: string) => host.split('.').slice(-2).join('.');

export const isHost = (h: string) => /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(h);

/** The edge API: pre-bundled, served at <host>/api/*. SQLite-backed Durable Objects work on the Workers Free and Paid plans. */
export function apiToml(s: Pick<InstallState, 'host' | 'zone' | 'releasesBucket' | 'edition' | 'version'> & { requireFooter?: boolean }, databaseId: string): string {
	return `name = "grosslytics-edge-api"
main = "index.js"
no_bundle = true
compatibility_date = "2024-12-01"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public", "web_socket_auto_reply_to_close"]
routes = [{ pattern = "${s.host}/api/*", zone_name = "${s.zone}" }]
workers_dev = false
preview_urls = false

[[d1_databases]]
binding = "DB"
database_name = "grosslytics-db"
database_id = "${databaseId}"

[[queues.producers]]
queue = "grosslytics-ingest"
binding = "INGEST_QUEUE"

[[queues.consumers]]
queue = "grosslytics-ingest"
max_batch_size = 100
max_batch_timeout = 1
max_retries = 3
dead_letter_queue = "grosslytics-ingest-dlq"

[durable_objects]
bindings = [{ name = "SITE_LIVE_HUB", class_name = "SiteLiveHub" }]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["SiteLiveHub"]

[[ratelimits]]
name = "SIGNUP_LIMITER"
namespace_id = "1002"
simple = { limit = 5, period = 60 }

[[ratelimits]]
name = "LOGIN_LIMITER"
namespace_id = "1003"
simple = { limit = 10, period = 60 }

[[ratelimits]]
name = "INGEST_SOURCE_LIMITER"
namespace_id = "1004"
simple = { limit = 300, period = 60 }

[[ratelimits]]
name = "INGEST_SITE_LIMITER"
namespace_id = "1005"
simple = { limit = 6000, period = 60 }

[[ratelimits]]
name = "LICENSE_LIMITER"
namespace_id = "1006"
simple = { limit = 15, period = 60 }

[[ratelimits]]
name = "PAYPAL_LIMITER"
namespace_id = "1007"
simple = { limit = 120, period = 60 }

[triggers]
crons = ["17 3 * * *"]

[vars]
ENVIRONMENT = "production"
TRACKER_ORIGIN = "https://${s.host}"
${s.host === 'grosslytics.com' ? 'PLUNK_FROM_EMAIL = "support@grosslytics.com"\n' : ''}
${s.requireFooter === undefined ? '' : `REQUIRE_FOOTER = "${Number(s.requireFooter)}"\n`}${s.version && s.edition ? `GROSSLYTICS_VERSION = ${JSON.stringify(s.version)}\nGROSSLYTICS_EDITION = ${JSON.stringify(s.edition)}\n` : ''}${s.releasesBucket ? `\n[[r2_buckets]]\nbinding = "RELEASES"\nbucket_name = "${s.releasesBucket}"\n` : ''}`;
}

/** The website and dashboard, on <host> as a custom domain (Cloudflare creates the DNS record). */
export function webToml(s: Pick<InstallState, 'host'>): string {
	// 2025-09-01+: React 19 server rendering needs the MessageChannel global
	return `name = "grosslytics-web"
main = "./dist/_worker.js/index.js"
compatibility_date = "2025-09-01"
compatibility_flags = ["nodejs_compat"]
routes = [{ pattern = "${s.host}", custom_domain = true }]
workers_dev = false
preview_urls = false

[assets]
binding = "ASSETS"
directory = "./dist"
`;
}

/** Self-hosted copies must not compete with grosslytics.com in search or leak a private dashboard into results. */
export function noindex(host: string, dist: string): void {
	if (host === 'grosslytics.com') return;
	// Crawling stays allowed so search engines can see the noindex header; the header covers every static page and asset
	const headersFile = join(dist, '_headers');
	const headers = existsSync(headersFile) ? readFileSync(headersFile, 'utf8') : '';
	if (!headers.includes('X-Robots-Tag: noindex, nofollow')) writeFileSync(headersFile, `${headers.trimEnd()}\n/*\n  X-Robots-Tag: noindex, nofollow\n`.trimStart());
	writeFileSync(join(dist, 'robots.txt'), 'User-agent: *\nAllow: /\n');
}

export const WRANGLER_VERSION = '4.163.0';

// Runs inside DIR by default, so a wrangler.toml in the user's own folder is never read or edited.
// Quiet steps get no stdin: a prompt fails instead of waiting invisibly.
// On Windows, Node 20.12+/22+ requires shell:true to invoke npx.cmd (CVE-2024-27980).
export const wrangler = (args: string[], opts: { cwd?: string; input?: string; quiet?: boolean } = {}) => {
	const isWin = process.platform === 'win32';
	return execFileSync(isWin ? 'npx.cmd' : 'npx', ['--yes', `wrangler@${WRANGLER_VERSION}`, ...args], {
		cwd: opts.cwd ?? DIR,
		input: opts.input,
		shell: isWin,
		stdio: [opts.input !== undefined ? 'pipe' : opts.quiet ? 'ignore' : 'inherit', opts.quiet ? 'pipe' : 'inherit', 'pipe'],
	})?.toString() ?? '';
};

/** The hostname a version of the API serves, from its TRACKER_ORIGIN setting (`wrangler versions view --json`). */
export const versionHost = (version: { resources?: { bindings?: Array<{ name?: string; text?: string }> } }): string | null => {
	const origin = version.resources?.bindings?.find((b) => b.name === 'TRACKER_ORIGIN')?.text;
	try {
		return origin ? new URL(origin).hostname : null;
	} catch {
		return null;
	}
};

/** Which hostname this account's Grosslytics API serves, or null when there is no deployment. */
export function deployedHost(): string | null {
	let deployments: Array<{ versions?: Array<{ version_id?: string }> }>;
	try {
		deployments = JSON.parse(wrangler(['deployments', 'list', '--name', 'grosslytics-edge-api', '--json'], { quiet: true }));
	} catch (error) {
		const output = String((error as { stderr?: Buffer }).stderr ?? '');
		if (/\[code:\s*10007\]/i.test(output)) return null;
		throw error;
	}
	if (!deployments.length) return null;
	const id = deployments.at(-1)?.versions?.[0]?.version_id;
	const host = id && versionHost(JSON.parse(wrangler(['versions', 'view', id, '--name', 'grosslytics-edge-api', '--json'], { quiet: true })));
	if (!host) throw new Error('Could not read the hostname of the existing Grosslytics Worker.');
	return host;
}

/** Runs a wrangler command whose failure only means "already exists". Any other failure is rethrown with wrangler's message. */
export function ensure(args: string[]): void {
	try {
		wrangler(args, { quiet: true });
	} catch (e) {
		const msg = String((e as { stderr?: Buffer }).stderr ?? '') + String((e as { stdout?: Buffer }).stdout ?? '');
		if (!/already exists|already taken|\[code: 11009\]/i.test(msg)) throw new Error(msg.trim() || String(e));
	}
}

export function databaseId(): string {
	const list = JSON.parse(wrangler(['d1', 'list', '--json'], { quiet: true })) as Array<{ name: string; uuid: string }>;
	const db = list.find((d) => d.name === 'grosslytics-db');
	if (!db) throw new Error('Could not find the grosslytics-db database after creating it.');
	return db.uuid;
}

export function secureOrigin(value: string, localDevelopment = false): string {
	const url = new URL(value);
	const local = localDevelopment && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if ((url.protocol !== 'https:' && !local) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
		throw new Error('Enter an HTTPS origin without credentials, path, query or fragment.');
	}
	return url.origin;
}

/** The licensed origin supplies bytes, while the official GitHub release supplies their expected digest. */
export async function download(origin: string, license: string): Promise<string> {
	const endpoint = `${secureOrigin(origin)}/api/license/download`;
	const manifest = await latestRelease();
	const res = await fetch(endpoint, {
		headers: { authorization: `Bearer ${license}` },
		redirect: 'error',
		signal: AbortSignal.timeout(60_000),
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error || `Download failed (HTTP ${res.status}).`);
	}
	return unpackDownload(await verifyArchive(res, manifest), manifest.version);
}

export async function downloadFree(manifest: ReleaseManifest): Promise<string> {
	const res = await fetchReleaseAsset(`${RELEASES_URL}/download/${manifest.version}/${RELEASE_ARCHIVE}`, AbortSignal.timeout(60_000));
	if (!res.ok) throw new Error(`Release download failed (HTTP ${res.status}).`);
	return unpackDownload(await verifyArchive(res, manifest), manifest.version);
}

export async function verifyArchive(response: Response, manifest: ReleaseManifest): Promise<Buffer> {
	if (!response.body) throw new Error('The release archive is empty.');
	const reader = response.body.getReader();
	const hash = createHash('sha256');
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 96 * 1024 * 1024) throw new Error('The release archive exceeds the download limit.');
			hash.update(value);
			chunks.push(value);
		}
	} finally {
		await reader.cancel();
		reader.releaseLock();
	}
	if (hash.digest('hex') !== manifest.sha256) {
		throw new Error('The downloaded archive does not match the release checksum.');
	}
	return Buffer.concat(chunks, bytes);
}

function unpackDownload(archive: Buffer, expectedVersion?: string): string {
	const file = join(DIR, 'release.tgz');
	writeFileSync(file, archive);
	return unpack(file, expectedVersion);
}

function assertRegularTree(dir: string): void {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = lstatSync(full);
		if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory()) || (st.isFile() && st.nlink > 1)) {
			throw new Error(`Unsafe archive entry rejected: ${entry}`);
		}
		if (st.isDirectory()) assertRegularTree(full);
	}
}

/** Unpacks a release bundle into DIR/release and returns its version. */
export function unpack(file: string, expectedVersion?: string): string {
	const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
	for (const entry of entries) {
		const clean = entry.replace(/^\.\//, '');
		if (clean.startsWith('/') || clean.includes('\\') || clean.split('/').includes('..')) {
			throw new Error(`Unsafe archive path rejected: ${entry}`);
		}
	}
	const release = join(DIR, 'release');
	const staged = join(DIR, 'release-staging');
	rmSync(staged, { recursive: true, force: true });
	mkdirSync(staged, { recursive: true });
	try {
		execFileSync('tar', ['-xzf', file, '-C', staged]);
		assertRegularTree(staged);
		for (const path of ['VERSION', 'migrate.sql', 'api/index.js', 'web/dist/_worker.js/index.js', 'web/dist/g.js', 'web/dist/c.js']) {
			if (!existsSync(join(staged, path))) throw new Error(`The Grosslytics archive is missing ${path}.`);
		}
		const version = readFileSync(join(staged, 'VERSION'), 'utf8').trim();
		if (!version || (expectedVersion && version !== expectedVersion)) throw new Error('The archive version does not match the release.');
		rmSync(release, { recursive: true, force: true });
		renameSync(staged, release);
		return version;
	} finally {
		rmSync(staged, { recursive: true, force: true });
	}
}

/** Confirm that the expected API, dashboard and tracker are serving on the target hostname. */
export async function checkDeployment(host: string, version: string, edition: Edition): Promise<void> {
	const dist = join(DIR, 'release', 'web', 'dist');
	const scripts = ['g.js', 'c.js'].map((name) => ({ name, body: readFileSync(join(dist, name)) }));
	const hasVersion = existsSync(join(dist, 'grosslytics-version.json'));
	const deadline = Date.now() + 85_000;
	let reason = '';
	while (Date.now() < deadline) {
		try {
			const get = async (path: string) => {
				const response = await fetch(`https://${host}${path}`, {
					headers: { 'cache-control': 'no-cache' },
					signal: AbortSignal.timeout(7500),
				});
				if (!response.ok || new URL(response.url).hostname !== host) throw new Error(`${path} did not respond on ${host} (HTTP ${response.status}).`);
				return response;
			};
			await Promise.all([
				get('/api/auth/status').then(async (response) => {
					const status = await response.json() as { passwordSet?: boolean; cloud?: boolean };
					const tokenOnlyOperator = edition === 'operator' && status.passwordSet === false;
					if (!status.passwordSet && !status.cloud && !tokenOnlyOperator) throw new Error('The deployed API could not confirm dashboard sign-in.');
				}),
				get('/app/').then(async (response) => {
					await response.body?.cancel();
					if (!response.headers.get('content-type')?.includes('text/html')) throw new Error('The dashboard did not return HTML.');
				}),
				...scripts.map(({ name, body }) => get(`/${name}?release=${encodeURIComponent(version)}`).then(async (response) => {
					if (!Buffer.from(await response.arrayBuffer()).equals(body)) throw new Error(`The deployed ${name} differs from the release.`);
				})),
				...(hasVersion ? ['/api/release', '/grosslytics-version.json'].map((path) => get(path).then(async (response) => {
					if ((await response.json() as { version?: string }).version !== version) throw new Error(`${path} is still serving another release.`);
				})) : []),
			]);
			return;
		} catch (error) {
			reason = (error as Error).message;
			await new Promise((resolve) => setTimeout(resolve, 3000));
		}
	}
	throw new Error(`Could not verify the deployment. ${reason} Run the same command again to resume.`);
}
