import path from 'node:path'

import { defineConfig } from 'vitest/config'

/**
 * Unit and end-to-end tests in one coverage report: the module, the
 * transactions and the disposable test database only run against a real
 * server. Needs the services of `docker-compose.yml`, as `test:e2e` does.
 */
export default defineConfig({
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
		coverage: {
			exclude: ['**/*.test.ts', '**/index.ts'],
			include: ['**/*.ts'],
			reportsDirectory: '../coverage',
			thresholds: {
				branches: 85,
				functions: 85,
				lines: 85,
				perFile: true,
				statements: 85,
			},
		},
		fileParallelism: false,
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
		testTimeout: 30_000,
	},
})
