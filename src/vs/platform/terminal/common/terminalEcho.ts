/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What the backend knows about the echo of typed characters.
 */
export const enum TerminalEchoState {
	/** The tty hides input (`ICANON` without `ECHO`), such as at a password prompt. */
	Off = 'off',
	/** Not known, only the output of the terminal can show whether characters are echoed. */
	Confirm = 'confirm',
	/** The line editor of the terminal's own shell reads the input, it echoes characters. */
	On = 'on'
}

export interface ITerminalEchoReport {
	readonly state: TerminalEchoState;
	/**
	 * The number of control inputs (see {@link isControlInput}) the state accounts for: its check
	 * started long enough after the backend received that many.
	 */
	readonly controlInputs: number;
}

/** Replies to queries that are control strings, whose terminator is not a key. */
const CONTROL_STRING_RE = /\x1b[\]P_^X][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g;

/**
 * Control characters except those that only edit the line: Tab, Backspace, Esc and
 * Ctrl+A/B/E/F/K/L/N/P/U/W/Y. The sequences are keys in the kitty and modifyOtherKeys encodings.
 */
const CONTROL_INPUT_RE = /[\x00\x03\x04\x07\n\r\x0f\x11-\x14\x16\x18\x1a\x1c-\x1f]|\x1b\[(?:[0-9:;]+u|27;[0-9]+;[0-9]+~)/;

/**
 * Whether the input has a key like Enter or Ctrl+C, after which another program may read the
 * input. The client and the backend have to agree on this.
 */
export function isControlInput(data: string): boolean {
	return CONTROL_INPUT_RE.test(data.replace(CONTROL_STRING_RE, ''));
}
