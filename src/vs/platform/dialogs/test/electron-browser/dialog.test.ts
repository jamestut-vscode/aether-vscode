/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IOSProperties } from '../../../native/common/native.js';
import product from '../../../product/common/product.js';
import { IProductService } from '../../../product/common/productService.js';
import { createNativeAboutDialogDetails } from '../../electron-browser/dialog.js';

suite('Dialog', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const osProperties: IOSProperties = {
		type: 'Test OS',
		release: '1.0',
		arch: 'test-arch',
		platform: 'test',
		cpus: []
	};

	test('shows the IPC version and no Copilot versions', () => {
		const productService: IProductService = {
			_serviceBrand: undefined,
			...product,
			ipcVersion: 'test-ipc',
			copilotVersions: { runtime: '1.0.84', sdk: '0.1.23' }
		};
		const { details, detailsToCopy } = createNativeAboutDialogDetails(productService, osProperties);
		const names = (value: string) => value.split('\n').map(line => line.split(':')[0]);

		const expected = ['Version', 'IPC Version', 'Commit', 'Date', 'Electron', 'ElectronBuildId', 'Chromium', 'Node.js', 'V8', 'OS'];
		assert.deepStrictEqual([names(details), names(detailsToCopy)], [expected, expected]);
		assert.ok(details.includes('IPC Version: test-ipc\n'));
	});
});
