import { describe, expect, it } from 'vitest'

import { RESERVED_ID_PREFIXES, refuseIdDeclarations } from '@/id.js'
import * as root from '@/index.js'

describe('RESERVED_ID_PREFIXES', () => {
	it('holds the prefixes the libraries own, each with its table and library', () => {
		expect(RESERVED_ID_PREFIXES).toEqual({
			idk: {
				library: '@turystack/nestjs-idempotency',
				table: 'idempotency_record',
			},
			npd: {
				library: '@turystack/nestjs-notifications',
				table: 'notification_push_device',
			},
			ntd: {
				library: '@turystack/nestjs-notifications',
				table: 'notification_delivery',
			},
			ntf: {
				library: '@turystack/nestjs-notifications',
				table: 'notification',
			},
			ntp: {
				library: '@turystack/nestjs-notifications',
				table: 'notification_preference',
			},
			obx: {
				library: '@turystack/nestjs-events',
				table: 'outbox_event',
			},
			tre: {
				library: '@turystack/nestjs-testing',
				table: 'test_run_entry',
			},
		})
	})

	it('is exported from the root, beside the id helpers', () => {
		expect(root.RESERVED_ID_PREFIXES).toBe(RESERVED_ID_PREFIXES)

		const made = root.generateId('inv')

		expect(root.isId(made, 'inv')).toBe(true)
		expect(root.idPrefixOf(made)).toBe('inv')
		expect(root.idTimestamp(made)).toBeInstanceOf(Date)
	})
})

describe('refuseIdDeclarations', () => {
	it('accepts one owner per prefix and references to owned or reserved prefixes', () => {
		expect(() =>
			refuseIdDeclarations([
				{
					column: 'invoice_id',
					prefix: 'inv',
					role: 'own',
					table: 'billing_invoice',
				},
				{
					column: 'organization_id',
					prefix: 'org',
					role: 'ref',
					table: 'billing_invoice',
				},
				{
					column: 'organization_id',
					prefix: 'org',
					role: 'own',
					table: 'iam_organization',
				},
				{
					column: 'outbox_event_id',
					prefix: 'obx',
					role: 'ref',
					table: 'billing_invoice',
				},
			]),
		).not.toThrow()
	})

	it('accepts a reference declared before the table that owns it', () => {
		expect(() =>
			refuseIdDeclarations([
				{
					column: 'user_id',
					prefix: 'usr',
					role: 'ref',
					table: 'iam_membership',
				},
				{
					column: 'user_id',
					prefix: 'usr',
					role: 'own',
					table: 'iam_user',
				},
			]),
		).not.toThrow()
	})

	it('refuses a malformed prefix, on an own id or a reference', () => {
		for (const role of [
			'own',
			'ref',
		] as const) {
			expect(() =>
				refuseIdDeclarations([
					{
						column: 'x_id',
						prefix: 'X1',
						role,
						table: 'x',
					},
				]),
			).toThrow('[id] prefix "X1" is not 2 to 4 lowercase ASCII letters')
		}
	})

	it('lets two references share a prefix — many tables point at one', () => {
		expect(() =>
			refuseIdDeclarations([
				{
					column: 'user_id',
					prefix: 'usr',
					role: 'own',
					table: 'iam_user',
				},
				{
					column: 'user_id',
					prefix: 'usr',
					role: 'ref',
					table: 'iam_session',
				},
				{
					column: 'user_id',
					prefix: 'usr',
					role: 'ref',
					table: 'iam_membership',
				},
			]),
		).not.toThrow()
	})
})
