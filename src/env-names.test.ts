import { describeEnvNamesInDocs } from '@turystack/nestjs-config/testing'

describeEnvNamesInDocs({
	notEnv: [
		'DATABASE_SERVICE',
		'ECONNRESET',
		'ENOTFOUND',
		'I18N_EXTENSION_SQL',
		'I18N_FIELD',
		'I18N_REFERENCE_KEY',
		'I18N_REVISION_COLUMN',
		'ID_SQL_TYPE',
		'IS_TEST_COLUMN',
		'MAX_TOKENS',
		'RESERVED_ID_PREFIXES',
		'SET',
		'SQL',
	],
	testFileUrl: import.meta.url,
})
