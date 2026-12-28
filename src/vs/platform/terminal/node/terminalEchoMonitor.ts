/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createRequire } from 'module';
import type { IPty } from 'node-pty';
import { RunOnceScheduler } from '../../../base/common/async.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import type { ITerminalEcho } from '../common/terminal.js';

interface IPtyInputModule {
	inputState(fd: number): { unread: number; noEcho: boolean };
}

// The build adds this native module to the servers. Without it there is no local echo.
let ptyInput: IPtyInputModule | undefined;
try {
	ptyInput = createRequire(import.meta.url)('aether-pty-input');
} catch {
	// Expected in the app and on Windows
}

/** What node-pty has on macOS and Linux, but not in its typings */
interface IUnixPty extends IPty {
	readonly fd: number;
	readonly _socket: { readonly destroyed: boolean };
	readonly _writeStream: { readonly _writeQueue: readonly unknown[] };
}

const enum Constants {
	/** A program that prints nothing for this long after it has read a key does not echo it. */
	SettleDelay = 20,
	/** The longest time between two polls, for a program that does not read its input. */
	MaxPollDelay = 50
}

/**
 * Finds out which keys the program in a terminal has read, for local echo in the client. It polls
 * only while a key is unread.
 */
export class TerminalEchoMonitor extends Disposable {

	private _writtenBytes = 0;
	/** The keys that are not known to be read, with the number of bytes up to and including each. */
	private _unreadKeys: { key: number; end: number }[] = [];
	private _lastWriteTime = 0;
	private _lastReadKey = 0;
	private _isOutputExpected = false;

	private readonly _pollScheduler = this._register(new RunOnceScheduler(() => this._poll(), 1));
	// Output that arrived in the meantime is handled between a timer and setImmediate
	private readonly _settleScheduler = this._register(new RunOnceScheduler(() => setImmediate(() => this._settle()), Constants.SettleDelay));

	private readonly _onShouldFlush = this._register(new Emitter<void>());
	/** Fires when output that is held back should be sent, because it can be the echo of a key. */
	readonly onShouldFlush = this._onShouldFlush.event;
	private readonly _onDidSettle = this._register(new Emitter<ITerminalEcho>());
	/** Fires when all output that belongs to the last key has been sent. */
	readonly onDidSettle = this._onDidSettle.event;

	/**
	 * Before node-pty knows that it has written everything, bytes can be neither unread nor read.
	 * The echo of a key can arrive earlier than that, and then has to wait for the next poll.
	 */
	private get _isWritten(): boolean { return this._pty._writeStream._writeQueue.length === 0; }

	static create(pty: IPty): TerminalEchoMonitor | undefined {
		return ptyInput ? new TerminalEchoMonitor(pty as IUnixPty, ptyInput) : undefined;
	}

	private constructor(
		private readonly _pty: IUnixPty,
		private readonly _ptyInput: IPtyInputModule
	) {
		super();
	}

	/** Call after everything that is written to the terminal. Only input of the user has a key. */
	handleInput(byteLength: number, key: number | undefined): void {
		this._writtenBytes += byteLength;
		if (key !== undefined) {
			this._unreadKeys.push({ key, end: this._writtenBytes });
			this._lastWriteTime = performance.now();
			this._pollScheduler.schedule(1);
		}
	}

	/** Call after output was handed to the code that sends it. */
	handleOutput(): void {
		if (this._unreadKeys.length) {
			this.getEcho();
			this._pollScheduler.schedule(1);
		}
		if (this._isOutputExpected && this._isWritten) {
			this._isOutputExpected = false;
			this._onShouldFlush.fire();
		}
	}

	/** Forgets all keys, for a new client that counts from the start again. */
	reset(): void {
		this._unreadKeys = [];
		this._lastReadKey = 0;
		this._isOutputExpected = false;
		this._pollScheduler.cancel();
		this._settleScheduler.cancel();
	}

	/** Asks the terminal for its state now. */
	getEcho(): ITerminalEcho | undefined {
		// The system gives the number of a closed file descriptor to other files
		if (this._store.isDisposed || this._pty._socket.destroyed) {
			return undefined;
		}
		let state: { unread: number; noEcho: boolean };
		try {
			state = this._ptyInput.inputState(this._pty.fd);
		} catch {
			return undefined;
		}
		if (this._isWritten) {
			const readBytes = this._writtenBytes - state.unread;
			while (this._unreadKeys.length && this._unreadKeys[0].end <= readBytes) {
				this._lastReadKey = this._unreadKeys.shift()!.key;
				this._isOutputExpected = true;
				this._settleScheduler.schedule();
			}
		}
		return { key: this._lastReadKey, noEcho: state.noEcho };
	}

	private _poll(): void {
		if (!this.getEcho()) {
			return;
		}
		if (this._isOutputExpected && this._isWritten) {
			this._onShouldFlush.fire();
		}
		if (this._unreadKeys.length) {
			const waited = performance.now() - this._lastWriteTime;
			this._pollScheduler.schedule(Math.min(Math.max(1, waited / 20), Constants.MaxPollDelay));
		}
	}

	private _settle(): void {
		this._onShouldFlush.fire();
		const echo = this.getEcho();
		// When another key was read in the meantime, both settle together
		if (echo && !this._settleScheduler.isScheduled()) {
			this._onDidSettle.fire({ ...echo, settled: true });
		}
	}
}
