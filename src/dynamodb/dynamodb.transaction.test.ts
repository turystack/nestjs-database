import { describe, expect, it, vi } from 'vitest'

import {
	type DynamoHandle,
	dynamoTransaction,
} from '@/dynamodb/dynamodb.transaction.js'

function connectionThatRejects(error: Error) {
	return {
		client: {
			send: vi.fn().mockRejectedValue(error),
		},
		sdk: {
			TransactWriteCommand: class {
				constructor(readonly input: Record<string, unknown>) {}
			},
		},
		tablePrefix: '',
	}
}

const writeOnce = (connection: unknown) =>
	dynamoTransaction.run(connection, async (handle) => {
		;(handle as DynamoHandle).enqueue?.({
			Put: {},
		})
	})

describe('dynamoTransaction', () => {
	it.each([
		[
			'an error that is not a cancellation',
			Object.assign(new Error('throttled'), {
				name: 'ThrottlingException',
			}),
		],
		[
			'a cancellation for another cause',
			Object.assign(new Error('cancelled'), {
				CancellationReasons: [
					{
						Code: 'None',
					},
					{
						Code: 'TransactionConflict',
					},
				],
				name: 'TransactionCanceledException',
			}),
		],
		[
			'a cancellation that gives no reason',
			Object.assign(new Error('cancelled'), {
				name: 'TransactionCanceledException',
			}),
		],
	])('passes %s through untouched', async (_case, error) => {
		await expect(writeOnce(connectionThatRejects(error))).rejects.toBe(error)
	})
})
