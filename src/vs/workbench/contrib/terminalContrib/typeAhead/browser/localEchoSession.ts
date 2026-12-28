/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IMarker, Terminal } from '@xterm/xterm';
import { Emitter } from '../../../../../base/common/event.js';
import { Disposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import type { ITerminalEcho } from '../../../../../platform/terminal/common/terminal.js';
import type { IXtermCore } from '../../../terminal/browser/xterm-private.js';
import type { ITerminalInputEvent } from '../../../terminal/common/terminal.js';
import { cellPosition, cursorPosition, rowBeforeCursor, type ILocalEchoRow, type ILocalEchoText } from './localEchoLine.js';

const enum KeyKind {
	Character,
	Backspace,
	Enter,
	/** Not predicted. Keys after it wait until the server has settled. */
	Other
}

interface IKey {
	readonly id: number;
	readonly kind: KeyKind;
	readonly chars: string;
	readonly width: number;
}

/** The cursor before the output of a message */
interface INote extends ILocalEchoRow {
	readonly marker: IMarker;
}

/**
 * The keys that wait for a reply of the server, and whether they are drawn. Replies are compared
 * with the screen, never with the bytes of the output.
 */
export class LocalEchoSession extends Disposable {

	private _keys: IKey[] = [];
	/** Goes off when a program does not echo a key, and on when it does. */
	private _isOn = true;
	private _noEcho = false;
	/** Whether the server sends what is needed for local echo */
	private _isSupported = false;
	/** From each message since the first waiting key was read, as a program can print the line in parts */
	private _notes: INote[] = [];
	private _isComparing = false;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	/** True while output is parsed that was not compared yet, or only a part of the reply is there. */
	get isComparing(): boolean { return this._isComparing || this._notes.length > 0; }

	constructor(private readonly _terminal: Terminal) {
		super();
		this._register(this._terminal.buffer.onBufferChange(() => this.hold()));
		this._register(toDisposable(() => this._clearNotes()));
	}

	/** What to draw at the cursor. */
	getText(): ILocalEchoText | undefined {
		if (!this._isOn) {
			return undefined;
		}
		const text = toText(this._keys, rowBeforeCursor(this._terminal));
		return text.erased || text.characters.length ? text : undefined;
	}

	/** For a new process. */
	reset(): void {
		this._clearNotes();
		this._keys = [];
		this._isOn = true;
		this._noEcho = false;
		this._isSupported = false;
		this._onDidChange.fire();
	}

	/** Stops predicting until the server has replied to all keys up to now. */
	hold(): void {
		this._clearNotes();
		if (this._keys.length) {
			this._keys = [{ id: this._keys[this._keys.length - 1].id, kind: KeyKind.Other, chars: '', width: 0 }];
			this._onDidChange.fire();
		}
	}

	handleInput(e: ITerminalInputEvent): void {
		if (!this._isSupported) {
			return;
		}
		const key = this._toKey(e);
		if (key.kind === KeyKind.Other && this._keys[this._keys.length - 1]?.kind === KeyKind.Other) {
			this._keys.pop();
		}
		this._keys.push(key);
		this._onDidChange.fire();
	}

	private _toKey(e: ITerminalInputEvent): IKey {
		let kind = KeyKind.Other;
		let width = 0;
		if (e.isTyped && !this._noEcho && this._terminal.buffer.active.type === 'normal') {
			if (e.data === '\r') {
				kind = KeyKind.Enter;
			} else if (e.data === '\x7f') {
				kind = KeyKind.Backspace;
			} else if (/^\P{C}$/u.test(e.data)) {
				width = (this._terminal as Terminal & { _core: IXtermCore })._core.unicodeService.wcwidth(e.data.codePointAt(0)!);
				kind = width > 0 ? KeyKind.Character : KeyKind.Other;
			}
		}
		return { id: e.key, kind, chars: e.data, width };
	}

	/** Call before the output of a message is written to the terminal. */
	handleBeforeData(): void {
		this._terminal.write('', () => {
			if (!this._keys.length || this._store.isDisposed) {
				return;
			}
			this._isComparing = true;
			this._notes.push({ marker: this._terminal.registerMarker(0), ...rowBeforeCursor(this._terminal) });
		});
	}

	/** Call after the output of a message was written to the terminal. */
	handleEcho(echo: ITerminalEcho): void {
		this._terminal.write('', () => {
			if (!this._store.isDisposed) {
				this._isComparing = false;
				this._isSupported = true;
				this._noEcho = echo.noEcho;
				const first = this._keys[0];
				this._compare(echo);
				if (echo.settled || this._keys[0] !== first || first?.id > echo.key) {
					this._clearNotes();
				}
				this._onDidChange.fire();
			}
		});
	}

	private _clearNotes(): void {
		this._notes.forEach(note => note.marker.dispose());
		this._notes = [];
	}

	private _compare(echo: ITerminalEcho): void {
		if (echo.noEcho) {
			this.hold();
		}
		if (!this._countRead(echo)) {
			return;
		}
		if (this._keys[0].kind !== KeyKind.Other) {
			if (!this._notes.length || this._notes.some(note => note.marker.isDisposed || note.cols !== this._terminal.cols)) {
				// The lines have moved in a way that cannot be followed
				this.hold();
			} else {
				this._removeShown(echo);
			}
		}
		const read = this._countRead(echo);
		if (!read || !echo.settled) {
			return;
		}
		// Whatever a program prints for these keys has been printed
		const first = this._keys.slice(0, read);
		if (first[0].kind === KeyKind.Other || isWithoutEffect(first, this._notes[0])) {
			this._keys.splice(0, read);
		} else {
			this._keys = [];
			this._isOn = false;
		}
	}

	private _countRead(echo: ITerminalEcho): number {
		const unread = this._keys.findIndex(key => key.id > echo.key);
		return unread === -1 ? this._keys.length : unread;
	}

	/** Removes as many keys as the screen shows. */
	private _removeShown(echo: ITerminalEcho): void {
		const read = this._countRead(echo);
		const end = toText(this._keys, this._notes[0]).count;
		if (end < read && this._keys[end].kind === KeyKind.Backspace) {
			// It is not predicted, and can have removed what the keys before it did
			this._keys.splice(0, read, { ...this._keys[read - 1], kind: KeyKind.Other });
			return;
		}
		const session = this._keys.slice(0, end + (this._keys[end]?.kind === KeyKind.Enter ? 1 : 0));
		for (let count = Math.min(session.length, read); count > 0; count--) {
			const keys = session.slice(0, count);
			if (!isWithoutEffect(keys, this._notes[0]) && this._notes.some(note => this._isShown(note, keys, count === session.length))) {
				this._keys.splice(0, count);
				const isEnter = keys[count - 1].kind === KeyKind.Enter;
				if (!isEnter || toText(keys, this._notes[0]).characters.length) {
					this._isOn = true;
				}
				if (isEnter) {
					// It is not known where the output of keys that were read together with it starts
					this._keys.splice(0, this._countRead(echo));
				}
				return;
			}
		}
	}

	private _isShown(note: INote, keys: readonly IKey[], isLast: boolean): boolean {
		const { erased, characters } = toText(keys, this._notes[0]);
		const isEnter = keys[keys.length - 1].kind === KeyKind.Enter;
		const cols = note.cols;
		const start = note.marker.line * cols + note.widths.length;
		const cursor = cursorPosition(this._terminal);
		const buffer = this._terminal.buffer.active;
		let position = start - erased;
		for (const { chars, width } of characters) {
			position = cellPosition(position, width, cols);
			const cell = buffer.getLine(Math.floor(position / cols))?.getCell(position % cols);
			if (!cell || (cell.getChars() || ' ') !== chars) {
				return false;
			}
			position += width;
		}
		if (isEnter) {
			// A character in the last column leaves the cursor on its line
			const line = characters.length ? Math.floor((position - 1) / cols) : note.marker.line;
			return buffer.baseY + buffer.cursorY !== line;
		}
		// There can be more output after the last key, but only a program that echoes moves the cursor
		return cursor === position || isLast && cursor !== start && keys[keys.length - 1].kind === KeyKind.Character;
	}
}

/**
 * What the keys do at the cursor, up to the first one that is not predicted. That can be Backspace:
 * from the start of a row it goes to another row, or nowhere. The same is true after a wide character
 * there, which may not have fitted into the row above.
 */
function toText(keys: readonly IKey[], { cols, widths }: ILocalEchoRow): ILocalEchoText & { readonly count: number } {
	const characters: IKey[] = [];
	let erased = 0;
	let position = widths.length;
	let count = 0;
	for (const key of keys) {
		if (key.kind === KeyKind.Character) {
			position = cellPosition(position, key.width, cols) + key.width;
			characters.push(key);
		} else {
			const column = position % cols;
			const width = characters[characters.length - 1]?.width ?? (widths[column - 1] === 0 ? 2 : 1);
			if (key.kind !== KeyKind.Backspace || column === 0 || width === 2 && column === 2) {
				break;
			}
			position -= width;
			erased += characters.pop() ? 0 : width;
		}
		count++;
	}
	return { count, erased, characters };
}

/** For example a character that was typed and erased again */
function isWithoutEffect(keys: readonly IKey[], row: ILocalEchoRow): boolean {
	const { count, erased, characters } = toText(keys, row);
	return count === keys.length && !erased && !characters.length;
}
