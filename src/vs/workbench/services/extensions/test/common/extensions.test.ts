/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ExtensionIdentifier, IExtensionDescription, TargetPlatform } from '../../../../../platform/extensions/common/extensions.js';
import { ApiProposalName } from '../../../../../platform/extensions/common/extensionsApiProposals.js';
import { checkProposedApiEnabled, isProposedApiEnabled } from '../../common/extensions.js';

suite('Proposed API checks', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	function desc(id: string, enabledApiProposals: ApiProposalName[] | undefined): IExtensionDescription {
		return {
			name: id,
			publisher: 'test',
			version: '0.0.0',
			engines: { vscode: '^1.0.0' },
			identifier: new ExtensionIdentifier(id),
			extensionLocation: URI.parse('nothing://nowhere'),
			isBuiltin: false,
			isUnderDevelopment: false,
			isUserBuiltin: false,
			activationEvents: ['*'],
			main: 'index.js',
			targetPlatform: TargetPlatform.UNDEFINED,
			extensionDependencies: [],
			enabledApiProposals,
			preRelease: false,
		};
	}

	test('enables every proposal, declared or not', () => {
		assert.deepStrictEqual(
			{
				declared: isProposedApiEnabled(desc('test.declared', ['fileSearchProvider']), 'fileSearchProvider'),
				missing: isProposedApiEnabled(desc('test.missing', ['textSearchProvider']), 'fileSearchProvider'),
				empty: isProposedApiEnabled(desc('test.empty', []), 'fileSearchProvider'),
				undefined: isProposedApiEnabled(desc('test.undefined', undefined), 'fileSearchProvider'),
			},
			{
				declared: true,
				missing: true,
				empty: true,
				undefined: true,
			}
		);
	});

	test('checking a proposal succeeds, declared or not', () => {
		for (const declared of [['fileSearchProvider'], ['textSearchProvider'], [], undefined] satisfies (ApiProposalName[] | undefined)[]) {
			assert.doesNotThrow(() => checkProposedApiEnabled(desc('test.ext', declared), 'fileSearchProvider'));
		}
	});
});
