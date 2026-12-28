/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Terminal as RawXtermTerminal } from '@xterm/xterm';
import { DisposableStore, MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { ITerminalContribution, IXtermTerminal } from '../../../terminal/browser/terminal.js';
import { registerTerminalContribution, type ITerminalContributionContext } from '../../../terminal/browser/terminalExtensions.js';
import { TERMINAL_CONFIG_SECTION } from '../../../terminal/common/terminal.js';
import { TerminalTypeAheadSettingId, type ITerminalTypeAheadConfiguration } from '../common/terminalTypeAheadConfiguration.js';
import { LocalEchoLayer } from './localEchoLayer.js';
import { predictLine } from './localEchoLine.js';
import { LocalEchoSession } from './localEchoSession.js';

class TerminalTypeAheadContribution extends DisposableStore implements ITerminalContribution {
	static readonly ID = 'terminal.typeAhead';

	private readonly _localEcho = this.add(new MutableDisposable());

	constructor(
		private readonly _ctx: ITerminalContributionContext,
		@IConfigurationService private readonly _configurationService: IConfigurationService
	) {
		super();
	}

	xtermReady(xterm: IXtermTerminal & { raw: RawXtermTerminal }): void {
		this._update(xterm.raw);
		this.add(this._configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(TerminalTypeAheadSettingId.LocalEchoEnabled) || e.affectsConfiguration(TerminalTypeAheadSettingId.LocalEchoStyle)) {
				this._update(xterm.raw);
			}
		}));
	}

	private _update(terminal: RawXtermTerminal): void {
		this._localEcho.clear();
		const { localEchoEnabled, localEchoStyle } = this._configurationService.getValue<ITerminalTypeAheadConfiguration>(TERMINAL_CONFIG_SECTION);
		const processManager = this._ctx.processManager;
		if (localEchoEnabled !== 'on' || !processManager.remoteAuthority) {
			return;
		}
		const store = new DisposableStore();
		this._localEcho.value = store;
		const session = store.add(new LocalEchoSession(terminal));
		const layer = store.add(new LocalEchoLayer(terminal));
		const draw = () => {
			// In both cases the terminal shows an older state than its buffer has, and there is
			// another call when that is over
			if (!session.isComparing && !terminal.modes.synchronizedOutputMode) {
				const text = session.getText();
				layer.draw(text && predictLine(terminal, text), localEchoStyle);
			}
		};
		store.add(session.onDidChange(draw));
		// Fires before the browser shows the frame, also for scrolling, resizing and new colors
		store.add(terminal.onRender(draw));
		store.add(processManager.onWillWriteInput(e => session.handleInput(e)));
		store.add(processManager.onBeforeProcessData(e => {
			if (e.echo) {
				session.handleBeforeData();
			}
		}));
		store.add(processManager.onProcessEcho(e => session.handleEcho(e)));
		store.add(processManager.onProcessReplayComplete(() => session.hold()));
		store.add(processManager.onProcessReady(() => session.reset()));
		store.add(processManager.onProcessExit(() => session.reset()));
	}
}

registerTerminalContribution(TerminalTypeAheadContribution.ID, TerminalTypeAheadContribution);
