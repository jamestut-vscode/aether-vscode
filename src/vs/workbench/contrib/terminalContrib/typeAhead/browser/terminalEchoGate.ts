/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isControlInput, TerminalEchoState, type ITerminalEchoReport } from '../../../../../platform/terminal/common/terminalEcho.js';
import type { ITerminalInputAck } from '../../../terminal/common/terminal.js';

/** Bound on the typed characters remembered until their echo arrives. */
const MAX_UNECHOED_LENGTH = 4096;

/** Input made only of printable ASCII, which is echoed one character per key. */
export const PRINTABLE_INPUT_RE = /^[\x20-\x7e]+$/;

/** Keys that end the input line, which moves the cursor to a new one. */
const END_OF_LINE_RE = /[\n\r\x03\x04\x1a\x1c]/;

const LEADING_STYLES_RE = /^(?:\x1b\[[0-9;:]*m)+/;
const LEADING_TEXT_RE = /^[\x20-\x7e]+/;

/**
 * Decides whether typed characters may be drawn before the server has echoed them. Characters that
 * are not echoed, such as passwords, must never be, so every doubt means not to draw.
 */
export class TerminalEchoGate {

	private _report: ITerminalEchoReport | undefined;

	/** Sequence number of the last control input sent. */
	private _controlSeq = 0;
	/** Sequence number of the last input that the backend has replied to. */
	private _ackedSeq = 0;
	/** The number of control inputs that a report has to account for. */
	private _requiredControlInputs = 0;

	/** Whether the server has echoed a typed character on the current input line. */
	private _isEchoSeen = false;
	/** Whether the server has yet to move to a new line, until then its output can be an echo of the previous one. */
	private _isAwaitingNewLine = false;
	/** Characters typed since the last control input whose echo has not arrived, also those the backend has replied to. */
	private _unechoed = '';
	/** Whether a key other than a character was typed, so the next output can be any text. */
	private _isAwaitingOutput = false;

	/** Whether the server reports that input is hidden, for the program that reads the next key. */
	get isHidden(): boolean {
		return this._report?.state === TerminalEchoState.Off && !this.isWaiting;
	}

	/** Whether the shell of the terminal reads the input and has done so since the last control input. */
	get isShellReading(): boolean {
		return this._report?.state === TerminalEchoState.On && !this.isWaiting;
	}

	/** Whether the server has not reported the state after the last control input yet. */
	get isWaiting(): boolean {
		return this._ackedSeq < this._controlSeq || (this._report?.controlInputs ?? 0) < this._requiredControlInputs;
	}

	get canDraw(): boolean {
		if (this.isWaiting) {
			return false;
		}
		switch (this._report?.state) {
			case TerminalEchoState.On: return true;
			case TerminalEchoState.Off: return false;
			default: return this._isEchoSeen;
		}
	}

	/** Handles a report, or undefined for a new process, which counts control inputs from 0 again. */
	handleReport(report: ITerminalEchoReport | undefined): void {
		this._report = report;
		if (!report) {
			this._requiredControlInputs = 0;
			this._isEchoSeen = false;
			this._unechoed = '';
		}
	}

	handleAck({ seq, controlInputs, failed }: ITerminalInputAck): void {
		this._ackedSeq = Math.max(this._ackedSeq, seq);
		if (failed) {
			// The process may have received it, so only a report for a later control input counts
			controlInputs = Math.max(this._requiredControlInputs, this._report?.controlInputs ?? 0) + 1;
		}
		this._requiredControlInputs = Math.max(this._requiredControlInputs, controlInputs ?? 0);
	}

	handleInput(data: string, seq: number, isUserInput: boolean): void {
		if (isControlInput(data)) {
			this._controlSeq = seq;
			this._isEchoSeen = false;
			this._unechoed = '';
			this._isAwaitingOutput = true;
			this._isAwaitingNewLine ||= END_OF_LINE_RE.test(data);
		} else if (PRINTABLE_INPUT_RE.test(data)) {
			this._unechoed += data;
			if (this._unechoed.length > MAX_UNECHOED_LENGTH) {
				this._unechoed = '';
				this._isAwaitingOutput = true;
			}
		} else if (isUserInput && data !== '\x7f') {
			this._isAwaitingOutput = true;
		}
	}

	/** Called when a character was confirmed by a repaint of its line. */
	handleRepaintedCharacter(): void {
		this._unechoed = this._unechoed.slice(1);
		this._setEchoSeen();
	}

	/** Handles input up to `seq` that was sent before, which can include control inputs. */
	handleUnknownInput(seq: number): void {
		this._controlSeq = seq;
	}

	/** Requires a new echo as evidence, of one of the characters that are still expected. */
	resetEvidence(unechoed: string): void {
		this._isEchoSeen = false;
		this._unechoed = unechoed;
	}

	/** Handles output of the server, before anything is changed in it. */
	handleOutput(data: string): void {
		if (data.includes('\n')) {
			// A new line, which can be the one of a password prompt
			this._isEchoSeen = false;
			this._isAwaitingNewLine = false;
			this._isAwaitingOutput = false;
			this._unechoed = '';
			return;
		}
		const unstyled = data.replace(LEADING_STYLES_RE, '');
		if (!unstyled) {
			return;
		}
		const isAwaitingOutput = this._isAwaitingOutput;
		this._isAwaitingOutput = false;
		const text = LEADING_TEXT_RE.exec(unstyled)?.[0];
		if (!text) {
			return;
		}
		// Only the start counts and all of the text has to match, as a prompt can contain what was typed
		if (this._unechoed.startsWith(text)) {
			this._unechoed = this._unechoed.slice(text.length);
			this._setEchoSeen();
			return;
		}
		// Text after the character is the rest of the line when typing inside of it. Earlier
		// characters can have been echoed in other ways, such as by zsh with a leading backspace.
		const index = this._unechoed.indexOf(text[0]);
		if (index !== -1) {
			this._unechoed = this._unechoed.slice(index + 1);
		} else if (this._unechoed || (!isAwaitingOutput && unstyled === data)) {
			// Text that no key caused can be a prompt. Styled text can be a late autosuggestion.
			this._isEchoSeen = false;
			this._unechoed = '';
		}
	}

	private _setEchoSeen(): void {
		// Output before that can still be the echo of what was typed before the control input
		if (this._ackedSeq >= this._controlSeq && !this._isAwaitingNewLine) {
			this._isEchoSeen = true;
		}
	}
}
