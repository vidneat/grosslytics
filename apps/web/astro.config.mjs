import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
	site: 'https://grosslytics.com',
	output: 'static',
	session: false,
	markdown: { syntaxHighlight: false },
	adapter: cloudflare({
		imageService: 'passthrough',
		prerenderEnvironment: 'node',
	}),
	security: {
		csp: {
			directives: [
				"default-src 'self'",
				"base-uri 'self'",
				"object-src 'none'",
				"form-action 'self'",
				"img-src 'self' data: https:",
				"connect-src 'self' https: wss: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*",
			],
			scriptDirective: { resources: ["'self'"], strictDynamic: false },
			styleDirective: { resources: [{ resource: "'self'", kind: 'element' }, { resource: "'unsafe-inline'", kind: 'attribute' }] },
		},
	},
	integrations: [react()],
	vite: {
		envDir: process.env.GROSSLYTICS_OFFICIAL_BUILD === '1' ? false : undefined,
		plugins: [tailwindcss()],
		server: { proxy: { '/api': { target: 'http://localhost:8787', ws: true } } },
	},
});
