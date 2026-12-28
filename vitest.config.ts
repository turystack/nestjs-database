import path from 'node:path'

import { defineConfig } from 'vitest/config'

export default defineConfig({
	// Vitest's root is `src`, and Vite writes its cache to `<root>/node_modules`.
	// Left alone that puts a `node_modules` directory inside the source tree,
	// which is both noise in a diff and a module-resolution root anything under
	// `src` would find first.
	cacheDir: path.resolve(__dirname, 'node_modules/.vite'),
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src'),
		},
		// One Nest and one zod with the sibling linked from source, which brings
		// its own node_modules.
		dedupe: [
			'@nestjs/common',
			'@nestjs/core',
			'zod',
		],
	},
	test: {
		// The e2e suite needs Docker and has its own config; `pnpm test` must not
		// pick it up and fail on a machine that never started a container.
		exclude: ['**/*.e2e.test.ts'],
		include: ['**/*.test.ts'],
		root: './src',
		server: {
			deps: {
				inline: [
					/@turystack\/nestjs-ai/,
				],
			},
		},
		setupFiles: ['../vitest.setup.ts'],
	},
})
