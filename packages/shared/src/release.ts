export const RELEASES_URL = 'https://github.com/vidneat/grosslytics/releases';
export const RELEASE_ARCHIVE = 'grosslytics.tgz';
export const RELEASE_MANIFEST = 'grosslytics-release.json';
export const isReleaseTag = (value: unknown): value is string => typeof value === 'string' && /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(value);

export type ReleaseManifest = { version: string; sha256: string };

/** GitHub release assets redirect to storage. Enforce HTTPS across the whole chain. */
export async function fetchReleaseAsset(input: string, signal: AbortSignal): Promise<Response> {
	let url = new URL(input);
	for (let redirects = 0; redirects <= 5; redirects++) {
		if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Release assets require HTTPS.');
		const response = await fetch(url, { redirect: 'manual', signal });
		if (![301, 302, 303, 307, 308].includes(response.status)) return response;
		const location = response.headers.get('location');
		await response.body?.cancel();
		if (!location) break;
		url = new URL(location, url);
	}
	throw new Error('Invalid release redirect.');
}

export async function latestRelease(signal = AbortSignal.timeout(5000)): Promise<ReleaseManifest> {
	const response = await fetchReleaseAsset(`${RELEASES_URL}/latest/download/${RELEASE_MANIFEST}`, signal);
	if (!response.ok) throw new Error(`Could not find the official release (HTTP ${response.status}).`);
	const manifest = await response.json() as Partial<ReleaseManifest> | null;
	if (!isReleaseTag(manifest?.version) || typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
		throw new Error('The official release manifest is invalid.');
	}
	return { version: manifest.version, sha256: manifest.sha256 };
}

/** Local source builds use a date and commit. The first update switches those installs to stable releases. */
export function isNewerRelease(next: string, installed: string): boolean {
	if (!isReleaseTag(next)) return false;
	if (!isReleaseTag(installed)) return true;
	const parts = installed.slice(1).split('.').map(Number);
	for (const [index, part] of next.slice(1).split('.').map(Number).entries()) {
		const difference = part - parts[index]!;
		if (difference) return difference > 0;
	}
	return false;
}
