/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ExtensionIdentifier, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { IExtensionHostInitData } from './extensionHostProtocol.js';

/** What is different from the manifest at a path. Without a value, the manifest has something there that the extension does not have. */
type Change = [path: string[], value?: unknown];

/**
 * Stands for an extension in init data. The rest of the extension is in a manifest that the other side can get by its hash.
 */
interface IExtensionReference {
	/** Extensions always have this, which tells them apart from references. */
	readonly identifier?: undefined;
	readonly manifestHash: string;
	readonly changes: readonly Change[];
}

/**
 * Replaces extensions by references to manifests.
 *
 * @param manifests The JSON of the manifests by their hashes.
 */
export function withExtensionReferences(initData: IExtensionHostInitData, manifests: ReadonlyMap<string, string>): object {
	const manifestsById = new Map<string, { hash: string; manifest: Record<string, unknown> }>();
	for (const [hash, content] of manifests) {
		const manifest = JSON.parse(content);
		manifestsById.set(ExtensionIdentifier.toKey(manifest.identifier), { hash, manifest });
	}

	const allExtensions = initData.extensions.allExtensions.map((extension): IExtensionDescription | IExtensionReference => {
		const match = manifestsById.get(ExtensionIdentifier.toKey(extension.identifier));
		return match ? createReference(extension, match.hash, match.manifest) : extension;
	});
	return { ...initData, extensions: { ...initData.extensions, allExtensions } };
}

function createReference(extension: IExtensionDescription, manifestHash: string, manifest: Record<string, unknown>): IExtensionReference {
	const changes: Change[] = [];
	// Compare what would be sent, which does not have undefined properties or classes
	collectChanges(manifest, JSON.parse(JSON.stringify(extension)), [], changes);
	return { manifestHash, changes };
}

/**
 * Both values come from JSON. This goes into all objects, because the window adds small things deep inside of large
 * contributions, such as the attributes that all debug configurations have.
 */
function collectChanges(from: unknown, to: unknown, path: string[], changes: Change[]): void {
	if (!isObject(from) || !isObject(to) || Array.isArray(from) !== Array.isArray(to) || (Array.isArray(from) && from.length !== to.length)) {
		if (JSON.stringify(from) !== JSON.stringify(to)) {
			changes.push([path, to]);
		}
		return;
	}
	for (const key of Object.keys(to)) {
		if (Object.hasOwn(from, key)) {
			collectChanges(from[key], to[key], [...path, key], changes);
		} else {
			changes.push([[...path, key], to[key]]);
		}
	}
	for (const key of Object.keys(from)) {
		if (!Object.hasOwn(to, key)) {
			changes.push([[...path, key]]);
		}
	}
}

function applyChanges(extension: Record<string, unknown>, changes: readonly Change[]): void {
	for (const change of changes) {
		const path = change[0];
		const key = path[path.length - 1];
		const parent = path.slice(0, -1).reduce((value, key) => value[key] as Record<string, unknown>, extension);
		if (change.length === 1) {
			delete parent[key];
		} else {
			parent[key] = change[1];
		}
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

/**
 * Puts the extensions back that {@link withExtensionReferences} has replaced.
 *
 * @param getManifests Gets the JSON of manifests by their hashes, as far as they are available.
 * @returns Whether the init data is complete now. If not, it must not be used.
 */
export async function resolveExtensionReferences(initData: IExtensionHostInitData, getManifests: (hashes: string[]) => Promise<Record<string, string>>): Promise<boolean> {
	const allExtensions = initData.extensions.allExtensions as (IExtensionDescription | IExtensionReference)[];
	const hashes = allExtensions.filter(isReference).map(reference => reference.manifestHash);
	if (hashes.length === 0) {
		return true;
	}
	const manifests = await getManifests(hashes);
	for (let i = 0; i < allExtensions.length; i++) {
		const entry = allExtensions[i];
		if (!isReference(entry)) {
			continue;
		}
		const content = manifests[entry.manifestHash];
		if (content === undefined) {
			return false;
		}
		const extension = JSON.parse(content);
		applyChanges(extension, entry.changes);
		allExtensions[i] = extension;
	}
	return true;
}

function isReference(entry: IExtensionDescription | IExtensionReference): entry is IExtensionReference {
	return !entry.identifier;
}
