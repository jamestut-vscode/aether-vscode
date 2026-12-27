/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../base/common/event.js';
import { IConnectionHub } from '../../../base/parts/ipc/common/ipc.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { RemoteAgentConnectionContext } from '../../../platform/remote/common/remoteAgentEnvironment.js';
import { ConnectedRendererRouter } from '../../node/serverServices.js';

suite('ConnectedRendererRouter', () => {

	const ds = ensureNoDisposablesAreLeakedInTestSuite();

	type Hub = IConnectionHub<RemoteAgentConnectionContext>;

	function client(name: string, connected: boolean, clientId = 'renderer') {
		return { ctx: { remoteAuthority: name, clientId }, isConnected: () => connected };
	}

	async function route(...clients: ReturnType<typeof client>[]): Promise<string> {
		const hub = { connections: clients } as unknown as Hub;
		return (await new ConnectedRendererRouter().routeCall(hub)).ctx.remoteAuthority;
	}

	test('picks the newest connected window', async () => {
		assert.strictEqual(await route(client('a', true), client('b', true), client('c', false), client('d', true, 'other')), 'b');
	});

	test('skips older windows that lost their connection', async () => {
		assert.strictEqual(await route(client('a', false), client('b', true)), 'b');
	});

	test('uses the newest window when none is connected', async () => {
		assert.strictEqual(await route(client('a', false), client('b', false)), 'b');
	});

	test('waits for a window when there is none', async () => {
		const onDidAddConnection = ds.add(new Emitter<never>());
		const connections: ReturnType<typeof client>[] = [];
		const result = new ConnectedRendererRouter().routeCall({ connections, onDidAddConnection: onDidAddConnection.event } as unknown as Hub);
		await Promise.resolve();
		connections.push(client('a', true));
		onDidAddConnection.fire(undefined as never);
		assert.strictEqual((await result).ctx.remoteAuthority, 'a');
	});
});
