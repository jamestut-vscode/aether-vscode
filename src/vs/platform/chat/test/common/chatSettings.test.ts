/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { isAgentsWindowEnabled } from '../../common/chatSettings.js';

suite('ChatSettings', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('the Agents window is never enabled', () => {
		assert.strictEqual(isAgentsWindowEnabled(), false);
	});
});
