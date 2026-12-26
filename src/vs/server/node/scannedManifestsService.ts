/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { createDecorator } from '../../platform/instantiation/common/instantiation.js';

export const IScannedManifestsService = createDecorator<IScannedManifestsService>('scannedManifestsService');

/**
 * Keeps the manifests that windows got from their last scans of the extensions. Windows start their extension host with
 * references to them, so that they do not have to send them back.
 */
export interface IScannedManifestsService {
	readonly _serviceBrand: undefined;

	/** @param content The JSON of the manifest. */
	add(hash: string, content: string): void;

	/** Returns the manifests that are still available. */
	get(hashes: readonly string[]): Record<string, string>;
}

export class ScannedManifestsService implements IScannedManifestsService {

	declare readonly _serviceBrand: undefined;

	/** The length of all manifests together. Those of one window usually have 1 to 5 million characters. */
	private static readonly MAX_LENGTH = 32 * 1024 * 1024;

	/** The manifests that were used last are at the end. */
	private readonly _contents = new Map<string, string>();
	private _length = 0;

	add(hash: string, content: string): void {
		if (!this._contents.delete(hash)) {
			this._length += content.length;
		}
		this._contents.set(hash, content);
		for (const [oldHash, oldContent] of this._contents) {
			if (this._length <= ScannedManifestsService.MAX_LENGTH) {
				break;
			}
			this._contents.delete(oldHash);
			this._length -= oldContent.length;
		}
	}

	get(hashes: readonly string[]): Record<string, string> {
		const result: Record<string, string> = {};
		for (const hash of hashes) {
			const content = this._contents.get(hash);
			if (content !== undefined) {
				this.add(hash, content);
				result[hash] = content;
			}
		}
		return result;
	}
}
