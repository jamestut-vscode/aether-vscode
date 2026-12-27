/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Terminal } from '@xterm/xterm';
import { $, append, getWindow, reset } from '../../../../../base/browser/dom.js';
import { Color } from '../../../../../base/common/color.js';
import { Disposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import type { IXtermCore, XtermAttributes } from '../../../terminal/browser/xterm-private.js';
import { cursorPosition, type ILocalEchoCell, type ILocalEchoLine } from './localEchoLine.js';

/**
 * Draws a line over the terminal. Its cells are opaque, which also hides the cursor of the terminal.
 */
export class LocalEchoLayer extends Disposable {

	private readonly _element = $('.terminal-local-echo', { 'aria-hidden': 'true' });

	constructor(private readonly _terminal: Terminal) {
		super();
		// Above the text, selection and links of xterm.js, below the text of an input method
		this._element.style.cssText = 'position: absolute; inset: 0; z-index: 3; overflow: hidden; pointer-events: none; white-space: pre; font-kerning: none; font-variant-ligatures: none;';
		this._register(toDisposable(() => this._element.remove()));
	}

	draw(line: ILocalEchoLine | undefined, style: string): void {
		if (!line) {
			this._element.remove();
			return;
		}
		const screen = this._terminal.element?.querySelector<HTMLElement>('.xterm-screen');
		const size = this._terminal.dimensions?.css.cell;
		const core = (this._terminal as Terminal & { _core: IXtermCore })._core;
		const colors = core._themeService?.colors;
		if (!screen || !size || !colors) {
			return;
		}
		const { cols, rows, options, buffer } = this._terminal;
		this._element.style.fontFamily = options.fontFamily ?? '';
		this._element.style.fontSize = `${options.fontSize}px`;
		this._element.style.lineHeight = `${size.height}px`;
		const realCursor = cursorPosition(this._terminal) - (buffer.active.cursorX === cols ? 1 : 0);
		const pixel = 1 / getWindow(screen).devicePixelRatio;
		const cells: HTMLElement[] = [];
		for (const cell of line.cells) {
			const row = Math.floor(cell.position / cols) - buffer.active.viewportY;
			if (row < 0 || row >= rows) {
				continue;
			}
			const element = $('span', undefined, cell.chars);
			element.style.cssText = `position: absolute; overflow: hidden; top: ${row * size.height}px; left: ${cell.position % cols * size.width}px; width: ${cell.width * size.width}px; height: ${size.height}px;`;
			const background = this._applyColors(element, cell, style, core, colors);
			if (cell.position === line.cursor && this._terminal.modes.showCursor) {
				this._applyCursor(element, core, colors);
			}
			// Edges are not always on whole pixels. Close the gap to the next cell, and hide all of the real cursor.
			const isOverCursor = cell.position <= realCursor && realCursor < cell.position + cell.width;
			const edge = `${isOverCursor ? `0 0 0 ${pixel}px` : `${pixel}px 0`} ${background}`;
			element.style.boxShadow = element.style.boxShadow ? `${element.style.boxShadow}, ${edge}` : edge;
			element.style.zIndex = isOverCursor ? '-1' : '';
			cells.push(element);
		}
		reset(this._element, ...cells);
		if (this._element.parentElement !== screen) {
			append(screen, this._element);
		}
	}

	private _applyColors(element: HTMLElement, cell: ILocalEchoCell, style: string, core: IXtermCore, colors: IXtermColors): string {
		const options = this._terminal.options;
		let foreground = colors.foreground.css;
		let background = colors.background.css;
		const is = { bold: false, dim: false, italic: false, underlined: false, inverted: false };
		// A predicted character looks like what the program would print next
		const attributes: XtermAttributes | undefined = cell.isPredicted ? core._inputHandler._curAttrData : cell.cell;
		if (attributes) {
			is.bold = !!attributes.isBold();
			is.dim = !!attributes.isDim();
			is.italic = !!attributes.isItalic();
			is.underlined = !!attributes.isUnderline();
			is.inverted = !!attributes.isInverse();
			if (attributes.isFgRGB()) {
				foreground = toCss(attributes.getFgColor());
			} else if (attributes.isFgPalette()) {
				const color = attributes.getFgColor();
				foreground = colors.ansi[is.bold && color < 8 && options.drawBoldTextInBrightColors ? color + 8 : color].css;
			}
			if (attributes.isBgRGB()) {
				background = toCss(attributes.getBgColor());
			} else if (attributes.isBgPalette()) {
				background = colors.ansi[attributes.getBgColor()].css;
			}
		}
		if (cell.isPredicted) {
			if (style in is) {
				is[style as keyof typeof is] = true;
			} else {
				foreground = style;
			}
		}
		if (is.inverted) {
			[foreground, background] = [background, foreground];
		}
		// The same as in xterm.js, which leaves out Powerline and box drawing characters
		const ratio = /[\u2500-\u259f\ue0a4-\ue0d6]/.test(cell.chars) ? 1 : (options.minimumContrastRatio ?? 1) / (is.dim ? 2 : 1);
		const color = Color.Format.CSS.parse(foreground);
		const readable = color && Color.Format.CSS.parse(background)?.ensureConstrast(color, ratio);
		if (readable && readable !== color) {
			foreground = readable.toString();
		} else if (is.dim) {
			foreground = `color-mix(in srgb, ${foreground}, ${background})`;
		}
		element.style.color = foreground;
		element.style.backgroundColor = background;
		element.style.fontWeight = String((is.bold ? options.fontWeightBold : options.fontWeight) ?? '');
		element.style.fontStyle = is.italic ? 'italic' : '';
		element.style.textDecoration = is.underlined ? 'underline' : '';
		return background;
	}

	private _applyCursor(element: HTMLElement, core: IXtermCore, colors: IXtermColors): void {
		const { cursorStyle, cursorInactiveStyle, cursorWidth } = this._terminal.options;
		const hasFocus = this._terminal.element?.classList.contains('focus');
		const color = colors.cursor.css;
		switch (hasFocus ? core.coreService.decPrivateModes.cursorStyle ?? cursorStyle : cursorInactiveStyle) {
			case 'block':
				element.style.backgroundColor = color;
				element.style.color = colors.cursorAccent.css;
				break;
			case 'bar':
				element.style.boxShadow = `inset ${cursorWidth}px 0 ${color}`;
				break;
			case 'underline':
				element.style.boxShadow = `inset 0 -1px ${color}`;
				break;
			case 'outline':
				element.style.boxShadow = `inset 0 0 0 1px ${color}`;
				break;
		}
	}
}

type IXtermColors = NonNullable<IXtermCore['_themeService']>['colors'];

function toCss(rgb: number): string {
	return `#${rgb.toString(16).padStart(6, '0')}`;
}
