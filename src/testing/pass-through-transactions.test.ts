import { beforeAll, describe, expect, it } from 'vitest'

import { getCurrentTransaction, onAfterCommit } from '@/transaction.context.js'
import { Transactional } from '@/transactional.js'

import { tryAdvisoryLock } from '@/drizzle/advisory-lock.drizzle.js'
import { passThroughTransactions } from '@/testing/pass-through-transactions.js'

class SignUpUseCase {
	readonly sent: string[] = []

	@Transactional()
	async execute(fails: boolean) {
		onAfterCommit(() => {
			this.sent.push('welcome')
		})
		await this.nested()

		expect(this.sent).toEqual([])
		expect(getCurrentTransaction()).toBeDefined()

		if (fails) {
			throw new Error('refused')
		}
	}

	@Transactional()
	async nested() {
		onAfterCommit(() => {
			this.sent.push('audit')
		})
	}
}

describe('passThroughTransactions', () => {
	beforeAll(passThroughTransactions)

	it('runs a @Transactional() method with no database, its after-commit hooks at the end', async () => {
		const useCase = new SignUpUseCase()

		await useCase.execute(false)

		expect(useCase.sent.sort()).toEqual([
			'audit',
			'welcome',
		])
	})

	it('drops the hooks when the method throws, as a rollback does', async () => {
		const useCase = new SignUpUseCase()

		await expect(useCase.execute(true)).rejects.toThrow('refused')

		expect(useCase.sent).toEqual([])
	})

	it('answers an advisory lock as free: nobody else runs in a unit case', async () => {
		class CloseMonthUseCase {
			@Transactional()
			execute() {
				return tryAdvisoryLock('close-month')
			}
		}

		await expect(new CloseMonthUseCase().execute()).resolves.toBe(true)
	})
})
