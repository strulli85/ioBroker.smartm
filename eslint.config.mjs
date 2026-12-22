// eslint configuration file for the plain JavaScript files of this adapter
import js from '@eslint/js';
import globals from 'globals';
import prettierRecommended from 'eslint-plugin-prettier/recommended';

// The rules below are those of @iobroker/eslint-config that apply to plain JavaScript.
// The package itself is not used, because it needs the TypeScript, React, JSDoc and import plugins,
// which this adapter doesn't use and which block updates of ESLint and TypeScript.
export default [
	js.configs.recommended,
	prettierRecommended,
	{
		files: ['**/*.js'],
		languageOptions: {
			sourceType: 'commonjs',
			globals: globals.node,
		},
		rules: {
			curly: 'error',
			'no-array-constructor': 'error',
			'no-else-return': 'error',
			'no-unused-vars': ['error', { ignoreRestSiblings: true, argsIgnorePattern: '^_', caughtErrors: 'all' }],
			'no-var': 'error',
			'prefer-const': 'error',
			'prefer-rest-params': 'error',
			'prefer-spread': 'error',
			'prefer-template': 'error',
		},
	},
	{
		// specify files to exclude from linting here
		ignores: [
			'.dev-server/',
			'.vscode/',
			'*.test.js',
			'test/**/*.js',
			'*.config.mjs',
			'build',
			'dist',
			'admin/words.js',
			'admin/admin.d.ts',
			'admin/blockly.js',
			'**/adapter-config.d.ts',
			'widgets/**/*.js'
		],
	},
];