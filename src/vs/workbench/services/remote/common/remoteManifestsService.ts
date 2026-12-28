/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { hashAsync, StringSHA1 } from '../../../../base/common/hash.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { dirname, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { SendOnceClient } from '../../../../platform/remote/common/sendOnceChannel.js';
import { IWorkbenchEnvironmentService } from '../../environment/common/environmentService.js';

export const IRemoteManifestsService = createDecorator<IRemoteManifestsService>('remoteManifestsService');

/**
 * Keeps the extension manifests of the remote, so that the server only sends those that this window and earlier ones
 * have not received yet. The server still decides on every request which extensions there are and what they contain.
 */
export interface IRemoteManifestsService {
	readonly _serviceBrand: undefined;

	/**
	 * Wraps a channel of the remote. Its `command` has to return an array of manifests, and the server has to use a
	 * `SendOnceServerChannel` for it.
	 */
	wrapChannel(channel: IChannel, command: string): IChannel;

	/**
	 * The JSON of the manifests in the last answer to a wrapped command, by their hashes.
	 */
	getLastManifests(command: string): ReadonlyMap<string, string>;
}

const DAY = 24 * 60 * 60 * 1000;

export class RemoteManifestsService extends Disposable implements IRemoteManifestsService {

	declare readonly _serviceBrand: undefined;

	private static readonly SAVE_DELAY = 10 * 1000;
	/** An unchanged file is written again after this time, which shows that it is still in use. */
	private static readonly REFRESH_AFTER = 7 * DAY;
	/** Files of other remotes that were not written for this time are deleted. */
	private static readonly DELETE_AFTER = 90 * DAY;

	/** Has the JSON of one manifest per line. The hashes are computed when it is read, so a damaged line is just never used. */
	private readonly _file: URI | undefined;
	private _saved: { readonly hashes: ReadonlySet<string>; readonly time: number } | undefined;

	/** What this window has received or been referred to. */
	private readonly _used = new Set<string>();
	private readonly _lastAnswers = new Map<string, readonly string[]>();
	private readonly _client: SendOnceClient;
	private readonly _saveScheduler = this._register(new RunOnceScheduler(() => this._save(), RemoteManifestsService.SAVE_DELAY));

	constructor(
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IFileService private readonly _fileService: IFileService,
		@ILogService private readonly _logService: ILogService
	) {
		super();
		if (environmentService.remoteAuthority && environmentService.cacheHome.scheme === Schemas.file) {
			const authorityHash = new StringSHA1(); // an authority can be too long for a file name
			authorityHash.update(environmentService.remoteAuthority);
			this._file = joinPath(environmentService.cacheHome, 'CachedRemoteManifests', authorityHash.digest());
		}
		this._client = new SendOnceClient(this._load(), (command, hashes) => {
			this._lastAnswers.set(command, hashes);
			hashes.forEach(hash => this._used.add(hash));
			if (this._file) {
				this._saveScheduler.schedule();
			}
		});
	}

	wrapChannel(channel: IChannel, command: string): IChannel {
		return this._client.wrapChannel(channel, command);
	}

	getLastManifests(command: string): ReadonlyMap<string, string> {
		return new Map(this._lastAnswers.get(command)?.map(hash => [hash, this._client.get(hash)!]));
	}

	private async _load(): Promise<void> {
		if (!this._file) {
			return;
		}
		try {
			const { value, mtime } = await this._fileService.readFile(this._file);
			const contents = value.toString().split('\n');
			const hashes = await Promise.all(contents.map(content => hashAsync(content)));
			hashes.forEach((hash, i) => this._client.add(hash, contents[i]));
			this._saved = { hashes: new Set(hashes), time: mtime };
		} catch (error) {
			this._logService.trace('No cached manifests of the remote extensions', error);
		}
	}

	private async _save(): Promise<void> {
		const file = this._file!;
		const hashes = new Set(this._used);
		if (this._saved && Date.now() - this._saved.time < RemoteManifestsService.REFRESH_AFTER
			&& this._saved.hashes.size === hashes.size && [...hashes].every(hash => this._saved!.hashes.has(hash))) {
			return;
		}
		try {
			const content = [...hashes].map(hash => this._client.get(hash)).join('\n');
			await this._fileService.writeFile(file, VSBuffer.fromString(content), { atomic: { postfix: '.tmp' } });
			this._saved = { hashes, time: Date.now() };

			const folder = await this._fileService.resolve(dirname(file), { resolveMetadata: true });
			for (const { resource, mtime } of folder.children ?? []) {
				if (Date.now() - mtime > RemoteManifestsService.DELETE_AFTER) {
					await this._fileService.del(resource);
				}
			}
		} catch (error) {
			this._logService.warn('Could not cache the manifests of the remote extensions', error);
		}
	}
}

registerSingleton(IRemoteManifestsService, RemoteManifestsService, InstantiationType.Delayed);
