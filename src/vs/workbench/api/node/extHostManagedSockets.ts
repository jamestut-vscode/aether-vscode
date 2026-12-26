/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { VSBuffer } from '../../../base/common/buffer.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { SocketCloseEventType } from '../../../base/parts/ipc/common/ipc.net.js';
import { encodeWebSocketFrame, WebSocketOpcode } from '../../../base/parts/ipc/common/webSocketFraming.js';
import { WebSocketNodeSocket } from '../../../base/parts/ipc/node/ipc.net.js';
import { isUpgradeAccepted, offerWebSocketCompression, RemoteSocketHalf, socketRawEndHeaderSequence } from '../../../platform/remote/common/managedSocket.js';
import { ExtHostManagedSockets } from '../common/extHostManagedSockets.js';
import { ExtHostManagedSocket } from './extHostTunnelService.js';

export class NodeExtHostManagedSockets extends ExtHostManagedSockets {
	protected override _wrapConnection(connection: vscode.ManagedMessagePassing): vscode.ManagedMessagePassing {
		return new CompressedMessagePassing(connection);
	}
}

/**
 * Exchanges WebSocket frames with the server, compressed if the server accepts it. The window still
 * sends its upgrade request and receives the response, but only sees the plain data after that. What it
 * sends before the response arrives is not compressed, because the answer of the server is not known yet.
 *
 * Not for tunnels, because the server pipes their raw sockets.
 */
class CompressedMessagePassing extends Disposable implements vscode.ManagedMessagePassing {

	private readonly _onDidReceiveMessage = this._register(new Emitter<Uint8Array>());
	readonly onDidReceiveMessage = this._onDidReceiveMessage.event;
	private readonly _onDidClose = this._register(new Emitter<Error | undefined>());
	readonly onDidClose = this._onDidClose.event;
	private readonly _onDidEnd = this._register(new Emitter<void>());
	readonly onDidEnd = this._onDidEnd.event;

	private readonly _half: RemoteSocketHalf = {
		onData: this._register(new Emitter()),
		onClose: this._register(new Emitter()),
		onEnd: this._register(new Emitter()),
	};

	private _didSendRequest = false;
	/** The response to the upgrade request so far, `undefined` once it is complete. */
	private _response: VSBuffer | undefined = VSBuffer.alloc(0);
	/** Not set if the server refused the upgrade. The data is then passed on as it is. */
	private _webSocket: WebSocketNodeSocket<ExtHostManagedSocket> | undefined;
	/** The transport cannot take any more data. */
	private _isTransportEnded = false;
	/** The transport was ended by this side or has closed. */
	private _isTransportClosed = false;

	constructor(private readonly _transport: vscode.ManagedMessagePassing) {
		super();
		this._register(_transport.onDidReceiveMessage(data => this._acceptData(VSBuffer.wrap(data))));
		this._register(_transport.onDidEnd(() => {
			this._isTransportEnded = true;
			if (this._webSocket) {
				this._half.onEnd.fire();
			} else {
				this._acceptEnd();
			}
		}));
		this._register(_transport.onDidClose(error => {
			this._isTransportEnded = true;
			this._isTransportClosed = true;
			if (this._webSocket) {
				this._half.onClose.fire({ type: SocketCloseEventType.NodeSocketCloseEvent, hadError: !!error, error });
			} else {
				this._acceptClose(error);
			}
		}));
	}

	private _acceptData(data: VSBuffer): void {
		if (this._webSocket) {
			this._half.onData.fire(data);
			return;
		}
		if (!this._response) {
			this._onDidReceiveMessage.fire(data.buffer);
			return;
		}

		const passedOn = this._response.byteLength;
		const response = VSBuffer.concat([this._response, data]);
		const index = response.indexOf(socketRawEndHeaderSequence);
		if (index === -1) {
			this._response = response;
			this._onDidReceiveMessage.fire(data.buffer);
			return;
		}

		this._response = undefined;
		const headers = response.slice(0, index).toString();
		if (!isUpgradeAccepted(headers)) {
			this._onDidReceiveMessage.fire(data.buffer);
			return;
		}

		this._webSocket = this._createWebSocket(/^Sec-WebSocket-Extensions:.*\bpermessage-deflate\b/im.test(headers));
		const end = index + socketRawEndHeaderSequence.byteLength;
		this._onDidReceiveMessage.fire(response.slice(passedOn, end).buffer);
		if (end < response.byteLength) {
			this._half.onData.fire(response.slice(end));
		}
	}

	private _createWebSocket(permessageDeflate: boolean): WebSocketNodeSocket<ExtHostManagedSocket> {
		const socket = new ExtHostManagedSocket({
			onDidReceiveMessage: this._transport.onDidReceiveMessage,
			onDidClose: this._transport.onDidClose,
			onDidEnd: this._transport.onDidEnd,
			send: data => this._sendToTransport(data),
			end: () => this._endTransport(),
			drain: async () => this._transport.drain?.(),
		}, 'extHost-managed-socket', this._half);
		// Not registered, because it has to outlive this object until all data is sent
		const webSocket = new WebSocketNodeSocket(socket, permessageDeflate, null, false);
		this._register(webSocket.onData(data => this._onDidReceiveMessage.fire(data.buffer)));
		this._register(webSocket.onEnd(() => this._acceptEnd()));
		this._register(webSocket.onClose(e => this._acceptClose(e?.type === SocketCloseEventType.NodeSocketCloseEvent ? e.error : undefined)));
		return webSocket;
	}

	private _acceptEnd(): void {
		this._onDidEnd.fire();
		this.dispose();
	}

	private _acceptClose(error: Error | undefined): void {
		this._onDidClose.fire(error);
		this.dispose();
	}

	private _sendToTransport(data: Uint8Array): void {
		if (!this._isTransportEnded) {
			this._transport.send(data);
		}
	}

	private _endTransport(): void {
		if (!this._isTransportClosed) {
			this._isTransportEnded = true;
			this._isTransportClosed = true;
			this._transport.end();
		}
	}

	send(data: Uint8Array): void {
		if (this._webSocket) {
			this._webSocket.write(VSBuffer.wrap(data));
		} else if (!this._didSendRequest) {
			this._didSendRequest = true;
			this._sendToTransport(offerWebSocketCompression(VSBuffer.wrap(data)).buffer);
		} else if (this._response) {
			this._sendToTransport(encodeWebSocketFrame(VSBuffer.wrap(data), { opcode: WebSocketOpcode.Binary }).buffer);
		} else {
			this._sendToTransport(data);
		}
	}

	end(): void {
		this.dispose();
	}

	async drain(): Promise<void> {
		await (this._webSocket ?? this._transport).drain?.();
	}

	override dispose(): void {
		super.dispose();
		if (this._webSocket) {
			// Sends all outstanding data before it ends the transport
			this._webSocket.dispose();
		} else {
			this._endTransport();
		}
	}
}
