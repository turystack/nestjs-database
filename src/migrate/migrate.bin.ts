#!/usr/bin/env node
import { runMigrateCli } from '@/migrate/migrate.cli.js'

runMigrateCli(process.argv.slice(2), {
	directory: process.cwd(),
	log: console.log,
}).then(
	(code) => {
		process.exitCode = code
	},
	(error) => {
		console.error(error instanceof Error ? error.message : error)

		// drizzle says which statement failed; Postgres, in the cause, says why.
		if (error instanceof Error && error.cause instanceof Error) {
			console.error(error.cause.message)
		}

		process.exitCode = 1
	},
)
