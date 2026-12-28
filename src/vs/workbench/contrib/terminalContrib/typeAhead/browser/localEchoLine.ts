/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IBufferCell, Terminal } from '@xterm/xterm';

// A position is `line * cols + column`. The end of a line is the same position as the start of the
// next one, which is where text goes on when it wraps.

/** The effect of keys at the cursor */
export interface ILocalEchoText {
	/** How many columns before the cursor go away */
	readonly erased: number;
	/** What is inserted after that */
	readonly characters: readonly { readonly chars: string; readonly width: number }[];
}

export interface ILocalEchoCell {
	readonly position: number;
	readonly chars: string;
	readonly width: number;
	/** The cell of the terminal, undefined for a character that is only predicted and for a blank */
	readonly cell?: IBufferCell;
	readonly isPredicted?: boolean;
}

export interface ILocalEchoLine {
	/** The cells to draw over the terminal, without gaps. They always cover its cursor. */
	readonly cells: readonly ILocalEchoCell[];
	readonly cursor: number;
}

export function cursorPosition(terminal: Terminal): number {
	const buffer = terminal.buffer.active;
	return (buffer.baseY + buffer.cursorY) * terminal.cols + buffer.cursorX;
}

/** Where a character goes. A wide one does not fit into the last column. */
export function cellPosition(position: number, width: number, cols: number): number {
	const column = position % cols;
	return column + width > cols ? position + cols - column : position;
}

/** The part of the cursor's row that is before the cursor */
export interface ILocalEchoRow {
	readonly cols: number;
	/** Of each cell. The second one of a wide character has the width 0. */
	readonly widths: readonly number[];
}

export function rowBeforeCursor(terminal: Terminal): ILocalEchoRow {
	const x = terminal.buffer.active.cursorX;
	const start = cursorPosition(terminal) - x;
	return { cols: terminal.cols, widths: Array.from({ length: x }, (_, i) => getCell(terminal, start + i)?.getWidth() ?? 1) };
}

function getCell(terminal: Terminal, position: number): IBufferCell | undefined {
	return terminal.buffer.active.getLine(Math.floor(position / terminal.cols))?.getCell(position % terminal.cols);
}

/** Applies the text to the line of the cursor as it is now. */
export function predictLine(terminal: Terminal, text: ILocalEchoText): ILocalEchoLine {
	const cols = terminal.cols;
	const buffer = terminal.buffer.active;
	const realCursor = cursorPosition(terminal);

	// The rest of the line ends at the first cell that nothing was written to, so that a prompt on
	// the right side stays where it is
	const rest: ILocalEchoCell[] = [];
	let restEnd = realCursor;
	while (restEnd % cols !== 0 || restEnd === realCursor && buffer.cursorX === 0 || buffer.getLine(restEnd / cols)?.isWrapped) {
		const cell = getCell(terminal, restEnd);
		if (!cell?.getChars()) {
			break;
		}
		rest.push({ position: restEnd, chars: cell.getChars(), width: cell.getWidth(), cell });
		restEnd += Math.max(cell.getWidth(), 1);
	}

	const cells: ILocalEchoCell[] = [];
	let position = realCursor - text.erased;
	// The terminal draws a cursor after the last column over it
	const isPastLastColumn = buffer.cursorX === cols;
	if (isPastLastColumn) {
		const last = realCursor - (getCell(terminal, realCursor - 1)?.getWidth() === 0 ? 2 : 1);
		const cell = getCell(terminal, last);
		cells.push({ position: last, chars: cell?.getChars() ?? '', width: realCursor - last, cell });
	}
	const add = (cell: Omit<ILocalEchoCell, 'position'>) => {
		const next = cellPosition(position, cell.width, cols);
		while (position < next) {
			cells.push({ position: position++, chars: '', width: 1 });
		}
		cells.push({ ...cell, position });
		position += cell.width;
	};
	for (const { chars, width } of text.characters) {
		add({ chars, width, isPredicted: true });
	}
	const cursor = position;
	for (const cell of rest) {
		add(cell);
	}
	while (position <= Math.max(restEnd - 1, isPastLastColumn ? 0 : realCursor, cursor)) {
		add({ chars: '', width: 1 });
	}
	return { cells, cursor };
}
