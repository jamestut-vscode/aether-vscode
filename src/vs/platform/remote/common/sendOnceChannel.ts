/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Event } from '../../../base/common/event.js';
import { IChannel, IServerChannel } from '../../../base/parts/ipc/common/ipc.js';

/**
 * @param announced Hashes of contents that the client already has.
 * @param complete Send all contents, also those that the client should have.
 */
type SendOnceRequest = [args: unknown, announced: readonly string[], complete: boolean];

/** The content is the JSON of an entry. It is missing if the client has it. */
type SendOnceEntry = [hash: string, content: string | undefined];

/**
 * The server's side of a command that returns an array of large objects, most of which the client has seen before.
 * The command itself is executed on every call. Only entries that the client does not have yet are sent, and a hash
 * for all others.
 */
export class SendOnceServerChannel<TContext extends object> implements IServerChannel<TContext> {

	/**
	 * @param _known The hashes that each connection knows. Channels can share it.
	 */
	constructor(
		private readonly _channel: IServerChannel<TContext>,
		private readonly _command: string,
		private readonly _known: WeakMap<TContext, Set<string>>,
		private readonly _hash: (content: string) => string,
		private readonly _onWillSend?: (hash: string, content: string) => void
	) { }

	listen<T>(ctx: TContext, event: string, arg?: unknown): Event<T> {
		return this._channel.listen(ctx, event, arg);
	}

	call<T>(ctx: TContext, command: string, arg?: unknown, cancellationToken?: CancellationToken): Promise<T> {
		if (command !== this._command) {
			return this._channel.call(ctx, command, arg, cancellationToken);
		}
		return this._call(ctx, arg as SendOnceRequest, cancellationToken) as Promise<T>;
	}

	private async _call(ctx: TContext, [args, announced, complete]: SendOnceRequest, cancellationToken?: CancellationToken): Promise<SendOnceEntry[]> {
		let known = this._known.get(ctx);
		if (!known) {
			known = new Set();
			this._known.set(ctx, known);
		}
		for (const hash of announced) {
			known.add(hash);
		}

		const entries = await this._channel.call<unknown[]>(ctx, this._command, args, cancellationToken);

		// Nothing may wait from here on, so that a content is always sent before an answer that refers to it
		const result: SendOnceEntry[] = [];
		for (const entry of entries) {
			const content = JSON.stringify(entry);
			const hash = this._hash(content);
			this._onWillSend?.(hash, content);
			result.push([hash, known.has(hash) && !complete ? undefined : content]);
			known.add(hash);
		}
		return result;
	}
}

/**
 * The contents that the client has, and its side of {@link SendOnceServerChannel}.
 */
export class SendOnceClient {

	private readonly _contents = new Map<string, string>();
	private _announced = false;

	/**
	 * @param _loaded Resolves when all contents of earlier connections are added. The first request waits for this.
	 * @param _onDidReceive Called with the hashes of every answer.
	 */
	constructor(
		private readonly _loaded: Promise<void>,
		private readonly _onDidReceive: (command: string, hashes: readonly string[]) => void
	) { }

	add(hash: string, content: string): void {
		this._contents.set(hash, content);
	}

	get(hash: string): string | undefined {
		return this._contents.get(hash);
	}

	wrapChannel(channel: IChannel, command: string): IChannel {
		return {
			call: <T>(name: string, arg?: unknown, cancellationToken?: CancellationToken): Promise<T> => {
				if (name !== command) {
					return channel.call<T>(name, arg, cancellationToken);
				}
				// The server is not told about a cancellation, because later answers can refer to the contents of this one
				const result = this._call(channel, command, arg) as Promise<T>;
				return cancellationToken ? raceCancellationError(result, cancellationToken) : result;
			},
			listen: <T>(event: string, arg?: unknown): Event<T> => channel.listen<T>(event, arg)
		};
	}

	private async _call(channel: IChannel, command: string, args: unknown): Promise<unknown[]> {
		await this._loaded;

		// The server keeps this for the whole connection
		const announced = this._announced ? [] : [...this._contents.keys()];
		this._announced = true;

		const request: SendOnceRequest = [args, announced, false];
		let hashes = this._receive(await channel.call<SendOnceEntry[]>(command, request));
		if (!hashes) {
			// Not expected, but the server can always send everything
			const completeRequest: SendOnceRequest = [args, [], true];
			hashes = this._receive(await channel.call<SendOnceEntry[]>(command, completeRequest));
			if (!hashes) {
				throw new Error(`The answer to '${command}' is incomplete`);
			}
		}
		this._onDidReceive(command, hashes);

		// Every caller gets its own objects
		return hashes.map(hash => JSON.parse(this._contents.get(hash)!));
	}

	/** Returns nothing if a content is missing. */
	private _receive(entries: SendOnceEntry[]): string[] | undefined {
		for (const [hash, content] of entries) {
			if (content !== undefined) {
				this._contents.set(hash, content);
			}
		}
		return entries.every(([hash]) => this._contents.has(hash)) ? entries.map(([hash]) => hash) : undefined;
	}
}
