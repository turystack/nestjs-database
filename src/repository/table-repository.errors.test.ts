import { stripVTControlCharacters } from 'node:util'

import type { ArgumentsHost } from '@nestjs/common'
import { BadRequestError, ConflictError } from '@turystack/exceptions'
import { AppErrorTransform } from '@turystack/nestjs-server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	DatabaseCursorError,
	DatabaseDuplicateKeyError,
	DatabaseTransactionConflictError,
} from '@/repository/table-repository.errors.js'

/**
 * What the real `AppErrorTransform` of `@turystack/nestjs-server` answers
 * for `error`, and what Nest's logger wrote while it did — the body a client
 * reads and the line an operator reads.
 */
function answer(error: Error): {
	body: Record<string, unknown>
	log: string
} {
	const written: string[] = []
	const capture = (chunk: unknown) => {
		written.push(String(chunk))

		return true
	}
	vi.spyOn(process.stdout, 'write').mockImplementation(capture)
	vi.spyOn(process.stderr, 'write').mockImplementation(capture)

	const response = {
		headersSent: false,
		json: vi.fn(),
		status: vi.fn(),
	}
	response.status.mockReturnValue(response)
	const host = {
		switchToHttp: () => ({
			getResponse: () => response,
		}),
	} as unknown as ArgumentsHost

	new AppErrorTransform().catch(error, host)
	vi.restoreAllMocks()

	return {
		body: response.json.mock.calls[0]?.[0] as Record<string, unknown>,
		log: stripVTControlCharacters(written.join('')),
	}
}

describe('database errors in the API body', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('answers a duplicate key without the table or the key, and logs the key in full', () => {
		const error = new DatabaseDuplicateKeyError('user_account', {
			pk: 'USER#bia@acme.com',
			sk: 'PROFILE',
		})
		const { body, log } = answer(error)

		expect(error).toBeInstanceOf(ConflictError)
		expect(body).toEqual({
			code: 'database.duplicate_key',
			message: 'A record with this key already exists.',
			status_code: 409,
		})
		expect(JSON.stringify(body)).not.toMatch(/user_account|acme/)
		expect(error.key).toEqual({
			pk: 'USER#bia@acme.com',
			sk: 'PROFILE',
		})
		expect(error).not.toHaveProperty('keyDigest')
		expect(log).toContain('user_account')
		expect(log).toContain("pk: 'USER#bia@acme.com'")
		expect(log).toContain("sk: 'PROFILE'")
		expect(log).not.toContain('key_digest')
	})

	it('answers a cancelled transaction without the engine reasons', () => {
		const error = new DatabaseTransactionConflictError([
			'None',
			'ConditionalCheckFailed',
		])
		const { body, log } = answer(error)

		expect(body).toEqual({
			code: 'database.transaction_conflict',
			message:
				'The operation conflicts with a record that already exists. Nothing was written.',
			status_code: 409,
		})
		expect(JSON.stringify(body)).not.toContain('ConditionalCheckFailed')
		expect(error.reasons).toEqual([
			'None',
			'ConditionalCheckFailed',
		])
		expect(log).toContain('ConditionalCheckFailed')
	})

	it.each([
		[
			'database.invalid_cursor',
			'The cursor is not valid for this list.',
		],
		[
			'database.cursor_sort_mismatch',
			'The cursor was issued for another sort of this list. Restart from the first page.',
		],
		[
			'database.cursor_expired',
			'The cursor points at a record this list no longer holds. Restart from the first page.',
		],
	] as const)(
		'answers %s with a fixed sentence, the reason kept for the log',
		(code, message) => {
			const error = new DatabaseCursorError(
				code,
				'cursor was issued for table "billing_invoice", not "order"',
			)
			const { body, log } = answer(error)

			expect(error).toBeInstanceOf(BadRequestError)
			expect(body).toEqual({
				code,
				message,
				status_code: 400,
			})
			expect(JSON.stringify(body)).not.toMatch(
				/billing_invoice|TableRepository|DynamoRepository/,
			)
			expect(error.detail).toContain('billing_invoice')
			expect(log).toContain('billing_invoice')
		},
	)
})
