import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Every specifier a module names: static, re-export, side-effect, dynamic. */
const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*['"](?<specifier>[^'"]+)['"]/g

function sourceOf(specifier: string, importer: string): string | undefined {
	const isAliased = specifier.startsWith('@/')

	if (isAliased) {
		return path.join(SOURCE, specifier.slice(2).replace(/\.js$/, '.ts'))
	}

	const isRelative = specifier.startsWith('.')

	if (isRelative) {
		return path.join(path.dirname(importer), specifier.replace(/\.js$/, '.ts'))
	}
	return undefined
}

/** The modules an entry reaches, and the packages any of them names. */
function graphOf(entry: string) {
	const modules = new Set<string>()
	const packages = new Set<string>()
	const pending = [
		path.join(SOURCE, entry),
	]

	while (pending.length > 0) {
		const module = pending.pop() as string

		const isVisited = modules.has(module)

		if (isVisited) {
			continue
		}
		modules.add(module)

		// An `@example` in a doc comment names modules that are not imported.
		const code = readFileSync(module, 'utf8')
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/^\s*\/\/.*$/gm, '')

		for (const match of code.matchAll(SPECIFIER)) {
			const specifier = match.groups?.specifier as string
			const source = sourceOf(specifier, module)

			if (source) {
				pending.push(source)
			} else {
				packages.add(specifier)
			}
		}
	}

	return {
		modules: [
			...modules,
		].map((module) => path.relative(SOURCE, module)),
		packages: [
			...packages,
		],
	}
}

const naming = (name: string) => (specifier: string) => {
	if (specifier === name) {
		return true
	}

	const isSubpath = specifier.startsWith(`${name}/`)

	return isSubpath
}

/**
 * `vitest` is an optional peer, needed only by `/testing`. An entry that
 * reached it would make every application install a test runner to boot.
 */
describe.each([
	'index.ts',
	'postgresql.ts',
	'dynamodb.ts',
	'integration.ts',
])('the %s entry', (entry) => {
	const graph = graphOf(entry)

	it('never names vitest', () => {
		expect(graph.packages.filter(naming('vitest'))).toEqual([])
	})

	it('never reaches the testing helpers', () => {
		expect(
			graph.modules.filter((module) => module.startsWith('testing')),
		).toEqual([])
	})
})

describe('the walk', () => {
	it('follows dynamic imports, so a lazily loaded adapter is checked too', () => {
		expect(graphOf('index.ts').modules).toEqual(
			expect.arrayContaining([
				path.join('drizzle', 'postgresql.adapter.ts'),
				path.join('dynamodb', 'dynamodb.adapter.ts'),
			]),
		)
	})
})

describe('the testing entry', () => {
	it('is where vitest is named, so the walk above can see it', () => {
		expect(graphOf('testing.ts').packages.filter(naming('vitest'))).toEqual([
			'vitest',
		])
	})
})
