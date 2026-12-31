import { build } from 'esbuild';
import { minify } from 'terser';
import { brotliCompressSync, constants } from 'node:zlib';
import { readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs';

mkdirSync('dist', { recursive: true });

// c.js: the opt-in click map, kept out of g.js so the main tracker stays small
await build({ entryPoints: ['src/c.ts'], outfile: 'dist/c.js', bundle: true, minify: true, target: ['esnext'], format: 'iife', legalComments: 'none' });
console.log(`Click script: ${brotliCompressSync(readFileSync('dist/c.js')).length} bytes Brotli`);

await build({
	entryPoints: ['src/g.ts'],
	outfile: 'dist/g.js',
	bundle: true,
	minify: true,
	target: ['esnext'],
	format: 'iife',
	legalComments: 'none',
});

const esbuildCode = readFileSync('dist/g.js', 'utf8');

const terserResult = await minify(esbuildCode, {
	ecma: 2020,
	compress: {
		passes: 5,
		unsafe: true,
		unsafe_arrows: true,
		unsafe_comps: true,
		unsafe_math: true,
		unsafe_methods: true,
		booleans_as_integers: true,
		drop_console: true,
		pure_getters: true,
	},
	mangle: {
		toplevel: true,
	},
	format: {
		comments: false,
		wrap_iife: true,
	},
});

if (terserResult.code) {
	writeFileSync('dist/g.js', terserResult.code);
}

const code = readFileSync('dist/g.js');
const rawBytes = statSync('dist/g.js').size;
const brotliBytes = brotliCompressSync(code, {
	params: {
		[constants.BROTLI_PARAM_QUALITY]: 11,
		[constants.BROTLI_PARAM_SIZE_HINT]: code.length,
	},
}).length;

console.log(`Tracker raw: ${(rawBytes / 1024).toFixed(2)} KB (${rawBytes} bytes)`);
console.log(`Tracker Brotli: ${(brotliBytes / 1024).toFixed(2)} KB (${brotliBytes} bytes)`);

// Keep the published tracker size compact (~2.3 KB at maximum Brotli, ~2.7 KB as Cloudflare serves it, with click-ID, cross-domain, identify & storage fallback).
const MAX_BROTLI_BYTES = 2400;
if (brotliBytes > MAX_BROTLI_BYTES) {
	console.error(`❌ Tracker exceeds ${MAX_BROTLI_BYTES} bytes limit: ${brotliBytes} bytes`);
	process.exit(1);
} else {
	console.log(`✅ Tracker build successful (${brotliBytes} bytes Brotli)`);
}
