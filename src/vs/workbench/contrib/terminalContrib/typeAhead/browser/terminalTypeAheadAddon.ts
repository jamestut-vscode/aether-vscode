/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Color, RGBA } from '../../../../../base/common/color.js';
import { Disposable, MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { isControlInput } from '../../../../../platform/terminal/common/terminalEcho.js';
import { XtermAttributes, IXtermCore } from '../../../terminal/browser/xterm-private.js';
import { IBeforeProcessDataEvent, ITerminalProcessManager, TERMINAL_CONFIG_SECTION } from '../../../terminal/common/terminal.js';
import type { IBuffer, IMarker, ITerminalAddon, Terminal } from '@xterm/xterm';
import type { ITerminalTypeAheadConfiguration } from '../common/terminalTypeAheadConfiguration.js';
import { isNumber, type SingleOrMany } from '../../../../../base/common/types.js';
import { PRINTABLE_INPUT_RE, TerminalEchoGate } from './terminalEchoGate.js';

const enum VT {
	Esc = '\x1b',
	Csi = `\x1b[`,
	ShowCursor = `\x1b[?25h`,
	HideCursor = `\x1b[?25l`,
	DeleteChar = `\x1b[X`,
	DeleteRestOfLine = `\x1b[K`,
}

const CSI_STYLE_RE = /^\x1b\[[0-9;:]*m/;
const CSI_MOVE_RE = /^\x1b(?:\[([0-9]*)(;[35])?|O)([DC])/;
const NOT_WORD_RE = /[^a-z0-9]/i;
const getStyles = (input: string) => input.match(/\x1b\[[0-9;:]*m/g)?.join('') ?? '';

/**
 * Codes that should be omitted from sending to the prediction engine and instead omitted directly:
 * - Hide cursor (DECTCEM): We wrap the local echo sequence in hide and show
 *   CSI ? 2 5 l
 * - Show cursor (DECTCEM): We wrap the local echo sequence in hide and show
 *   CSI ? 2 5 h
 * - Device Status Report (DSR): These sequence fire report events from xterm which could cause
 *   double reporting and potentially a stack overflow (#119472)
 *   CSI Ps n
 *   CSI ? Ps n
 */
/** Bound on fragmented escape sequence data withheld while predictions are pending. */
const MAX_INCOMPLETE_ESCAPE_LENGTH = 16 * 1024;

const PREDICTION_OMIT_RE = /^(?:(?:\x1b\[|\x9b)(?:\?(?:25|12)[hl]|\??[0-9;]+n))+/;

/** Carriage returns or absolute positioning indicate that a shell may be repainting the line. */
const REPAINT_HINT_RE = /\r|\x1b\[[0-9;]*H/;

/** Output that changes neither the text nor the cursor: styles, private modes and control strings. */
const INVISIBLE_OUTPUT_RE = /\x1b\[[0-9;:]*m|\x1b\[\?[0-9;]*[hl]|\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const LEADING_TEXT_RE = /^[\x20-\x7e]+/;

const core = (terminal: Terminal): IXtermCore => {
	interface XtermWithCore extends Terminal {
		_core: IXtermCore;
	}
	return (terminal as XtermWithCore)._core;
};
const hasPendingWrites = (terminal: Terminal) => core(terminal)._writeBuffer._pendingData > 0;

/** Whether no prompt is before the cursor. The report that the shell reads the input can be ahead of it. */
const isAtLineStart = (buffer: IBuffer) => buffer.cursorX === 0 && !buffer.getLine(buffer.baseY + buffer.cursorY)?.isWrapped;

const enum CursorMoveDirection {
	Back = 'D',
	Forwards = 'C',
}

interface ICoordinate {
	x: number;
	y: number;
	baseY: number;
}

const isSameCell = (a: ICoordinate, b: ICoordinate) => a.x === b.x && a.y + a.baseY === b.y + b.baseY;

interface ICellSnapshot {
	chars: string;
	attributes: string;
	width: number;
}

class Cursor implements ICoordinate {
	private _x = 0;
	private _y = 1;
	private _baseY = 1;
	/** Predicted cells, shared copy-on-write between clones. */
	private _cells = new Map<string, ICellSnapshot>();
	private _cellsShared = false;

	get x() {
		return this._x;
	}

	get y() {
		return this._y;
	}

	get baseY() {
		return this._baseY;
	}

	get coordinate(): ICoordinate {
		return { x: this._x, y: this._y, baseY: this._baseY };
	}

	constructor(
		readonly rows: number,
		readonly cols: number,
		private readonly _buffer: IBuffer
	) {
		this._x = _buffer.cursorX;
		this._y = _buffer.cursorY;
		this._baseY = _buffer.baseY;
	}

	getLine() {
		return this._buffer.getLine(this._y + this._baseY);
	}

	getCell(offset = 0): ICellSnapshot | undefined {
		return this.getCellAt({ ...this.coordinate, x: this._x + offset });
	}

	getCellAt(pos: ICoordinate): ICellSnapshot | undefined {
		const predicted = this._cells.get(`${pos.baseY + pos.y}:${pos.x}`);
		if (predicted) {
			return predicted;
		}
		const cell = this._buffer.getLine(pos.y + pos.baseY)?.getCell(pos.x);
		return cell ? { chars: cell.getChars(), attributes: attributesToSeq(cell), width: cell.getWidth() } : undefined;
	}

	setCell(chars: string, attributes: string) {
		this.setCellAt(this.coordinate, chars, attributes);
	}

	setCellAt(pos: ICoordinate, chars: string, attributes: string) {
		if (this._cellsShared) {
			this._cells = new Map(this._cells);
			this._cellsShared = false;
		}
		this._cells.set(`${pos.baseY + pos.y}:${pos.x}`, { chars, attributes, width: 1 });
	}

	moveTo(coordinate: ICoordinate) {
		this._x = coordinate.x;
		this._y = (coordinate.y + coordinate.baseY) - this._baseY;
		return this.moveInstruction();
	}

	clone() {
		const c = new Cursor(this.rows, this.cols, this._buffer);
		c.adopt(this);
		return c;
	}

	adopt(cursor: Cursor) {
		this._cells = cursor._cells;
		this._cellsShared = cursor._cellsShared = true;
		return this.moveTo(cursor);
	}

	move(x: number, y: number) {
		this._x = x;
		this._y = y;
		return this.moveInstruction();
	}

	shift(x: number = 0, y: number = 0) {
		this._x += x;
		this._y += y;
		return this.moveInstruction();
	}

	moveInstruction() {
		if (this._y >= this.rows) {
			this._baseY += this._y - (this.rows - 1);
			this._y = this.rows - 1;
		} else if (this._y < 0) {
			this._baseY -= this._y;
			this._y = 0;
		}

		return `${VT.Csi}${this._y + 1};${this._x + 1}H`;
	}
}

const moveToWordBoundary = (b: IBuffer, cursor: Cursor, direction: -1 | 1) => {
	let ateLeadingWhitespace = false;
	if (direction < 0) {
		cursor.shift(-1);
	}

	while (cursor.x >= 0) {
		const cell = cursor.getCell();
		if (!cell?.chars) {
			return;
		}

		const chars = cell.chars;
		if (NOT_WORD_RE.test(chars)) {
			if (ateLeadingWhitespace) {
				break;
			}
		} else {
			ateLeadingWhitespace = true;
		}

		cursor.shift(direction);
	}

	if (direction < 0) {
		cursor.shift(1); // we want to place the cursor after the whitespace starting the word
	}
};

const enum MatchResult {
	/** matched successfully */
	Success,
	/** failed to match */
	Failure,
	/** buffer data, it might match in the future one more data comes in */
	Buffer,
}

export interface IPrediction {
	/**
	 * Whether applying this prediction can modify the style attributes of the
	 * terminal. If so it means we need to reset the cursor style if it's
	 * rolled back.
	 */
	readonly affectsStyle?: boolean;

	/** Authoritative cursor position before this prediction, when it stays on one row. */
	readonly cursorBefore?: ICoordinate;

	/** Authoritative cursor position after confirmation, when it stays on one row. */
	readonly cursorAfter?: ICoordinate;

	/** Whether a repaint of a row, given as cells by column, shows this edit. */
	isRepainted?(row: ICoordinate, cells: ReadonlyMap<number, ICellSnapshot>): boolean;

	/** Cells repainted by the latest server confirmation. */
	readonly confirmedCells?: readonly ICoordinate[];

	/** Refreshes undo data and redraws an edit overlapping a confirmed cell. */
	reapplyAfterCellChange?(cursor: Cursor, position: ICoordinate, attributes: string): string;

	/**
	 * Returns a sequence to apply the prediction.
	 * @param buffer to write to
	 * @param cursor position to write the data. Should advance the cursor.
	 * @returns a string to be written to the user terminal, or optionally a
	 * string for the user terminal and real pty.
	 */
	apply(buffer: IBuffer, cursor: Cursor): string;

	/**
	 * Returns a sequence to roll back a previous `apply()` call. If
	 * `rollForwards` is not given, then this is also called if a prediction
	 * is correct before show the user's data.
	 */
	rollback(cursor: Cursor, attributes?: string): string;

	/**
	 * If available, this will be called when the prediction is correct.
	 */
	rollForwards(cursor: Cursor, withInput: string, lookBehind?: IPrediction, attributes?: string): string;

	/**
	 * Returns whether the given input is one expected by this prediction.
	 * @param input reader for the input the PTY is giving
	 * @param lookBehind the last successfully-made prediction, if any
	 */
	matches(input: StringReader, lookBehind?: IPrediction): MatchResult;
}

class EscapeSequenceScanner {
	private _state: 'escape' | 'escapeIntermediate' | 'csi' | 'osc' | 'string' | undefined;
	private _stringEscape = false;
	private _csiParameters = '';
	cursorVisibility?: VT.HideCursor | VT.ShowCursor;

	get isIncomplete() {
		return this._state !== undefined;
	}

	scan(input: string): number {
		let start = this.isIncomplete ? 0 : -1;
		for (let i = 0; i < input.length; i++) {
			const char = input[i];
			if (char === '\x18' || char === '\x1a' || char === '\x9c') {
				this._state = undefined;
				this._stringEscape = false;
				this._csiParameters = '';
				continue;
			}
			if (char >= '\x80' && char <= '\x9f') {
				start = i;
				this._state = char === '\x9b' ? 'csi' : char === '\x9d' ? 'osc' : '\x90\x98\x9e\x9f'.includes(char) ? 'string' : undefined;
				this._stringEscape = false;
				this._csiParameters = '';
				continue;
			}
			if (this._stringEscape) {
				this._stringEscape = false;
				if (char === '\\') {
					this._state = undefined;
					continue;
				}
				start = Math.max(0, i - 1);
				this._state = 'escape';
			}
			if (this._state === 'osc' || this._state === 'string') {
				if (this._state === 'osc' && char === '\x07') {
					this._state = undefined;
				} else if (char === VT.Esc) {
					this._stringEscape = true;
				}
			} else if (char === VT.Esc) {
				start = i;
				this._state = 'escape';
				this._csiParameters = '';
			} else if (this._state === 'escape') {
				if (char >= ' ' && char <= '/') {
					this._state = 'escapeIntermediate';
				} else if (char === '[') {
					this._state = 'csi';
					this._csiParameters = '';
				} else if (char === ']') {
					this._state = 'osc';
				} else if ('PX^_'.includes(char)) {
					this._state = 'string';
				} else if (char >= '0' && char <= '~') {
					if (char === 'c') {
						this.cursorVisibility = VT.ShowCursor;
					}
					this._state = undefined;
				}
			} else if (this._state === 'escapeIntermediate' && char >= '0' && char <= '~') {
				this._state = undefined;
			} else if (this._state === 'csi') {
				if (char >= '@' && char <= '~') {
					if ((char === 'h' || char === 'l') && /^\?[0-9;]*$/.test(this._csiParameters)
						&& this._csiParameters.slice(1).split(';').some(value => Number(value) === 25)) {
						this.cursorVisibility = char === 'l' ? VT.HideCursor : VT.ShowCursor;
					} else if (char === 'p' && /^[0-9;]*!$/.test(this._csiParameters)) {
						this.cursorVisibility = VT.ShowCursor;
					}
					this._state = undefined;
					this._csiParameters = '';
				} else if (char >= ' ' && char <= '?') {
					this._csiParameters += char;
				}
			}
		}
		return this.isIncomplete ? start : -1;
	}

	/**
	 * Scans the rest of a sequence that is in progress and returns where it
	 * ends in the input.
	 */
	scanContinuation(input: string): number {
		let end = 0;
		while (end < input.length && this.isIncomplete) {
			this.scan(input[end++]);
		}
		return end;
	}
}

class StringReader {
	index = 0;

	get remaining() {
		return this._input.length - this.index;
	}

	get eof() {
		return this.index === this._input.length;
	}

	get rest() {
		return this._input.slice(this.index);
	}

	constructor(
		private readonly _input: string,
		readonly hasPendingInput = false,
	) { }

	/**
	 * Advances the reader and returns the character if it matches.
	 */
	eatChar(char: string) {
		if (this._input[this.index] !== char) {
			return;
		}

		this.index++;
		return char;
	}

	/**
	 * Advances the reader and returns the string if it matches.
	 */
	eatStr(substr: string) {
		if (!this._input.startsWith(substr, this.index)) {
			return;
		}

		this.index += substr.length;
		return substr;
	}

	/**
	 * Matches and eats the substring character-by-character. If EOF is reached
	 * before the substring is consumed, it will buffer. Index is not moved
	 * if it's not a match.
	 */
	eatGradually(substr: string): MatchResult {
		const prevIndex = this.index;
		for (let i = 0; i < substr.length; i++) {
			if (i > 0 && this.eof) {
				return MatchResult.Buffer;
			}

			if (!this.eatChar(substr[i])) {
				this.index = prevIndex;
				return MatchResult.Failure;
			}
		}

		return MatchResult.Success;
	}

	/**
	 * Advances the reader and returns the regex if it matches.
	 */
	eatRe(re: RegExp) {
		const match = re.exec(this._input.slice(this.index));
		if (!match) {
			return;
		}

		this.index += match[0].length;
		return match;
	}

	/**
	 * Advances the reader and returns the character if the code matches.
	 */
	eatCharCode(min = 0, max = min + 1) {
		const code = this._input.charCodeAt(this.index);
		if (code < min || code >= max) {
			return undefined;
		}

		this.index++;
		return code;
	}
}

/**
 * Preidction which never tests true. Will always discard predictions made
 * after it.
 */
class HardBoundary implements IPrediction {
	apply() {
		return '';
	}

	rollback() {
		return '';
	}

	rollForwards() {
		return '';
	}

	matches() {
		return MatchResult.Failure;
	}
}

/**
 * Boundary for input that reached the pty without a drawn prediction. A
 * printable key waits for its own echo, so keys typed before it arrives are
 * matched in order; other input waits for the next output. Keys typed while it
 * is pending are not predicted.
 */
class UnpredictedInputBoundary implements IPrediction {
	constructor(readonly echo?: CharacterPrediction) { }

	apply() {
		return '';
	}

	rollback() {
		return '';
	}

	rollForwards() {
		return '';
	}

	matches(input: StringReader, lookBehind?: IPrediction) {
		return this.echo?.matches(input, lookBehind) ?? MatchResult.Failure;
	}
}

/**
 * Wraps another prediction. Does not apply the prediction, but will pass
 * through its `matches` request.
 */
class TentativeBoundary implements IPrediction {
	private _appliedCursor?: Cursor;

	constructor(readonly inner: IPrediction) { }

	get confirmedCells() {
		return this.inner.confirmedCells;
	}

	get cursorBefore() {
		return this.inner.cursorBefore;
	}

	get cursorAfter() {
		return this.inner.cursorAfter;
	}

	isRepainted(row: ICoordinate, cells: ReadonlyMap<number, ICellSnapshot>) {
		return !!this.inner.isRepainted?.(row, cells);
	}

	apply(buffer: IBuffer, cursor: Cursor) {
		this._appliedCursor = cursor.clone();
		this.inner.apply(buffer, this._appliedCursor);
		return '';
	}

	rollback(cursor: Cursor) {
		this.inner.rollback(cursor.clone());
		return '';
	}

	rollForwards(cursor: Cursor, withInput: string, lookBehind?: IPrediction, attributes?: string) {
		if (this._appliedCursor) {
			cursor.adopt(this._appliedCursor);
		}
		this.inner.rollForwards(cursor, withInput, lookBehind, attributes);
		return withInput;
	}

	matches(input: StringReader, lookBehind?: IPrediction) {
		return this.inner.matches(input, lookBehind);
	}
}

const isUnpredictedInputBoundary = (p: unknown): p is (TentativeBoundary & { inner: UnpredictedInputBoundary }) =>
	p instanceof TentativeBoundary && p.inner instanceof UnpredictedInputBoundary;

/**
 * Prediction for a single alphanumeric character.
 */
class CharacterPrediction implements IPrediction {
	readonly affectsStyle = true;
	confirmedCells: ICoordinate[] = [];

	appliedAt?: {
		pos: ICoordinate;
		oldAttributes: string;
		oldChar: string;
	};

	get cursorBefore() {
		return this.appliedAt?.pos;
	}

	get cursorAfter() {
		return this.appliedAt ? { ...this.appliedAt.pos, x: this.appliedAt.pos.x + 1 } : undefined;
	}

	isRepainted(row: ICoordinate, cells: ReadonlyMap<number, ICellSnapshot>) {
		return !!this.appliedAt && isSameCell({ ...row, x: this.appliedAt.pos.x }, this.appliedAt.pos) && cells.get(this.appliedAt.pos.x)?.chars === this.char;
	}

	constructor(private readonly _style: TypeAheadStyle, readonly char: string) { }

	/** Returns the same prediction before it was applied. */
	clone() {
		return new CharacterPrediction(this._style, this.char);
	}

	apply(_: IBuffer, cursor: Cursor) {
		const cell = cursor.getCell();
		this.appliedAt = cell
			? { pos: cursor.coordinate, oldAttributes: cell.attributes, oldChar: cell.chars }
			: { pos: cursor.coordinate, oldAttributes: '', oldChar: '' };

		cursor.setCell(this.char, this._style.currentAttributes);
		cursor.shift(1);

		return this._style.apply + this.char + this._style.undo;
	}

	rollback(cursor: Cursor, attributes = this._style.currentAttributes) {
		if (!this.appliedAt) {
			return ''; // not applied
		}

		const { oldAttributes, oldChar, pos } = this.appliedAt;
		cursor.setCellAt(pos, oldChar, oldAttributes);
		// Erase with the saved style explicitly: rolling back a later cell may have changed the pen.
		return cursor.moveTo(pos) + (oldChar ? oldAttributes + oldChar + cursor.moveTo(pos) : (oldAttributes || attributes) + VT.DeleteChar);
	}

	rollForwards(cursor: Cursor, input: string, lookBehind?: IPrediction, attributes = this._style.currentAttributes + getStyles(input)) {
		if (!this.appliedAt) {
			return ''; // not applied
		}

		this.confirmedCells = [this.appliedAt.pos];
		if (lookBehind instanceof CharacterPrediction && lookBehind.appliedAt
			&& input.endsWith(`\b${lookBehind.char}${this.char}`)) {
			cursor.setCellAt(lookBehind.appliedAt.pos, lookBehind.char, attributes);
			this.confirmedCells.unshift(lookBehind.appliedAt.pos);
		}
		cursor.setCellAt(this.appliedAt.pos, this.char, attributes);
		return cursor.clone().moveTo(this.appliedAt.pos) + input;
	}

	reapplyAfterCellChange(cursor: Cursor, position: ICoordinate, attributes: string) {
		if (!this.appliedAt || !isSameCell(this.appliedAt.pos, position)) {
			return '';
		}

		const cell = cursor.getCellAt(position);
		this.appliedAt.oldChar = cell?.chars ?? '';
		this.appliedAt.oldAttributes = cell?.attributes ?? '';
		cursor.setCellAt(position, this.char, attributes);
		return cursor.clone().moveTo(position) + this._style.apply + this.char + this._style.undo;
	}

	matches(input: StringReader, lookBehind?: IPrediction) {
		const startIndex = input.index;

		// remove any styling CSI before checking the char
		while (input.eatRe(CSI_STYLE_RE) || input.eatRe(PREDICTION_OMIT_RE)) { }

		if (input.eof) {
			return MatchResult.Buffer;
		}

		if (input.eatChar(this.char)) {
			return MatchResult.Success;
		}

		if (lookBehind instanceof CharacterPrediction) {
			// see #112842
			const sillyZshOutcome = input.eatGradually(`\b${lookBehind.char}${this.char}`);
			if (sillyZshOutcome !== MatchResult.Failure) {
				return sillyZshOutcome;
			}
		}

		input.index = startIndex;
		return MatchResult.Failure;
	}
}

class BackspacePrediction implements IPrediction {
	confirmedCells: ICoordinate[] = [];

	protected _appliedAt?: {
		pos: ICoordinate;
		oldAttributes: string;
		oldChar: string;
		isLastChar: boolean;
	};

	get cursorBefore() {
		return this._appliedAt?.pos;
	}

	get cursorAfter() {
		return this._appliedAt ? { ...this._appliedAt.pos, x: Math.max(0, this._appliedAt.pos.x - 1) } : undefined;
	}

	isRepainted(row: ICoordinate, cells: ReadonlyMap<number, ICellSnapshot>) {
		const target = this.cursorAfter;
		return !!target && isSameCell({ ...row, x: target.x }, target) && cells.has(target.x);
	}

	constructor(private readonly _terminal: Terminal) { }

	apply(_: IBuffer, cursor: Cursor) {
		// at eol if everything to the right is whitespace (zsh will emit a "clear line" code in this case)
		// todo: can be optimized if `getTrimmedLength` is exposed from xterm
		const isLastChar = !cursor.getLine()?.translateToString(undefined, cursor.x).trim();
		const pos = cursor.coordinate;
		const move = cursor.shift(cursor.x > 0 ? -1 : 0);
		const cell = cursor.getCell();
		this._appliedAt = cell
			? { isLastChar, pos, oldAttributes: cell.attributes, oldChar: cell.chars }
			: { isLastChar, pos, oldAttributes: '', oldChar: '' };

		cursor.setCell('', '');
		return move + VT.DeleteChar;
	}

	rollback(cursor: Cursor, attributes = attributesToSeq(core(this._terminal)._inputHandler._curAttrData)) {
		if (!this._appliedAt) {
			return ''; // not applied
		}

		const { oldAttributes, oldChar, pos } = this._appliedAt;
		const target = { ...pos, x: Math.max(0, pos.x - 1) };
		cursor.setCellAt(target, oldChar, oldAttributes);
		const move = cursor.moveTo(target);
		if (!oldChar) {
			return move + oldAttributes + VT.DeleteChar + cursor.moveTo(pos) + attributes;
		}

		return move + oldAttributes + oldChar + cursor.moveTo(pos) + attributes;
	}

	rollForwards(cursor: Cursor, input: string, _lookBehind?: IPrediction, attributes = attributesToSeq(core(this._terminal)._inputHandler._curAttrData)) {
		if (!this._appliedAt) {
			return '';
		}

		const pos = this._appliedAt.pos;
		const target = { ...pos, x: Math.max(0, pos.x - 1) };
		if (input === '\b') {
			// A bare backspace only moves the cursor; fish then repaints the rest of the line.
			const { oldChar, oldAttributes } = this._appliedAt;
			cursor.setCellAt(target, oldChar, oldAttributes);
			this.confirmedCells = [target];
			const move = cursor.clone();
			return move.moveTo(target) + oldAttributes + (oldChar || VT.DeleteChar) + attributes + move.moveTo(pos) + input;
		}
		const isSpaceEcho = input === '\b \b';
		const endX = isSpaceEcho ? target.x + 1 : cursor.cols;
		this.confirmedCells = [];
		for (let x = target.x; x < endX; x++) {
			const cellPosition = { ...target, x };
			cursor.setCellAt(cellPosition, isSpaceEcho ? ' ' : '', attributes);
			this.confirmedCells.push(cellPosition);
		}
		return cursor.clone().moveTo(pos) + input;
	}

	reapplyAfterCellChange(cursor: Cursor, position: ICoordinate) {
		if (!this._appliedAt || !isSameCell({ ...this._appliedAt.pos, x: Math.max(0, this._appliedAt.pos.x - 1) }, position)) {
			return '';
		}

		const cell = cursor.getCellAt(position);
		this._appliedAt.oldChar = cell?.chars ?? '';
		this._appliedAt.oldAttributes = cell?.attributes ?? '';
		cursor.setCellAt(position, '', '');
		return cursor.clone().moveTo(position) + VT.DeleteChar;
	}

	matches(input: StringReader) {
		// Erasing to the end is authoritative even when text, such as an autosuggestion, follows.
		const r1 = input.eatGradually(`\b${VT.Csi}K`);
		if (r1 !== MatchResult.Failure) {
			return r1;
		}

		// Mid-line, a space may begin the shell's repaint of the remaining text.
		if (this._appliedAt?.isLastChar) {
			const r2 = input.eatGradually(`\b \b`);
			if (r2 !== MatchResult.Failure) {
				return r2;
			}
		}

		return input.eatChar('\b') ? MatchResult.Success : MatchResult.Failure;
	}
}

class NewlinePrediction implements IPrediction {
	protected _prevPosition?: ICoordinate;

	apply(_: IBuffer, cursor: Cursor) {
		this._prevPosition = cursor.coordinate;
		cursor.move(0, cursor.y + 1);
		return '\r\n';
	}

	rollback(cursor: Cursor) {
		return this._prevPosition ? cursor.moveTo(this._prevPosition) : '';
	}

	rollForwards(cursor: Cursor) {
		return this._prevPosition
			? cursor.clone().moveTo({ ...this._prevPosition, x: 0, y: this._prevPosition.y + 1 })
			: '';
	}

	matches(input: StringReader) {
		return input.eatGradually('\r\n');
	}
}

/**
 * Prediction when the cursor reaches the end of the line. Similar to newline
 * prediction, but shells handle it slightly differently.
 */
class LinewrapPrediction extends NewlinePrediction implements IPrediction {
	override apply(_: IBuffer, cursor: Cursor) {
		this._prevPosition = cursor.coordinate;
		cursor.move(0, cursor.y + 1);
		return ' \r';
	}

	override rollForwards(cursor: Cursor, input = '', _lookBehind?: IPrediction, attributes = '') {
		if (this._prevPosition) {
			// The wrapping space lands at the start of the next row; scrolling or zsh's EL erases that row.
			const row = { ...this._prevPosition, y: this._prevPosition.y + 1 };
			const clearsLine = input.endsWith(VT.DeleteRestOfLine);
			if (clearsLine || this._prevPosition.y >= cursor.rows - 1) {
				for (let x = 0; x < cursor.cols; x++) {
					cursor.setCellAt({ ...row, x }, '', attributes);
				}
			}
			if (input.startsWith(' ') && !clearsLine) {
				cursor.setCellAt({ ...row, x: 0 }, ' ', attributes);
			}
		}
		return super.rollForwards(cursor);
	}

	override matches(input: StringReader) {
		// bash and zshell add a space which wraps in the terminal, then a CR. A lone
		// space is not buffered since it may be a typed space after a deferred wrap.
		if (input.eatStr(' \r')) {
			if (input.eof && input.hasPendingInput) {
				return MatchResult.Buffer;
			}
			// zshell additionally adds a clear line after wrapping to be safe -- eat it
			return input.eatGradually(VT.DeleteRestOfLine) === MatchResult.Buffer ? MatchResult.Buffer : MatchResult.Success;
		}

		return input.eatGradually('\r\n');
	}
}

class CursorMovePrediction implements IPrediction {
	private _applied?: {
		rollForward: string;
		prevPosition: number;
		amount: number;
		start: ICoordinate;
		target: ICoordinate;
	};

	constructor(
		private readonly _direction: CursorMoveDirection,
		private readonly _moveByWords: boolean,
		private readonly _amount: number,
	) { }

	apply(buffer: IBuffer, cursor: Cursor) {
		const prevPosition = cursor.x;
		const target = this.getTarget(buffer, cursor);
		this._applied = {
			amount: Math.abs(cursor.x - target.x),
			prevPosition,
			start: cursor.coordinate,
			target: target.coordinate,
			rollForward: cursor.moveTo(target),
		};

		return this._applied.rollForward;
	}

	get cursorBefore() {
		return this._applied?.start;
	}

	get cursorAfter() {
		return this._applied?.target;
	}

	isRepainted(row: ICoordinate) {
		return !!this._applied && isSameCell({ ...row, x: this._applied.target.x }, this._applied.target);
	}

	getTarget(buffer: IBuffer, cursor: Cursor) {
		const { _amount: amount, _direction: direction, _moveByWords: moveByWords } = this;
		const delta = direction === CursorMoveDirection.Back ? -1 : 1;

		const target = cursor.clone();
		if (moveByWords) {
			for (let i = 0; i < amount; i++) {
				moveToWordBoundary(buffer, target, delta);
			}
		} else {
			target.shift(delta * amount);
		}

		return target;
	}

	rollback(cursor: Cursor) {
		if (!this._applied) {
			return '';
		}

		return cursor.move(this._applied.prevPosition, cursor.y);
	}

	rollForwards() {
		return this._applied?.rollForward ?? '';
	}

	matches(input: StringReader) {
		if (!this._applied) {
			return MatchResult.Failure;
		}

		const direction = this._direction;
		const { amount, rollForward, target } = this._applied;

		if (target.x > 0) {
			const reposition = input.eatGradually(`\r${VT.Csi}${target.x}C`);
			if (reposition !== MatchResult.Failure) {
				return reposition;
			}
		}


		// arg can be omitted to move one character. We don't eatGradually() here
		// or below moves that don't go as far as the cursor would be buffered
		// indefinitely
		if (input.eatStr(`${VT.Csi}${direction}`.repeat(amount))) {
			return MatchResult.Success;
		}

		// \b is the equivalent to moving one character back
		if (direction === CursorMoveDirection.Back) {
			if (input.eatStr(`\b`.repeat(amount))) {
				return MatchResult.Success;
			}
		}

		// check if the cursor position is set absolutely
		if (rollForward) {
			const r = input.eatGradually(rollForward);
			if (r !== MatchResult.Failure) {
				return r;
			}
		}

		// check for a relative move in the direction
		return input.eatGradually(`${VT.Csi}${amount}${direction}`);
	}
}

/** The character whose echo is expected, if any, whether or not it is drawn. */
const getExpectedCharacter = (p: IPrediction): CharacterPrediction | undefined => {
	const inner = p instanceof TentativeBoundary ? p.inner : p;
	return inner instanceof CharacterPrediction ? inner : inner instanceof UnpredictedInputBoundary ? inner.echo : undefined;
};

interface IExpectedPrediction {
	readonly gen: number;
	readonly seq: number;
	readonly p: IPrediction;
	/** Whether output arrived that was not recognized, which can be the effect of this input. */
	hasSeenOutput?: boolean;
	/** Whether it is not known if the server still has to echo this input. */
	isDoubtful?: boolean;
}

export class PredictionTimeline extends Disposable {
	/**
	 * Expected queue of events. Only predictions for the lowest are
	 * written into the terminal. Input stays in it until its echo arrives, also
	 * after the backend has replied to it, as the next character goes after it.
	 */
	private _expected: IExpectedPrediction[] = [];

	/** Sequence number of the input that predictions added now are made for. */
	inputSeq = 0;

	/** Sequence number of the last control input. */
	controlSeq = 0;

	/** Sequence number of the last input that the backend has replied to. */
	private _ackedSeq = 0;

	/** The last input sent when the first doubtful one became so. */
	private _doubtSeq = 0;

	/** How many outputs since the last reply were not recognized. */
	private _unknownOutputs = 0;

	/** Whether the text before the cursor can have an echo that was not recognized. */
	private _isCursorDoubtful = false;

	/**
	 * Current prediction generation.
	 */
	private _currentGen = 0;

	/**
	 * Current cursor position -- kept outside the buffer since it can be ahead
	 * if typing swiftly. The position of the cursor that the user is currently
	 * looking at on their screen (or will be looking at after all pending writes
	 * are flushed.)
	 */
	private _physicalCursor: Cursor | undefined;

	/**
	 * Cursor position taking into account all (possibly not-yet-applied)
	 * predictions. A new prediction inserted, if applied, will be applied at
	 * the position of the tentative cursor.
	 */
	private _tenativeCursor: Cursor | undefined;

	/**
	 * Previously sent data that was buffered and should be prepended to the
	 * next input.
	 */
	private _inputBuffer?: string;
	private _incompleteEscapeChunks: string[] = [];
	private readonly _escapeScanner = new EscapeSequenceScanner();
	/** Authoritative attributes can be ahead of xterm's asynchronously parsed pen. */
	private _pendingAttributes?: string;

	/**
	 * The last successfully-made prediction.
	 */
	private _lookBehind?: IPrediction;
	private _hasRepaint = false;

	private get _currentGenerationPredictions() {
		return this._expected.filter(({ gen }) => gen === this._expected[0].gen).map(({ p }) => p);
	}

	get length() {
		return this._expected.length;
	}

	get hasIncompleteInput() {
		return !!this._inputBuffer || this._escapeScanner.isIncomplete;
	}

	/** Whether input sent without a prediction has not been echoed yet. */
	get hasUnpredictedInput() {
		return this._expected.some(({ p }) => isUnpredictedInputBoundary(p));
	}

	/** Whether typed characters are pending that are not drawn. */
	get hasUndrawnCharacters() {
		return this._expected.some(({ gen, p }) => (gen !== this._expected[0].gen || p instanceof TentativeBoundary) && getExpectedCharacter(p));
	}

	get canPredict() {
		return !hasPendingWrites(this.terminal) || (this._expected.length > 0 && this._pendingAttributes === undefined);
	}

	resetCursorVisibility() {
		this._escapeScanner.cursorVisibility = undefined;
	}

	constructor(readonly terminal: Terminal, private readonly _style: TypeAheadStyle, private readonly _gate: TerminalEchoGate) {
		super();
		this._register(terminal.onWriteParsed(() => {
			if (!hasPendingWrites(terminal)) {
				this._pendingAttributes = undefined;
			}
		}));
	}

	private get _currentAttributes() {
		return this._pendingAttributes ?? this._style.currentAttributes;
	}

	/**
	 * Undoes any predictions written and resets expectations.
	 */
	undoAllPredictions(flushIncompleteInput = false) {
		let toFlush = this._inputBuffer ?? '';
		if (flushIncompleteInput) {
			toFlush += this._incompleteEscapeChunks.join('');
			this._incompleteEscapeChunks = [];
		}
		const buffer = this._getActiveBuffer();
		const output = (buffer ? this._rollbackPredictions(this._currentGenerationPredictions, buffer) : '') + toFlush;
		if (output) {
			this.terminal.write(output);
		}

		this._inputBuffer = undefined;
		this._clearPredictionState();
	}

	/**
	 * Called when the backend has replied to the input `ackedSeq`. Output caused by
	 * it has usually arrived by then, but not if the program was busy or is behind
	 * another connection. What was not echoed is only drawn along with later input.
	 */
	acknowledgeInput(ackedSeq: number, isReceived: boolean) {
		this._ackedSeq = Math.max(this._ackedSeq, ackedSeq);
		if (!isReceived) {
			this._keep(this._expected.filter(({ seq }) => seq !== ackedSeq));
		}
		if (!this._expected.length) {
			return;
		}
		if (this._isDrawn || !hasPendingWrites(this.terminal)) {
			this._settle(ackedSeq);
		} else {
			// Runs once the output up to now is parsed and before any later output
			this.terminal.write('', () => {
				if (!this._store.isDisposed) {
					this._settle(ackedSeq);
				}
			});
		}
	}

	/** Decides what is still expected of the inputs up to `ackedSeq`. */
	private _settle(ackedSeq: number) {
		const acked = this._expected.filter(({ seq }) => seq <= ackedSeq && (seq > this.controlSeq || this.controlSeq > ackedSeq));
		const unacked = this._expected.filter(({ seq }) => seq > ackedSeq);
		// Inputs are handled one at a time, so output before this reply is not from later ones. With
		// more than one output, the replies can have been received together and be delivered late.
		if (this._unknownOutputs <= 1) {
			for (const input of unacked) {
				input.hasSeenOutput = false;
			}
		}
		this._unknownOutputs = Math.min(1, Math.max(0, this._unknownOutputs - 1));
		let kept = acked;
		if (!this._getActiveBuffer()) {
			kept = [];
		} else if (acked.at(-1)?.hasSeenOutput) {
			// The server has since handled a later input without echoing the doubtful ones
			const isDoubtOver = ackedSeq > this._doubtSeq && acked.some(p => p.isDoubtful);
			const current = isDoubtOver ? acked.filter(({ seq }) => seq > this._doubtSeq) : acked;
			kept = current.slice(this._countBeforeCursor(current));
			if (isDoubtOver) {
				this._expected = [...current, ...unacked];
				if (!this._gate.isShellReading) {
					this._gate.resetEvidence([...kept, ...unacked].map(({ p }) => getExpectedCharacter(p)?.char ?? '').join(''));
				}
			}
			this._doubt(kept);
		}
		const expected = [...kept, ...unacked];
		if (expected.length !== acked.length + unacked.length || expected.length !== this._expected.length) {
			this._keep(expected);
		}
		if (!unacked.length) {
			if (this._isDrawn || this._expected.some(({ p }) => !isUnpredictedInputBoundary(p))) {
				this.discardPredictions();
			}
		} else if (!this._isDrawn && this._gate.canDraw) {
			this.drawPendingCharacters();
		}
	}

	/** How many of `inputs`, from the first one, are echoed at the end of the text before the server's cursor. */
	private _countBeforeCursor(inputs: readonly IExpectedPrediction[]): number {
		const characters = inputs.map(({ p }) => getExpectedCharacter(p)?.char);
		if (characters.every(char => char === undefined)) {
			// Any output is the effect of other input
			return inputs.length;
		}
		const buffer = this._getActiveBuffer();
		if (!buffer || this._isDrawn) {
			return 0;
		}
		const before = this._getTextBeforeCursor(buffer);
		for (let count = inputs.length; count > 0; count--) {
			if (!characters.slice(0, count).includes(undefined) && before.endsWith(characters.slice(0, count).join(''))) {
				return count;
			}
		}
		return 0;
	}

	private _getTextBeforeCursor(buffer: IBuffer): string {
		return buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(false, 0, buffer.cursorX) ?? '';
	}

	/** Whether predictions are on the screen. */
	private get _isDrawn() {
		return this._expected.length > 0 && !isUnpredictedInputBoundary(this._expected[0].p);
	}

	private _doubt(inputs: readonly IExpectedPrediction[]) {
		if (inputs.length && !this._expected.some(p => p.isDoubtful)) {
			this._doubtSeq = this.inputSeq;
		}
		for (const input of inputs) {
			input.isDoubtful = true;
		}
	}

	/**
	 * Called when the shell starts to read the input. What the backend has replied
	 * to before may have been read by another program, such as a password prompt.
	 */
	doubtAcknowledgedInput() {
		this._doubt(this._expected.filter(({ seq }) => seq <= this._ackedSeq));
	}

	/** Removes what is drawn. Nothing is drawn again until the echo of the pending input is accounted for. */
	doubtAllInput() {
		this.discardPredictions();
		this._doubt(this._expected);
	}

	/** Expects any output for input up to `seq` that was not seen or cannot be predicted. */
	expectUnknownInput(seq: number) {
		this.undoAllPredictions();
		this._expected = [{ gen: this._currentGen++, seq, p: new TentativeBoundary(new UnpredictedInputBoundary()) }];
	}

	/** Rolls back what is drawn and only waits for the echo of `expected`. */
	private _keep(expected: readonly IExpectedPrediction[]) {
		const lookBehind = this._copyLookBehind();
		this.undoAllPredictions();
		this._lookBehind = lookBehind;
		this._expected = this._toUnpredictedInput(expected);
	}

	/**
	 * Draws all pending characters from the server's cursor, once that is allowed.
	 * Returns false without a change if that is not possible.
	 */
	drawPendingCharacters(): boolean {
		const buffer = this._getActiveBuffer();
		// While unpredicted input is first, the cursor is only known from the parsed output
		const isCursorTracked = !isUnpredictedInputBoundary(this._expected[0]?.p);
		const isCursorKnown = !hasPendingWrites(this.terminal) || (isCursorTracked && this._pendingAttributes === undefined);
		if (!buffer || !isCursorKnown || this.hasIncompleteInput) {
			return false;
		}
		const characters: { seq: number; p: CharacterPrediction }[] = [];
		for (const { seq, p, isDoubtful } of this._expected) {
			const character = getExpectedCharacter(p);
			if (!character || isDoubtful) {
				return false;
			}
			characters.push({ seq, p: character.clone() });
		}
		if (!isCursorTracked && isAtLineStart(buffer)) {
			return false;
		}
		if (this._isCursorDoubtful && !isCursorTracked) {
			// The first characters may already be echoed after the prompt
			if (this._countBeforeCursor(this._expected)) {
				return false;
			}
			this._isCursorDoubtful = false;
		}
		const cursor = isCursorTracked ? this.physicalCursor(buffer).clone() : new Cursor(this.terminal.rows, this.terminal.cols, buffer);
		let output = this._rollbackPredictions(this._currentGenerationPredictions, buffer, cursor);
		if (cursor.x + characters.length >= this.terminal.cols || characters.some((_, i) => cursor.getCell(i)?.width === 0)) {
			return false;
		}
		const lookBehind = this._copyLookBehind();
		const expected = this._expected;
		this._clearPredictionState();
		this._lookBehind = lookBehind;
		this._physicalCursor = cursor;
		const gen = ++this._currentGen;
		this._expected = characters.map(({ seq, p }, i) => ({ gen, seq, p, hasSeenOutput: expected[i].hasSeenOutput }));
		for (const { p } of characters) {
			output += p.apply(buffer, cursor);
		}
		this.terminal.write(output);
		return true;
	}

	/** Makes the characters added from now on wait until everything pending is confirmed. */
	deferPredictions() {
		if (this._expected[0]?.gen === this._currentGen) {
			this._currentGen++;
		}
	}

	private _toUnpredictedInput(pending: readonly IExpectedPrediction[]): IExpectedPrediction[] {
		return pending.map(({ p, ...input }) => ({ ...input, gen: this._currentGen++, p: new TentativeBoundary(new UnpredictedInputBoundary(getExpectedCharacter(p))) }));
	}

	/** Rolls back all predictions, also cached positions. Their inputs only wait for their echo. */
	discardPredictions() {
		this._keep(this._expected);
	}

	/** The last confirmed character without its position, as zsh repeats it in the echo of the next one. */
	private _copyLookBehind(): CharacterPrediction | undefined {
		return this._lookBehind && getExpectedCharacter(this._lookBehind)?.clone();
	}

	private _hasLongIncompleteEscape() {
		let length = 0;
		for (const chunk of this._incompleteEscapeChunks) {
			length += chunk.length;
		}
		return length > MAX_INCOMPLETE_ESCAPE_LENGTH;
	}

	/**
	 * Withheld output is not acknowledged for flow control, so a long control
	 * string (e.g. an image or clipboard payload) could pause the pty before its
	 * terminator arrives. Give up on predictions and stream it through instead.
	 */
	private _abandonIncompleteEscape(input: string): string {
		const buffer = this._getActiveBuffer();
		const expected = this._expected;
		const output = (buffer ? this._rollbackPredictions(this._currentGenerationPredictions, buffer) : '') + (this._inputBuffer ?? '') + input + this._incompleteEscapeChunks.join('');
		this._inputBuffer = undefined;
		this._incompleteEscapeChunks = [];
		this._clearPredictionState();
		this._expectAfterUnknownOutput(expected);
		return output;
	}

	private _rollbackPredictions(predictions: IPrediction[], buffer: IBuffer, cursor = this.physicalCursor(buffer), attributes = this._currentAttributes): string {
		const restoreStyle = predictions.some(p => p.affectsStyle)
			? attributes
			: '';
		return predictions.reverse().map(p => p.rollback(cursor, attributes)).join('') + restoreStyle;
	}

	/** Keeps waiting for `expected` after output that was not recognized. */
	private _expectAfterUnknownOutput(expected: readonly IExpectedPrediction[]) {
		// Input other than characters is done once the output after its reply has arrived
		const start = expected.findIndex(({ seq, p }) => seq > this._ackedSeq || getExpectedCharacter(p));
		this._expected = start === -1 ? [] : this._toUnpredictedInput(expected.slice(start));
		for (const input of this._expected) {
			input.hasSeenOutput = true;
		}
		this._isCursorDoubtful = true;
		this._unknownOutputs++;
		this._doubt(this._expected.filter(({ seq }) => seq <= this._ackedSeq));
	}

	/**
	 * Drops inputs that have a reply but no echo when all of the text of the output
	 * is the echo of later ones. Returns how many characters all of the output echoes, if any.
	 */
	private _skipUnechoedInput(input: string): number {
		let rest = input.replace(INVISIBLE_OUTPUT_RE, '');
		const lookBehind = this._lookBehind && getExpectedCharacter(this._lookBehind);
		if (lookBehind && rest.startsWith(`\b${lookBehind.char}`)) {
			rest = rest.slice(2);
		}
		const text = LEADING_TEXT_RE.exec(rest)?.[0];
		if (!text || rest.includes('\n')) {
			return 0;
		}
		for (let i = 0; i < this._expected.length; i++) {
			const characters = this._expected.slice(i, i + text.length).map(({ p }) => getExpectedCharacter(p)?.char ?? '\0').join('');
			if (characters === text) {
				this._expected.splice(0, i);
				return text === rest ? text.length : 0;
			}
			if (this._expected[i].seq > this._ackedSeq) {
				break;
			}
		}
		return 0;
	}

	/**
	 * Should be called when input is incoming to the temrinal.
	 */
	beforeServerInput(input: string): string {
		if (!hasPendingWrites(this.terminal)) {
			this._pendingAttributes = undefined;
		}
		// Nothing is drawn while an unpredicted input boundary is at the head, so the rest of an escape sequence
		// that was already streaming passes through, and the boundary waits for the output after it.
		if (this._escapeScanner.isIncomplete && !this._incompleteEscapeChunks.length && isUnpredictedInputBoundary(this._expected[0]?.p)) {
			const end = this._escapeScanner.scanContinuation(input);
			return input.slice(0, end) + (end < input.length ? this.beforeServerInput(input.slice(end)) : '');
		}

		const originalInput = input;
		const incompleteEscape = this._escapeScanner.scan(input);
		if (!this._expected.length) {
			const buffered = (this._inputBuffer ?? '') + this._incompleteEscapeChunks.join('');
			this._inputBuffer = undefined;
			this._incompleteEscapeChunks = [];
			this._clearPredictionState();
			return buffered + input;
		}

		if (this._incompleteEscapeChunks.length) {
			if (incompleteEscape === 0) {
				this._incompleteEscapeChunks.push(input);
				return this._hasLongIncompleteEscape()
					? this._abandonIncompleteEscape('')
					: '';
			}
			const complete = incompleteEscape === -1 ? input : input.slice(0, incompleteEscape);
			input = this._incompleteEscapeChunks.join('') + complete;
			this._incompleteEscapeChunks = incompleteEscape === -1 ? [] : [originalInput.slice(incompleteEscape)];
		} else if (incompleteEscape !== -1) {
			this._incompleteEscapeChunks.push(input.slice(incompleteEscape));
			input = input.slice(0, incompleteEscape);
		}

		if (this._hasLongIncompleteEscape()) {
			return this._abandonIncompleteEscape(input);
		}

		if (this._inputBuffer) {
			input = this._inputBuffer + input;
			this._inputBuffer = undefined;
		}

		const buffer = this._getActiveBuffer();
		if (!buffer) {
			const expected = this._expected;
			this._clearPredictionState();
			this._expectAfterUnknownOutput(expected);
			return input;
		}
		if (!this._isDrawn) {
			this._skipUnechoedInput(input);
		}

		let output = '';
		let unmatched: IExpectedPrediction[] | undefined;
		let isRecognized = false;
		let attributes = this._currentAttributes;

		const reader = new StringReader(input, incompleteEscape !== -1);
		const startingGen = this._expected[0].gen;
		const emitPredictionOmitted = () => {
			const omit = reader.eatRe(PREDICTION_OMIT_RE);
			if (omit) {
				output += omit[0];
			}
		};

		ReadLoop: while (this._expected.length && reader.remaining > 0) {
			emitPredictionOmitted();
			if (reader.eof) {
				break;
			}

			const { p: prediction, gen } = this._expected[0];
			const cursor = this.physicalCursor(buffer);
			const beforeTestReaderIndex = reader.index;
			// A repaint cannot confirm unpredicted input.
			const repaint = isUnpredictedInputBoundary(prediction) ? MatchResult.Failure : this._readRepaint(reader, cursor, attributes);
			if (repaint === MatchResult.Buffer) {
				this._inputBuffer = input.slice(beforeTestReaderIndex);
				reader.index = input.length;
				break;
			}
			if (repaint !== MatchResult.Failure) {
				this._hasRepaint = true;
				attributes = repaint.attributes;
				output += cursor.clone().moveTo(repaint.origin) + input.slice(beforeTestReaderIndex, reader.index);
				for (let i = 0; i < repaint.confirmed; i++) {
					const { p } = this._expected.shift()!;
					this._lookBehind = p instanceof TentativeBoundary ? p.inner : p;
					if (this._lookBehind instanceof CharacterPrediction) {
						this._gate.handleRepaintedCharacter();
					}
				}
				if (repaint.confirmed && this._expected[0]?.gen !== startingGen) {
					cursor.moveTo(repaint.end);
				}
				for (const [x, cell] of repaint.cells) {
					const position = { ...repaint.origin, x };
					cursor.setCellAt(position, cell.chars, cell.attributes);
					output += this._reapplyPredictions(cursor, position, startingGen, attributes);
				}
				continue;
			}
			// Text on a line that ends is the echo of an earlier line when nothing of the current one is drawn
			const isEarlierLine = isUnpredictedInputBoundary(prediction) && reader.rest.includes('\n');
			switch (isEarlierLine ? MatchResult.Failure : prediction.matches(reader, this._lookBehind)) {
				case MatchResult.Success: {
					// if the input character matches what the next prediction expected, undo
					// the prediction and write the real character out.
					const eaten = input.slice(beforeTestReaderIndex, reader.index);
					attributes += getStyles(eaten);
					if (isUnpredictedInputBoundary(prediction)) {
						// The echo moves the cursor from a position that was never tracked.
						output += eaten;
						this.clearCursor();
					} else if (gen === startingGen) {
						output += prediction.rollForwards?.(cursor, eaten, this._lookBehind, attributes);
					} else {
						prediction.apply(buffer, this.physicalCursor(buffer)); // move cursor for additional apply
						const confirmed = prediction.rollForwards(cursor, eaten, this._lookBehind, attributes);
						output += prediction instanceof TentativeBoundary ? confirmed : eaten;
					}

					this._lookBehind = getExpectedCharacter(prediction) ?? (prediction instanceof TentativeBoundary ? prediction.inner : prediction);
					this._expected.shift();
					// Confirmed repaints must not overwrite edits that are still pending.
					for (const position of prediction.confirmedCells ?? []) {
						output += this._reapplyPredictions(cursor, position, startingGen, attributes);
					}
					break;
				}
				case MatchResult.Buffer:
					// on a buffer, store the remaining data and completely read data
					// to be output as normal.
					this._inputBuffer = input.slice(beforeTestReaderIndex);
					reader.index = input.length;
					break ReadLoop;
				case MatchResult.Failure: {
					// on a failure, roll back all remaining items in this generation
					// and clear predictions, since they are no longer valid
					output += this._rollbackPredictions(this._expected.filter(p => p.gen === startingGen).map(({ p }) => p), buffer, cursor, attributes);
					const echoed = this._skipUnechoedInput(reader.rest);
					if (echoed) {
						this._lookBehind = getExpectedCharacter(this._expected[echoed - 1].p);
						isRecognized = true;
					}
					unmatched = this._expected.slice(echoed);
					break ReadLoop;
				}
			}
		}

		emitPredictionOmitted();
		this._pendingAttributes = attributes;

		// Extra data (like the result of running a command) should cause us to
		// reset the cursor
		if (!reader.eof) {
			const lookBehind = this._copyLookBehind();
			output += reader.rest;
			this._clearPredictionState();
			if (unmatched && !isRecognized && reader.rest.replace(INVISIBLE_OUTPUT_RE, '')) {
				this._expectAfterUnknownOutput(unmatched);
			} else if (unmatched) {
				this._lookBehind = lookBehind;
				this._expected = this._toUnpredictedInput(unmatched);
			}
		}

		// What was waiting for a confirmation may still not be drawn
		if (this._expected.length && startingGen !== this._expected[0].gen && !this._gate.canDraw) {
			this._expected = this._toUnpredictedInput(this._expected);
		}

		// If we passed a generation boundary, apply the current generation's predictions
		if (this._expected.length && startingGen !== this._expected[0].gen && !isUnpredictedInputBoundary(this._expected[0].p)) {
			for (const { p, gen } of this._expected) {
				if (gen !== this._expected[0].gen) {
					break;
				}
				output += p.apply(buffer, this.physicalCursor(buffer));
			}
			output += attributes;
		}

		// Nothing is drawn while unpredicted input waits for its echo, so the cursor and pen are not known yet.
		if (isUnpredictedInputBoundary(this._expected[0]?.p)) {
			this.clearCursor();
		}

		if (output.length === 0 || output === input) {
			return output;
		}

		if (this._physicalCursor && this._physicalCursor.x < this.terminal.cols) {
			output += this._physicalCursor.moveInstruction();
		}

		// prevent cursor flickering while typing
		const cursorVisibility = this._escapeScanner.cursorVisibility
			?? (core(this.terminal).coreService.isCursorHidden ? VT.HideCursor : VT.ShowCursor);
		output = VT.HideCursor + output + cursorVisibility;

		return output;
	}

	private _reapplyPredictions(cursor: Cursor, position: ICoordinate, generation: number, attributes: string) {
		let output = '';
		for (const pending of this._expected) {
			if (pending.gen !== generation) {
				break;
			}
			const reapplied = pending.p.reapplyAfterCellChange?.(cursor, position, attributes);
			if (reapplied) {
				output += reapplied + (pending.p.affectsStyle ? attributes : '');
			}
		}
		return output;
	}

	/**
	 * Reads a row-local repaint from the authoritative cursor, such as fish's and
	 * PSReadLine's echoes. Once it has drawn, the next column placement must
	 * confirm pending predictions or return to the origin column.
	 */
	private _readRepaint(input: StringReader, cursor: Cursor, attributes: string) {
		const origin = this._lookBehind?.cursorAfter ?? this._expected[0].p.cursorBefore;
		if (!origin || origin.x >= cursor.cols || origin.baseY !== cursor.baseY || (!this._hasRepaint && !REPAINT_HINT_RE.test(input.rest))) {
			return MatchResult.Failure;
		}
		const start = input.index;
		const cells = new Map<number, ICellSnapshot>();
		let x = origin.x;
		let positioned = false;
		let returned = false;
		const fail = (): MatchResult.Failure => {
			input.index = start;
			return MatchResult.Failure;
		};
		const settle = () => {
			const end = { ...origin, x };
			let confirmed = 0;
			for (let i = 0; i < this._expected.length && this._expected[i].p.isRepainted?.(origin, cells); i++) {
				const after = this._expected[i].p.cursorAfter;
				if (after && isSameCell(after, end)) {
					confirmed = i + 1;
				}
			}
			// A repaint confirming nothing may recolor text before the cursor, but not change it.
			const unchanged = () => [...cells].every(([column, cell]) => column >= origin.x || (cursor.getCellAt({ ...origin, x: column })?.chars || ' ') === (cell.chars || ' '));
			return confirmed || (x === origin.x && unchanged()) ? { origin, end, attributes, cells, confirmed } : undefined;
		};
		while (!input.eof && input.index - start < cursor.cols * 16) {
			const style = input.eatRe(CSI_STYLE_RE);
			if (style) {
				attributes += style[0];
				continue;
			}
			if (input.eatRe(PREDICTION_OMIT_RE)) {
				continue;
			}
			if (input.eatChar('\r')) {
				x = 0;
				positioned = returned = true;
				continue;
			}
			if (input.eatChar('\b')) {
				x = Math.max(0, x - 1);
				continue;
			}
			if (input.eatRe(/^\x1b\[0?K/)) {
				// Erasing to the right clears fish's autosuggestion; pending predictions there are redrawn.
				for (let column = x; column < cursor.cols; column++) {
					if ((cursor.getCellAt({ ...origin, x: column })?.width ?? 1) !== 1) {
						return fail();
					}
					cells.set(column, { chars: '', attributes, width: 1 });
				}
				continue;
			}
			const move = input.eatRe(/^\x1b\[(?<amount>[0-9]*)(?<direction>[CD])/);
			const position = input.eatRe(/^\x1b\[(?<row>[0-9]*)(?:;(?<column>[0-9]*))?H/);
			if (move || position) {
				if (position && (Number(position.groups!.row) || 1) - 1 !== origin.y) {
					return fail();
				}
				x = position
					? (Number(position.groups!.column) || 1) - 1
					: x + (Number(move!.groups!.amount) || 1) * (move!.groups!.direction === 'C' ? 1 : -1);
				if (x < 0 || x >= cursor.cols) {
					return fail();
				}
				positioned = true;
				const settled = settle();
				// Only absolute positioning may precede the repaint; fish's \r CSI n C returns to its cursor.
				if (settled || cells.size || (move && returned)) {
					return settled ?? fail();
				}
				continue;
			}
			const char = input.eatCharCode(32, 127);
			if (char === undefined || x >= cursor.cols || cursor.getCellAt({ ...origin, x })?.width !== 1) {
				return fail();
			}
			cells.set(x, { chars: String.fromCharCode(char), attributes, width: 1 });
			x++;
		}

		const incomplete = input.eof && (this._hasRepaint || (positioned && !cells.size));
		input.index = start;
		return incomplete ? MatchResult.Buffer : MatchResult.Failure;
	}

	/**
	 * Clears any expected predictions and stored state. Should be called when
	 * the pty gives us something we don't recognize.
	 */
	private _clearPredictionState() {
		this._expected = [];
		this.clearCursor();
		this._lookBehind = undefined;
		this._hasRepaint = false;
	}

	/**
	 * Appends a typeahead prediction.
	 */
	addPrediction(buffer: IBuffer, prediction: IPrediction) {
		if (!this._expected.length) {
			// Output or a clear may have moved the cursor since the last prediction
			this._hasRepaint = false;
			this._lookBehind = this._copyLookBehind();
			this._isCursorDoubtful = false;
			this.clearCursor();
		}
		this._expected.push({ gen: this._currentGen, seq: this.inputSeq, p: prediction });

		if (this._currentGen !== this._expected[0].gen) {
			prediction.apply(buffer, this.tentativeCursor(buffer));
			return false;
		}

		const text = prediction.apply(buffer, this.physicalCursor(buffer));
		this._tenativeCursor = undefined; // next read will get or clone the physical cursor

		if (text) {
			// console.log('predict:', JSON.stringify(text));
			this.terminal.write(text);
		}

		return true;
	}

	/**
	 * Appends a prediction followed by a boundary. The predictions applied
	 * after this one will only be displayed after the give prediction matches
	 * pty output/
	 */
	addBoundary(): void;
	addBoundary(buffer: IBuffer, prediction: IPrediction): boolean;
	addBoundary(buffer?: IBuffer, prediction?: IPrediction) {
		let applied = false;
		if (buffer && prediction) {
			// We apply the prediction so that it's matched against, but wrapped
			// in a tentativeboundary so that it doesn't affect the physical cursor.
			// Then we apply it specifically to the tentative cursor.
			applied = this.addPrediction(buffer, new TentativeBoundary(prediction));
			prediction.apply(buffer, this.tentativeCursor(buffer));
		}
		this._currentGen++;
		return applied;
	}

	/**
	 * Peeks the last prediction written.
	 */
	peekEnd(): IPrediction | undefined {
		return this._expected[this._expected.length - 1]?.p;
	}

	/**
	 * Peeks the first pending prediction.
	 */
	peekStart(): IPrediction | undefined {
		return this._expected[0]?.p;
	}

	/**
	 * Current position of the cursor in the terminal.
	 */
	physicalCursor(buffer: IBuffer) {
		if (!this._physicalCursor) {
			this._physicalCursor = new Cursor(this.terminal.rows, this.terminal.cols, buffer);
		}

		return this._physicalCursor;
	}

	/**
	 * Cursor position if all predictions and boundaries that have been inserted
	 * so far turn out to be successfully predicted.
	 */
	tentativeCursor(buffer: IBuffer) {
		if (!this._tenativeCursor) {
			this._tenativeCursor = this.physicalCursor(buffer).clone();
		}

		return this._tenativeCursor;
	}

	clearCursor() {
		this._physicalCursor = undefined;
		this._tenativeCursor = undefined;
	}

	private _getActiveBuffer() {
		const buffer = this.terminal.buffer.active;
		return buffer.type === 'normal' ? buffer : undefined;
	}
}

const foregroundArgs = (cell: XtermAttributes) => {
	const color = cell.getFgColor();
	if (cell.isFgRGB()) {
		return [38, 2, (color >>> 16) & 0xFF, (color >>> 8) & 0xFF, color & 0xFF];
	}
	return cell.isFgPalette() ? [38, 5, color] : [39];
};

/**
 * Gets the escape sequence args to restore state/appearance in the cell.
 */
const attributesToArgs = (cell: XtermAttributes) => {
	if (cell.isAttributeDefault()) { return [0]; }

	const args: SingleOrMany<number>[] = [0];
	if (cell.isBold()) { args.push(1); }
	if (cell.isDim()) { args.push(2); }
	if (cell.isItalic()) { args.push(3); }
	const underlineStyle = cell.getUnderlineStyle();
	if (underlineStyle) {
		args.push(4);
		if (underlineStyle > 1) {
			args.push([underlineStyle]);
		}
	}
	if (cell.isBlink()) { args.push(5); }
	if (cell.isInverse()) { args.push(7); }
	if (cell.isInvisible()) { args.push(8); }
	if (cell.isStrikethrough()) { args.push(9); }
	if (cell.isOverline()) { args.push(53); }

	args.push(...foregroundArgs(cell));

	if (cell.isBgRGB()) { args.push(48, 2, (cell.getBgColor() >>> 16) & 0xFF, (cell.getBgColor() >>> 8) & 0xFF, cell.getBgColor() & 0xFF); }
	if (cell.isBgPalette()) { args.push(48, 5, cell.getBgColor()); }
	if (cell.isBgDefault()) { args.push(49); }

	if (cell.hasExtendedAttrs?.()) {
		if (cell.isUnderlineColorRGB()) { args.push(58, 2, (cell.getUnderlineColor() >>> 16) & 0xFF, (cell.getUnderlineColor() >>> 8) & 0xFF, cell.getUnderlineColor() & 0xFF); }
		if (cell.isUnderlineColorPalette()) { args.push(58, 5, cell.getUnderlineColor()); }
	}

	return args;
};

const styleArgsToSeq = (args: ReadonlyArray<SingleOrMany<number>>) => {
	let params = '';
	for (const arg of args) {
		if (isNumber(arg)) {
			params += `${params ? ';' : ''}${arg}`;
		} else {
			params += `:${arg.map(value => value === -1 ? '' : value).join(':')}`;
		}
	}
	return `${VT.Csi}${params}m`;
};

/**
 * Gets the escape sequence to restore state/appearance in the cell.
 */
const attributesToSeq = (cell: XtermAttributes) => styleArgsToSeq(attributesToArgs(cell));

/**
 * Holds the local echo style. Predicted characters restore the attribute it
 * changes from the parsed pen, which predictions are only made against once
 * authoritative output has been parsed.
 */
class TypeAheadStyle {
	apply!: string;
	private _applyArgs!: number[];

	private get _pen() {
		return core(this._terminal)._inputHandler._curAttrData;
	}

	get currentAttributes(): string {
		return attributesToSeq(this._pen);
	}

	get undo(): string {
		const pen = this._pen;
		switch (this._applyArgs[0]) {
			case 1:
			case 2:
				return styleArgsToSeq([22, ...(pen.isBold() ? [1] : []), ...(pen.isDim() ? [2] : [])]);
			case 3:
				return styleArgsToSeq([pen.isItalic() ? 3 : 23]);
			case 4: {
				const style = pen.getUnderlineStyle();
				return styleArgsToSeq(style ? [4, [style]] : [24]);
			}
			case 7:
				return styleArgsToSeq([pen.isInverse() ? 7 : 27]);
			default:
				return styleArgsToSeq(foregroundArgs(pen));
		}
	}

	constructor(value: ITerminalTypeAheadConfiguration['localEchoStyle'], private readonly _terminal: Terminal) {
		this.onUpdate(value);
	}

	/**
	 * Updates the current typeahead style.
	 */
	onUpdate(style: ITerminalTypeAheadConfiguration['localEchoStyle']) {
		this._applyArgs = this._getArgs(style);
		this.apply = styleArgsToSeq(this._applyArgs);
	}

	private _getArgs(style: ITerminalTypeAheadConfiguration['localEchoStyle']): number[] {
		switch (style) {
			case 'bold':
				return [1];
			case 'dim':
				return [2];
			case 'italic':
				return [3];
			case 'underlined':
				return [4];
			case 'inverted':
				return [7];
			default: {
				let color: Color;
				try {
					color = Color.fromHex(style);
				} catch {
					color = new Color(new RGBA(255, 0, 0, 1));
				}

				const { r, g, b } = color.rgba;
				return [38, 2, r, g, b];
			}
		}
	}
}

export class TypeAheadAddon extends Disposable implements ITerminalAddon {
	private _typeaheadStyle?: TypeAheadStyle;
	protected _lastRow?: { y: number; startingX: number; endingX: number };
	private readonly _lastRowMarker = this._register(new MutableDisposable<IMarker>());
	protected _timeline?: PredictionTimeline;

	/** Whether xterm.js signaled that the next data event is user input rather than data the terminal sends on its own. */
	private _isUserInput = false;
	private readonly _gate = new TerminalEchoGate();

	constructor(
		private _processManager: ITerminalProcessManager,
		@IConfigurationService private readonly _configurationService: IConfigurationService,
	) {
		super();
	}

	override dispose(): void {
		this._timeline?.undoAllPredictions(true);
		super.dispose();
	}

	activate(terminal: Terminal): void {
		const style = this._typeaheadStyle = new TypeAheadStyle(this._configurationService.getValue<ITerminalTypeAheadConfiguration>(TERMINAL_CONFIG_SECTION).localEchoStyle, terminal);
		const timeline = this._timeline = this._register(new PredictionTimeline(terminal, this._typeaheadStyle, this._gate));
		this._gate.handleReport(this._processManager.echoReport);

		// xterm.js signals typed, pasted and composed input right before its data event, but not replies to terminal queries.
		this._register(core(terminal).coreService.onUserInput(() => {
			this._isUserInput = true;
		}));
		this._register(this._processManager.onDidWriteInput(({ data, seq }) => this._onUserData(data, seq)));
		// The shell draws its line again after a resize, and in-flight echoes are for the old size
		this._register(terminal.onResize(() => {
			this._lastRow = undefined;
			timeline.doubtAllInput();
		}));
		this._register(this._configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(TERMINAL_CONFIG_SECTION)) {
				style.onUpdate(this._configurationService.getValue<ITerminalTypeAheadConfiguration>(TERMINAL_CONFIG_SECTION).localEchoStyle);
			}
		}));
		this._register(this._processManager.onBeforeProcessData(e => this._onBeforeProcessData(e)));
		this._register(this._processManager.onDidReportEcho(report => {
			const couldDraw = this._gate.canDraw;
			const wasShellReading = this._gate.isShellReading;
			this._gate.handleReport(report);
			if (!report || this._gate.isHidden) {
				timeline.undoAllPredictions();
			} else if (couldDraw && !this._gate.canDraw) {
				timeline.discardPredictions();
			}
			if (!wasShellReading && this._gate.isShellReading) {
				timeline.doubtAcknowledgedInput();
			}
		}));
		this._register(this._processManager.onDidInputAck(ack => {
			this._gate.handleAck(ack);
			timeline.acknowledgeInput(ack.seq, !!ack.failed || ack.controlInputs !== undefined);
		}));

		// Input sent before the addon was loaded can still be echoed
		if (this._processManager.pendingInputSeq !== undefined) {
			timeline.inputSeq = this._processManager.pendingInputSeq;
			this._gate.handleUnknownInput(timeline.inputSeq);
			timeline.expectUnknownInput(timeline.inputSeq);
		}
	}

	/** Called before lines are moved by something other than output, such as a clear or a resize. */
	handleWillMoveLines() {
		this._timeline?.discardPredictions();
	}

	handleDidClear() {
		if (this._gate.canDraw && this._timeline?.length) {
			this._timeline.drawPendingCharacters();
		}
	}

	reset() {
		this._lastRow = undefined;
		this._lastRowMarker.clear();
		this._timeline?.resetCursorVisibility();
	}

	/**
	 * Input sent without a prediction still reaches the pty, so later
	 * predictions stay hidden until its echo arrives.
	 */
	private _waitForUnpredictedInput(timeline: PredictionTimeline, data: string, isUserInput: boolean) {
		// Data the terminal sends on its own, like replies to terminal queries, is consumed by the shell without an echo.
		if (!isUserInput) {
			return;
		}
		const buffer = timeline.terminal.buffer.active;
		if (PRINTABLE_INPUT_RE.test(data)) {
			for (const char of data) {
				timeline.addBoundary(buffer, new UnpredictedInputBoundary(new CharacterPrediction(this._typeaheadStyle!, char)));
			}
		} else {
			timeline.addBoundary(buffer, new UnpredictedInputBoundary());
		}
	}

	private _onUserData(data: string, seq: number): void {
		// Consumed first, so replies sent while this input is handled are not mistaken for user input.
		const isUserInput = this._isUserInput;
		this._isUserInput = false;
		// What comes before a control character, such as Enter, may still be drawn.
		const canDraw = this._gate.canDraw;
		const isWaiting = this._gate.isWaiting;
		this._gate.handleInput(data, seq, isUserInput);
		if (!this._timeline) {
			return;
		}
		this._timeline.inputSeq = seq;
		if (isControlInput(data)) {
			this._timeline.controlSeq = seq;
		}
		if (this._gate.isHidden) {
			return;
		}
		if (this._timeline.terminal.buffer.active.type !== 'normal') {
			// It can be echoed after the program has closed the alternate buffer
			if (isUserInput) {
				this._timeline.expectUnknownInput(seq);
			}
			return;
		}

		const terminal = this._timeline.terminal;
		const pen = core(terminal)._inputHandler._curAttrData;
		// Predictions assume characters overwrite cells and wrap at the right margin.
		const isSupported = !terminal.modes.insertMode && terminal.modes.wraparoundMode
			// xterm.js can restore (DECRC, ?1049l) an underline flag without its extended style; no SGR reproduces that pen.
			&& (!pen.isUnderline() || !!pen.getUnderlineStyle());
		if (canDraw && isSupported && this._timeline.hasUndrawnCharacters) {
			this._timeline.drawPendingCharacters();
		}
		if (this._timeline.hasIncompleteInput || this._timeline.hasUnpredictedInput) {
			this._waitForUnpredictedInput(this._timeline, data, isUserInput);
			return;
		}

		// console.log('user data:', JSON.stringify(data));

		if (!isSupported) {
			this._waitForUnpredictedInput(this._timeline, data, isUserInput);
			return;
		}
		// Without evidence of an echo, only characters are predicted. They are drawn once the first one is echoed.
		if (!canDraw && (isWaiting || !PRINTABLE_INPUT_RE.test(data))) {
			this._waitForUnpredictedInput(this._timeline, data, isUserInput);
			return;
		}
		const buffer = terminal.buffer.active;

		// A virtual cursor covers pending prediction writes, not unparsed authoritative cursor/style changes.
		if (!this._timeline.canPredict) {
			this._waitForUnpredictedInput(this._timeline, data, isUserInput);
			return;
		}

		if (canDraw && this._timeline.length === 0 && isAtLineStart(buffer)) {
			this._waitForUnpredictedInput(this._timeline, data, isUserInput);
			return;
		}

		// An untracked pending wrap cannot be restored with an absolute cursor move.
		if (buffer.cursorX >= terminal.cols && this._timeline.length === 0) {
			this._waitForUnpredictedInput(this._timeline, data, isUserInput);
			return;
		}

		// the following code guards the terminal prompt to avoid being able to
		// arrow or backspace-into the prompt. Record the lowest X value at which
		// the user gave input, and mark all additions before that as tentative.
		const actualY = buffer.baseY + buffer.cursorY;
		const marker = this._lastRowMarker.value;
		if (actualY !== this._lastRow?.y || marker?.isDisposed || (marker && marker.line !== actualY)) {
			this._lastRow = { y: actualY, startingX: buffer.cursorX, endingX: buffer.cursorX };
			this._lastRowMarker.value = terminal.registerMarker(0);
		} else {
			this._lastRow.startingX = Math.min(this._lastRow.startingX, buffer.cursorX);
			this._lastRow.endingX = Math.max(this._lastRow.endingX, this._timeline.physicalCursor(buffer).x);
		}
		if (!canDraw) {
			this._timeline.deferPredictions();
		}

		const addNavigating = (p: CursorMovePrediction) => {
			const cursor = this._timeline!.tentativeCursor(buffer);
			const target = p.getTarget(buffer, cursor).x;
			if (target === cursor.x) {
				return;
			}
			if (target < this._lastRow!.startingX || target > this._lastRow!.endingX) {
				this._timeline!.addBoundary(buffer, p);
			} else {
				this._timeline!.addPrediction(buffer, p);
			}
		};

		/** @see https://github.com/xtermjs/xterm.js/blob/1913e9512c048e3cf56bb5f5df51bfff6899c184/src/common/input/Keyboard.ts */
		const reader = new StringReader(data);
		while (reader.remaining > 0) {
			if (reader.eatCharCode(127)) { // backspace
				const cursor = this._timeline.tentativeCursor(buffer);
				if (cursor.getCell(cursor.x > 0 ? -1 : 0)?.width === 0) {
					this._timeline.addBoundary(buffer, new HardBoundary());
					break;
				}
				const previous = this._timeline.peekEnd();
				if (previous && previous instanceof CharacterPrediction) {
					this._timeline.addBoundary();
				}

				if (this._timeline.tentativeCursor(buffer).x <= this._lastRow.startingX) {
					this._timeline.addBoundary(buffer, new BackspacePrediction(this._timeline.terminal));
				} else {
					// Backspace decrements our ability to go right.
					this._lastRow.endingX--;
					this._timeline.addPrediction(buffer, new BackspacePrediction(this._timeline.terminal));
				}

				continue;
			}

			if (reader.eatCharCode(32, 127)) { // alphanum
				if (this._timeline.tentativeCursor(buffer).getCell()?.width === 0) {
					this._timeline.addBoundary(buffer, new HardBoundary());
					break;
				}
				const char = data[reader.index - 1];
				const prediction = new CharacterPrediction(this._typeaheadStyle!, char);
				if (!canDraw && !this._timeline.length) {
					this._timeline.addBoundary(buffer, prediction);
				} else {
					this._timeline.addPrediction(buffer, prediction);
				}

				this._lastRow.endingX = Math.max(this._lastRow.endingX, this._timeline.tentativeCursor(buffer).x);
				if (this._timeline.tentativeCursor(buffer).x >= terminal.cols) {
					this._timeline.addBoundary(buffer, new LinewrapPrediction());
				}
				continue;
			}

			const cursorMv = reader.eatRe(CSI_MOVE_RE);
			if (cursorMv) {
				const direction = cursorMv[3] as CursorMoveDirection;
				const p = new CursorMovePrediction(direction, !!cursorMv[2], Number(cursorMv[1]) || 1);
				addNavigating(p);
				continue;
			}

			if (reader.eatStr(`${VT.Esc}f`)) {
				addNavigating(new CursorMovePrediction(CursorMoveDirection.Forwards, true, 1));
				continue;
			}

			if (reader.eatStr(`${VT.Esc}b`)) {
				addNavigating(new CursorMovePrediction(CursorMoveDirection.Back, true, 1));
				continue;
			}

			if (reader.eatChar('\r') && this._timeline.tentativeCursor(buffer).y < terminal.rows - 1) {
				this._timeline.addPrediction(buffer, new NewlinePrediction());
				// Whatever follows Enter must not be drawn.
				break;
			}

			// something else
			this._timeline.addBoundary(buffer, new HardBoundary());
			break;
		}
	}

	private _onBeforeProcessData(event: IBeforeProcessDataEvent): void {
		if (!this._timeline) {
			return;
		}

		// console.log('incoming data:', JSON.stringify(event.data));
		this._gate.handleOutput(event.data);
		event.data = this._timeline.beforeServerInput(event.data);
		// console.log('emitted data:', JSON.stringify(event.data));
	}
}
