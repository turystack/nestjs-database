import path from 'node:path'

import { defineConfig } from 'vitest/config'

/**
 * End-to-end tests: no mocks, a real DynamoDB Local from this package's
 * `docker-compose.yml`.
 *
 * Kept in its own config so `pnpm test` neither needs Docker nor pays for it.
 */
export default defineConfig({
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
		fileParallelism: false,
		include: ['**/*.e2e.test.ts'],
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
