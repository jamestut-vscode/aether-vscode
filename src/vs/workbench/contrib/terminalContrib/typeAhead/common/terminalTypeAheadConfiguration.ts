/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IStringDictionary } from '../../../../../base/common/collections.js';
import { localize } from '../../../../../nls.js';
import type { IConfigurationPropertySchema } from '../../../../../platform/configuration/common/configurationRegistry.js';

export const enum TerminalTypeAheadSettingId {
	LocalEchoEnabled = 'terminal.integrated.localEchoEnabled',
	LocalEchoStyle = 'terminal.integrated.localEchoStyle',
}

export interface ITerminalTypeAheadConfiguration {
	localEchoEnabled: 'on' | 'off';
	localEchoStyle: 'bold' | 'dim' | 'italic' | 'underlined' | 'inverted' | string;
}

export const terminalTypeAheadConfiguration: IStringDictionary<IConfigurationPropertySchema> = {
	[TerminalTypeAheadSettingId.LocalEchoEnabled]: {
		description: localize('terminal.integrated.localEchoEnabled', "Whether to show typed text in remote terminals before the server has echoed it. Local terminals never use local echo."),
		type: 'string',
		enum: ['on', 'off'],
		enumDescriptions: [
			localize('terminal.integrated.localEchoEnabled.on', "Enabled for remote terminals"),
			localize('terminal.integrated.localEchoEnabled.off', "Always disabled")
		],
		default: 'on',
		tags: ['preview'],
	},
	[TerminalTypeAheadSettingId.LocalEchoStyle]: {
		description: localize('terminal.integrated.localEchoStyle', "Terminal style of locally echoed text; either a font style or an RGB color."),
		default: 'dim',
		anyOf: [
			{
				enum: ['bold', 'dim', 'italic', 'underlined', 'inverted', '#ff0000'],
			},
			{
				type: 'string',
				format: 'color-hex',
			}
		],
		tags: ['preview'],
	},
};
