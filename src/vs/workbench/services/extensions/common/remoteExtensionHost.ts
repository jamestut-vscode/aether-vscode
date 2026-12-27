/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError, raceTimeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import * as platform from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { IMessagePassingProtocol } from '../../../../base/parts/ipc/common/ipc.js';
import { IExtensionHostDebugService } from '../../../../platform/debug/common/extensionHostDebug.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { ILogService, ILoggerService } from '../../../../platform/log/common/log.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { ExtensionHostPersistentConnection, IConnectionOptions, IRemoteExtensionHostStartParams, PersistentConnectionEventType, connectRemoteAgentExtensionHost } from '../../../../platform/remote/common/remoteAgentConnection.js';
import { getRemoteAuthorityPrefix, IRemoteAuthorityResolverService, IRemoteConnectionData, ResolverResult } from '../../../../platform/remote/common/remoteAuthorityResolver.js';
import { IRemoteSocketFactoryService } from '../../../../platform/remote/common/remoteSocketFactoryService.js';
import { ISignService } from '../../../../platform/sign/common/sign.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { isLoggingOnly } from '../../../../platform/telemetry/common/telemetryUtils.js';
import { IWorkspaceContextService, WorkbenchState } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchEnvironmentService } from '../../environment/common/environmentService.js';
import { ILifecycleService } from '../../lifecycle/common/lifecycle.js';
import { IDefaultLogLevelsService } from '../../log/common/defaultLogLevels.js';
import { IRemoteAgentService } from '../../remote/common/remoteAgentService.js';
import { parseExtensionDevOptions } from './extensionDevOptions.js';
import { IExtensionHostInitData, MessageType, UIKind, createMessageOfType, isMessageOfType } from './extensionHostProtocol.js';
import { RemoteRunningLocation } from './extensionRunningLocation.js';
import { ExtensionHostExtensions, ExtensionHostStartup, IExtensionHost } from './extensions.js';
import { withExtensionReferences } from './extensionReferences.js';
import { IRemoteManifestsService } from '../../remote/common/remoteManifestsService.js';

export interface IRemoteExtensionHostInitData {
	readonly os: platform.OperatingSystem;
	readonly connectionData: IRemoteConnectionData | null;
	readonly pid: number;
	readonly appRoot: URI;
	readonly extensionHostLogsPath: URI;
	readonly globalStorageHome: URI;
	readonly workspaceStorageHome: URI;
	readonly extensions: ExtensionHostExtensions;
}

export interface IRemoteExtensionHostDataProvider {
	readonly remoteAuthority: string;
	getInitData(): Promise<IRemoteExtensionHostInitData>;
}

export class RemoteExtensionHost extends Disposable implements IExtensionHost {

	public readonly pid = null;
	public readonly remoteAuthority: string;
	public remoteOS: platform.OperatingSystem | undefined;
	public readonly startup = ExtensionHostStartup.EagerAutoStart;
	public extensions: ExtensionHostExtensions | null = null;

	private _onExit: Emitter<[number, string | null]> = this._register(new Emitter<[number, string | null]>());
	public readonly onExit: Event<[number, string | null]> = this._onExit.event;

	private readonly _onDidChangeConnection = this._register(new Emitter<boolean>());
	public readonly onDidChangeConnection: Event<boolean> = this._onDidChangeConnection.event;

	/** Whether the connections depend on a resolver extension, and so on the local extension host. */
	private readonly _usesResolver: boolean;
	private readonly _stopSource = this._register(new CancellationTokenSource());
	private _connecting: Promise<ExtensionHostPersistentConnection> | undefined;
	private _hasConnected = false;
	private _connection: ExtensionHostPersistentConnection | null = null;
	private _hasLostConnection: boolean;
	private _terminating: boolean;
	private _hasDisconnected = false;
	private readonly _isExtensionDevHost: boolean;

	constructor(
		public readonly runningLocation: RemoteRunningLocation,
		private readonly _initDataProvider: IRemoteExtensionHostDataProvider,
		@IRemoteSocketFactoryService private readonly remoteSocketFactoryService: IRemoteSocketFactoryService,
		@IWorkspaceContextService private readonly _contextService: IWorkspaceContextService,
		@IWorkbenchEnvironmentService private readonly _environmentService: IWorkbenchEnvironmentService,
		@ITelemetryService private readonly _telemetryService: ITelemetryService,
		@ILogService private readonly _logService: ILogService,
		@ILoggerService protected readonly _loggerService: ILoggerService,
		@ILabelService private readonly _labelService: ILabelService,
		@IRemoteAuthorityResolverService private readonly remoteAuthorityResolverService: IRemoteAuthorityResolverService,
		@IRemoteManifestsService private readonly _remoteManifestsService: IRemoteManifestsService,
		@IExtensionHostDebugService private readonly _extensionHostDebugService: IExtensionHostDebugService,
		@IProductService private readonly _productService: IProductService,
		@ISignService private readonly _signService: ISignService,
		@IDefaultLogLevelsService private readonly _defaultLogLevelsService: IDefaultLogLevelsService,
		@ILifecycleService private readonly _lifecycleService: ILifecycleService,
		@IRemoteAgentService private readonly _remoteAgentService: IRemoteAgentService,
	) {
		super();
		this.remoteAuthority = this._initDataProvider.remoteAuthority;
		this._usesResolver = getRemoteAuthorityPrefix(this.remoteAuthority) !== this.remoteAuthority;
		this._hasLostConnection = false;
		this._terminating = false;

		const devOpts = parseExtensionDevOptions(this._environmentService);
		this._isExtensionDevHost = devOpts.isExtensionDevHost;
	}

	public start(): Promise<IMessagePassingProtocol> {
		const options: IConnectionOptions = {
			ipcVersion: this._productService.ipcVersion,
			quality: this._productService.quality,
			addressProvider: {
				getAddress: async () => {
					const { authority } = await this._resolveAuthority();
					return { connectTo: authority.connectTo, connectionToken: authority.connectionToken };
				}
			},
			remoteSocketFactoryService: this.remoteSocketFactoryService,
			signService: this._signService,
			logService: this._logService,
			ipcLogger: null
		};
		return this._resolveAuthority().then((resolverResult) => {

			const startParams: IRemoteExtensionHostStartParams = {
				language: platform.language,
				debugId: this._environmentService.debugExtensionHost.debugId,
				break: this._environmentService.debugExtensionHost.break,
				port: this._environmentService.debugExtensionHost.port,
				env: { ...this._environmentService.debugExtensionHost.env, ...resolverResult.options?.extensionHostEnv },
			};

			const extDevLocs = this._environmentService.extensionDevelopmentLocationURI;

			let debugOk = true;
			if (extDevLocs && extDevLocs.length > 0) {
				// TODO@AW: handles only first path in array
				if (extDevLocs[0].scheme === Schemas.file) {
					debugOk = false;
				}
			}

			if (!debugOk) {
				startParams.break = false;
			}

			this._connecting = connectRemoteAgentExtensionHost(options, startParams, this._stopSource.token);
			return this._connecting.then(result => {
				this._hasConnected = true;
				this._connection = result;
				if (this._terminating) {
					// The window or the extension host was closed while connecting
					this._endSession(result);
				}
				this._register(toDisposable(() => this._disposeConnection(result)));
				const { protocol, debugPort, reconnectionToken } = result;
				const isExtensionDevelopmentDebug = typeof debugPort === 'number';
				if (debugOk && this._environmentService.isExtensionDevelopment && this._environmentService.debugExtensionHost.debugId && debugPort) {
					this._extensionHostDebugService.attachSession(this._environmentService.debugExtensionHost.debugId, debugPort, this._initDataProvider.remoteAuthority);
				}

				protocol.onDidDispose(() => {
					this._onExtHostConnectionLost(reconnectionToken);
				});

				this._register(result.onDidStateChange(e => {
					if (e.type === PersistentConnectionEventType.ConnectionLost) {
						this._onDidChangeConnection.fire(false);
					} else if (e.type === PersistentConnectionEventType.ConnectionGain) {
						this._onDidChangeConnection.fire(true);
					}
				}));

				protocol.onSocketClose(() => {
					if (this._isExtensionDevHost) {
						this._onExtHostConnectionLost(reconnectionToken);
					}
				});

				// 1) wait for the incoming `ready` event and send the initialization data.
				// 2) wait for the incoming `initialized` event.
				return new Promise<IMessagePassingProtocol>((resolve, reject) => {

					const handle = setTimeout(() => {
						reject('The remote extension host took longer than 60s to send its ready message.');
					}, 60 * 1000);

					let initData: Promise<IExtensionHostInitData> | undefined;

					const disposable = protocol.onMessage(msg => {

						if (isMessageOfType(msg, MessageType.Ready)) {
							// 1) Extension Host is ready to receive messages, initialize it
							initData = this._createExtHostInitData(isExtensionDevelopmentDebug).then(data => ({
								...data,
								// These arrays change when extensions are installed. The complete data might be needed after that.
								extensions: { ...data.extensions, allExtensions: [...data.extensions.allExtensions], myExtensions: [...data.extensions.myExtensions] }
							}));
							initData.then(data => {
								// The server has the manifests that it has sent for the scan
								const manifests = this._remoteManifestsService.getLastManifests('scanExtensions');
								protocol.send(VSBuffer.fromString(JSON.stringify(withExtensionReferences(data, manifests))));
							});
							return;
						}

						if (isMessageOfType(msg, MessageType.NeedsCompleteInitData)) {
							this._logService.info('The remote extension host needs the complete init data.');
							initData?.then(data => protocol.send(VSBuffer.fromString(JSON.stringify(data))));
							return;
						}

						if (isMessageOfType(msg, MessageType.Initialized)) {
							// 2) Extension Host is initialized

							clearTimeout(handle);

							// stop listening for messages here
							disposable.dispose();

							// release this promise
							resolve(protocol);

							return;
						}

						console.error(`received unexpected message during handshake phase from the extension host: `, msg);
					});

					this._stopSource.token.onCancellationRequested(() => {
						clearTimeout(handle);
						disposable.dispose();
						reject(new CancellationError());
					});

				});
			});
		});
	}

	/**
	 * While the window has lost its own connection, starting has no chance, and failing would end that connection too.
	 * So wait until it is back, for example after the local extension host was restarted or while the server is down.
	 */
	private async _resolveAuthority(): Promise<ResolverResult> {
		if (!this._usesResolver || this._hasConnected) {
			return this.remoteAuthorityResolverService.resolveAuthority(this.remoteAuthority);
		}
		const token = this._stopSource.token;
		while (!token.isCancellationRequested) {
			const connection = this._remoteAgentService.getConnection();
			const isConnectionLost = () => !!connection?.getManagementConnection() && !connection.isConnected;
			if (connection && isConnectionLost()) {
				const isGain = Event.filter(connection.onDidStateChange, e => e.type === PersistentConnectionEventType.ConnectionGain);
				await raceCancellationError(Event.toPromise(isGain, this._store), token);
			}
			try {
				return await raceCancellationError(this.remoteAuthorityResolverService.resolveAuthority(this.remoteAuthority), token);
			} catch (err) {
				if (!isConnectionLost()) {
					throw err;
				}
			}
		}
		throw new CancellationError();
	}

	private _onExtHostConnectionLost(reconnectionToken: string): void {
		if (this._hasLostConnection) {
			// avoid re-entering this method
			return;
		}
		this._hasLostConnection = true;

		if (this._isExtensionDevHost && this._environmentService.debugExtensionHost.debugId) {
			this._extensionHostDebugService.close(this._environmentService.debugExtensionHost.debugId);
		}

		if (this._terminating) {
			// Expected termination path (we asked the process to terminate)
			return;
		}

		this._onExit.fire([0, reconnectionToken]);
	}

	private async _createExtHostInitData(isExtensionDevelopmentDebug: boolean): Promise<IExtensionHostInitData> {
		const remoteInitData = await this._initDataProvider.getInitData();
		this.remoteOS = remoteInitData.os;
		this.extensions = remoteInitData.extensions;
		const workspace = this._contextService.getWorkspace();
		return {
			ipcVersion: this._productService.ipcVersion,
			version: this._productService.version,
			quality: this._productService.quality,
			date: this._productService.date,
			parentPid: remoteInitData.pid,
			environment: {
				isExtensionDevelopmentDebug,
				appRoot: remoteInitData.appRoot,
				appName: this._productService.nameLong,
				appHost: this._productService.embedderIdentifier || 'desktop',
				appUriScheme: this._productService.urlProtocol,
				isExtensionTelemetryLoggingOnly: isLoggingOnly(this._productService, this._environmentService),
				appLanguage: platform.language,
				extensionDevelopmentLocationURI: this._environmentService.extensionDevelopmentLocationURI,
				extensionTestsLocationURI: this._environmentService.extensionTestsLocationURI,
				globalStorageHome: remoteInitData.globalStorageHome,
				workspaceStorageHome: remoteInitData.workspaceStorageHome,
				extensionLogLevel: this._defaultLogLevelsService.defaultLogLevels.extensions,
				isSessionsWindow: this._environmentService.isSessionsWindow
			},
			workspace: this._contextService.getWorkbenchState() === WorkbenchState.EMPTY ? null : {
				configuration: workspace.configuration,
				id: workspace.id,
				name: this._labelService.getWorkspaceLabel(workspace),
				transient: workspace.transient,
				mode: this._contextService.getWorkbenchMode()
			},
			remote: {
				isRemote: true,
				authority: this._initDataProvider.remoteAuthority,
				connectionData: remoteInitData.connectionData
			},
			consoleForward: {
				includeStack: false,
				logNative: Boolean(this._environmentService.debugExtensionHost.debugId)
			},
			extensions: this.extensions.toSnapshot(),
			telemetryInfo: {
				sessionId: this._telemetryService.sessionId,
				machineId: this._telemetryService.machineId,
				sqmId: this._telemetryService.sqmId,
				devDeviceId: this._telemetryService.devDeviceId ?? this._telemetryService.machineId,
				firstSessionDate: this._telemetryService.firstSessionDate,
				msftInternal: this._telemetryService.msftInternal
			},
			remoteExtensionTips: this._productService.remoteExtensionTips,
			virtualWorkspaceExtensionTips: this._productService.virtualWorkspaceExtensionTips,
			logLevel: this._logService.getLevel(),
			loggers: [...this._loggerService.getRegisteredLoggers()],
			logsLocation: remoteInitData.extensionHostLogsPath,
			autoStart: (this.startup === ExtensionHostStartup.EagerAutoStart),
			uiKind: platform.isWeb ? UIKind.Web : UIKind.Desktop
		};
	}

	getInspectPort(): undefined {
		return undefined;
	}

	enableInspectPort(): Promise<boolean> {
		return Promise.resolve(false);
	}

	async disconnect() {
		this._terminating = true;
		this._stopSource.cancel();
		if (this._usesResolver && this._connecting && !this._connection) {
			// The server might be starting the extension host already, and only this connection can end it
			await raceTimeout(this._connecting, 1000).catch(() => { });
		}
		if (this._connection && !this._hasDisconnected) {
			this._hasDisconnected = true;
			const ended = this._endSession(this._connection);
			if (this._lifecycleService.willShutdown) {
				// Nothing can end the session once the window is gone, so wait until the server has confirmed it
				await ended;
			} else if (this._usesResolver && this._connection.isConnected) {
				// The connection might end with the local extension host, which is stopped next. Draining is not enough,
				// because nothing is sent until the remote extension host has started. See also _disposeConnection.
				await raceTimeout(ended, 1000);
			}
		}
	}

	private _disposeConnection(connection: ExtensionHostPersistentConnection): void {
		// Without a confirmation, the server might still have the session. If the connection is lost, this ends it as soon as it is back.
		connection.end().finally(() => {
			connection.dispose();
			connection.protocol.getSocket().end();
		});
	}

	private _endSession(connection: ExtensionHostPersistentConnection): Promise<void> {
		connection.protocol.send(createMessageOfType(MessageType.Terminate));
		return connection.end();
	}

	override dispose(): void {
		// Send the extension host a request to terminate itself
		// (graceful termination)
		this.disconnect();

		super.dispose();

		this._connection = null;
	}
}
