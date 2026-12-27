/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableTimeout } from '../../../base/common/async.js';
import { VSBuffer, encodeBase64 } from '../../../base/common/buffer.js';
import { Emitter, Event, PauseableEmitter } from '../../../base/common/event.js';
import { Disposable, MutableDisposable } from '../../../base/common/lifecycle.js';
import { ISocket, SocketCloseEvent, SocketCloseEventType, SocketDiagnostics, SocketDiagnosticsEventType } from '../../../base/parts/ipc/common/ipc.net.js';

export const makeRawSocketHeaders = (path: string, query: string, deubgLabel: string) => {
	// https://tools.ietf.org/html/rfc6455#section-4
	const buffer = new Uint8Array(16);
	for (let i = 0; i < 16; i++) {
		buffer[i] = Math.round(Math.random() * 256);
	}
	const nonce = encodeBase64(VSBuffer.wrap(buffer));

	const headers = [
		`GET ws://localhost${path}?${query}&skipWebSocketFrames=true HTTP/1.1`,
		`Connection: Upgrade`,
		`Upgrade: websocket`,
		`Sec-WebSocket-Key: ${nonce}`
	];

	return headers.join('\r\n') + '\r\n\r\n';
};

/**
 * Changes a request of {@link makeRawSocketHeaders} to use WebSocket frames, and offers to compress them.
 */
export function offerWebSocketCompression(request: VSBuffer): VSBuffer {
	return VSBuffer.fromString(request.toString().replace(
		'&skipWebSocketFrames=true HTTP/1.1\r\n',
		'&skipWebSocketFrames=false HTTP/1.1\r\nSec-WebSocket-Extensions: permessage-deflate\r\n'
	));
}

export const socketRawEndHeaderSequence = VSBuffer.fromString('\r\n\r\n');

/** @param headers The headers of a response to an upgrade request. */
export function isUpgradeAccepted(headers: string): boolean {
	return /^HTTP\/1\.1 101 /.test(headers);
}

export interface RemoteSocketHalf {
	onData: Emitter<VSBuffer>;
	onClose: Emitter<SocketCloseEvent>;
	onEnd: Emitter<void>;
}

/**
 * Longer than any caller waits for a connection. Without a limit, a transport that never answers would stay open.
 */
const CONNECT_TIMEOUT = 30 * 1000;

export abstract class ManagedSocket extends Disposable implements ISocket {
	private readonly pausableDataEmitter = this._register(new PauseableEmitter<VSBuffer>());

	public onData: Event<VSBuffer> = (...args) => {
		if (this.pausableDataEmitter.isPaused) {
			queueMicrotask(() => this.pausableDataEmitter.resume());
		}
		return this.pausableDataEmitter.event(...args);
	};
	private readonly closeEmitter = this._register(new Emitter<SocketCloseEvent>());
	public onClose: Event<SocketCloseEvent> = this.closeEmitter.event;
	private readonly endEmitter = this._register(new Emitter<void>());
	public onEnd: Event<void> = this.endEmitter.event;

	private readonly didDisposeEmitter = this._register(new Emitter<void>());
	public onDidDispose = this.didDisposeEmitter.event;

	private ended = false;
	private closed = false;

	/** The response to the upgrade request so far, only set while waiting for it. */
	private response: VSBuffer | undefined;
	private readonly connectTimeout = this._register(new MutableDisposable());

	protected constructor(
		private readonly debugLabel: string,
		half: RemoteSocketHalf,
	) {
		super();

		this._register(half.onData);
		this._register(half.onData.event(data => this.acceptData(data)));
		this._register(half.onClose).event(e => this.acceptClose(e));
		this._register(half.onEnd).event(() => this.acceptEnd());
	}

	/**
	 * Sends the upgrade request. Should be called immediately after making a ManagedSocket. The socket can be
	 * used right away: what is written goes out behind the request, without waiting for the response. The
	 * response is not passed on as data. If the server refuses the request or never answers, the socket closes
	 * with an error.
	 */
	public connect(path: string, query: string): void {
		// Keep data until the socket consumer is hooked up. The emitter only does that if it has a listener.
		this._register(this.pausableDataEmitter.event(() => { }));
		this.pausableDataEmitter.pause();

		this.response = VSBuffer.alloc(0);
		this.connectTimeout.value = disposableTimeout(() => this.failToConnect('Time limit reached'), CONNECT_TIMEOUT);
		this.write(VSBuffer.fromString(makeRawSocketHeaders(path, query, this.debugLabel)));
	}

	private acceptData(data: VSBuffer): void {
		if (this.closed) {
			return;
		}
		if (!this.response) {
			this.pausableDataEmitter.fire(data);
			return;
		}

		this.response = VSBuffer.concat([this.response, data]);
		const index = this.response.indexOf(socketRawEndHeaderSequence);
		if (index === -1) {
			return;
		}

		const headers = this.response.slice(0, index).toString();
		if (!isUpgradeAccepted(headers)) {
			this.failToConnect(`The server refused the connection: ${headers.split('\r\n', 1)[0]}`);
			return;
		}

		const rest = this.response.slice(index + socketRawEndHeaderSequence.byteLength);
		this.response = undefined;
		this.connectTimeout.clear();
		if (rest.byteLength) {
			this.pausableDataEmitter.fire(rest);
		}
	}

	private acceptEnd(): void {
		if (this.response) {
			this.failToConnect('socket ended');
		} else {
			this.endEmitter.fire();
		}
	}

	private acceptClose(e: SocketCloseEvent): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.connectTimeout.clear();
		if (this.response && !(e?.type === SocketCloseEventType.NodeSocketCloseEvent && e.error)) {
			e = { type: SocketCloseEventType.NodeSocketCloseEvent, hadError: true, error: new Error('socket closed') };
		}
		this.closeEmitter.fire(e);
	}

	private failToConnect(reason: string): void {
		if (!this.closed) {
			this.end();
			this.acceptClose({ type: SocketCloseEventType.NodeSocketCloseEvent, hadError: true, error: new Error(reason) });
		}
	}

	/** Flushes data to the socket. */
	public drain(): Promise<void> {
		return Promise.resolve();
	}

	/** Ends the remote socket. */
	public end(): void {
		this.ended = true;
		this.closeRemote();
	}

	public abstract write(buffer: VSBuffer): void;
	protected abstract closeRemote(): void;

	traceSocketEvent(type: SocketDiagnosticsEventType, data?: VSBuffer | Uint8Array | ArrayBuffer | ArrayBufferView | unknown): void {
		SocketDiagnostics.traceSocketEvent(this, this.debugLabel, type, data);
	}

	override dispose(): void {
		if (!this.ended) {
			this.closeRemote();
		}

		this.didDisposeEmitter.fire();
		super.dispose();
	}
}
