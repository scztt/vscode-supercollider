import * as cp from 'child_process';
import * as dgram from 'dgram';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    Disposable,
    workspace,
    EventEmitter,
} from 'vscode';
import {
    ExecuteCommandRequest,
    LanguageClient,
    LanguageClientOptions,
    MessageTransports,
    ServerOptions,
    TextDocumentIdentifier
} from 'vscode-languageclient/node';

import { EvaluateSelectionFeature } from './commands/evaluate';
import * as defaults from './util/defaults';
import { getSclangPath } from './util/sclang';
import {
    UDPMessageReader,
    UDPMessageWriter
} from './util/readerWriter';
import { LiveshareGuestProxy, LiveshareHost } from './util/liveshare';
import { CollabProvider, CollabRole, CollabSession, createCollabProvider, providerSetting } from './collab';

const lspAddress = '127.0.0.1';

const startingPort = 58110;
const portIncrement = 10;
const serverPortKey = 'supercollider.serverPortAllocations.3';
const heartbeatIntervalMs = 60_000;
const allocationTimeoutMs = heartbeatIntervalMs + 60_000;

interface PortAllocation {
    port: number;
    updatedAt: number;
    instanceId: string;
}

// Each instance heartbeats its port allocation every 60s via globalState.
// Stale entries (no heartbeat for 120s) are garbage-collected on next startup.
// We don't clean up in dispose/deactivate because VS Code cancels all async
// operations (including globalState.update) during shutdown.
class ServerPortRange implements Disposable {
    start: number;
    private globalState: vscode.Memento;
    private instanceId: string;
    private heartbeatTimer: ReturnType<typeof setInterval>;

    constructor(globalState: vscode.Memento, instanceId: string) {
        this.globalState = globalState;
        this.instanceId = instanceId;

        this.garbageCollect();

        const allocations = this.getAllocations();
        const existing = allocations.find(a => a.instanceId === this.instanceId);

        if (existing) {
            this.start = existing.port;
            existing.updatedAt = Date.now();
        } else {
            this.start = this.findFreePort(allocations.map(a => a.port));
            allocations.push({ port: this.start, updatedAt: Date.now(), instanceId: this.instanceId });
        }

        this.setAllocations(allocations);
        this.heartbeatTimer = setInterval(() => this.heartbeat(), heartbeatIntervalMs);
    }

    portRange() {
        return [this.start, this.start + portIncrement];
    }

    dispose() {
        clearInterval(this.heartbeatTimer);
    }

    private getAllocations(): PortAllocation[] {
        return this.globalState.get<PortAllocation[]>(serverPortKey, []);
    }

    private setAllocations(allocations: PortAllocation[]) {
        this.globalState.update(serverPortKey, allocations);
    }

    private garbageCollect() {
        const now = Date.now();
        const allocations = this.getAllocations();
        const live = allocations.filter(a => (now - a.updatedAt) < allocationTimeoutMs);
        if (live.length < allocations.length) {
            this.setAllocations(live);
        }
    }

    private heartbeat() {
        const allocations = this.getAllocations();
        const entry = allocations.find(a => a.instanceId === this.instanceId);
        if (entry) {
            entry.updatedAt = Date.now();
            this.setAllocations(allocations);
        }
    }

    private findFreePort(allocatedPorts: number[]): number {
        let port = startingPort;
        while (allocatedPorts.includes(port)) {
            port += portIncrement;
        }
        return port;
    }
};

// Define the output message interface
export interface OutputMessage {
    text: string;
    source: 'sclang' | 'vscode';
}

export type SclangState = 'stopped' | 'starting' | 'running';

// Add a delegate interface for evaluation
export interface EvaluationResult {
    result: string | null;
    error: string | null;
    compileError: string | null;
}

export interface EvaluationDelegate {
    doEvaluate(textDocument: TextDocumentIdentifier, sourceCode: string, user: string | null, range?: EvaluatedRange): Promise<EvaluationResult>
}

export interface EvaluatedRange {
    start: { line: number, character: number };
    end?: { line: number, character: number };
}

export class EvaluationUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'EvaluationUnavailableError';
    }
}

export class EvaluationTimeoutError extends Error {
    readonly timeoutMs: number;
    constructor(message: string, timeoutMs: number) {
        super(message);
        this.name = 'EvaluationTimeoutError';
        this.timeoutMs = timeoutMs;
    }
}

export interface CommandDelegate {
    doCommand(command: string, user?: string): void;
}

export class SuperColliderContext implements Disposable, EvaluationDelegate, CommandDelegate {
    subscriptions: vscode.Disposable[] = [];
    client!: LanguageClient;
    evaluateSelectionFeature!: EvaluateSelectionFeature;
    sclangProcess: cp.ChildProcess;
    lspTokenPath: string;
    outputChannel: vscode.OutputChannel;
    globalState: vscode.Memento;
    serverPorts: ServerPortRange | null;
    activated: boolean = false;
    private _restarting: boolean = false;
    liveshareGuestProxy: LiveshareGuestProxy;
    liveshareHost: LiveshareHost;
    commandDelegate: CommandDelegate;

    resolvedSclangPath: string | null = null;
    resolvedConfYamlPath: string | null = null;
    serverConfYamlPath: string | null = null;
    serverIncludePaths: string[] = [];
    serverExcludePaths: string[] = [];
    sclangArgs: string[] = [];
    startupFiles: string[] = [];
    sclangVersion: string | null = null


    // Create event emitter for output messages
    private _outputEventEmitter = new EventEmitter<OutputMessage>();
    readonly onOutputMessage = this._outputEventEmitter.event;

    // State tracking
    private _state: SclangState = 'stopped';
    private _stateChangeEmitter = new EventEmitter<SclangState>();
    readonly onStateChange = this._stateChangeEmitter.event;

    private _evalGeneration = 0;
    private _evalGenerationEmitter = new EventEmitter<number>();

    get state(): SclangState { return this._state; }
    private setState(state: SclangState) {
        if (this._state !== state) {
            this._state = state;
            this._stateChangeEmitter.fire(state);
        }
    }

    async processOptions(readPort: number, writePort: number) {
        const configuration = workspace.getConfiguration()

        const sclangPath = await getSclangPath()
        let sclangConfYaml = configuration.get<string>('supercollider.sclang.confYaml', defaults.userConfigPath())
        const loadWorkspaceYaml = configuration.get<boolean>('supercollider.sclang.loadWorkspaceConfYaml', false)
        const sclangArgs = configuration.get<Array<string>>('supercollider.sclang.args')
        const sclangEnv = configuration.get<Object>('supercollider.sclang.environment')

        if (loadWorkspaceYaml) {
            let confFiles = []

            const folders = workspace.workspaceFolders || [];
            for (let folder of folders) {
                let found = await workspace.findFiles(new vscode.RelativePattern(folder, "sclang_conf.yaml"));
                confFiles.push(...found);
            }

            if (confFiles.length == 1) {
                sclangConfYaml = confFiles[0].fsPath;
            } else if (confFiles.length > 1) {
                vscode.window.showErrorMessage("Multiple sclang_conf.yaml files found in workspace. Please set supercollider.sclang.confYaml to the desired file.")
            } else {
                // No files, so use the default
            }
        }

        const cwd = sclangPath ? path.dirname(sclangPath) : undefined;
        this.resolvedSclangPath = sclangPath;
        this.resolvedConfYamlPath = sclangConfYaml;

        let env = process.env;
        env['SCLANG_LSP_ENABLE'] = '1';
        env['SCLANG_LSP_SERVERPORT'] = readPort.toString();
        env['SCLANG_LSP_CLIENTPORT'] = writePort.toString();
        env['SCLANG_LSP_LOGLEVEL'] = configuration.get<string>('supercollider.languageServerLogLevel')

        let spawnOptions: cp.SpawnOptions = {
            env: Object.assign(env, sclangEnv),
            cwd: cwd,
        }

        let args = sclangArgs || [];

        return {
            command: sclangPath,
            args: [
                ...args,
                ...['-i', 'vscode',
                    '-l', sclangConfYaml]
            ],
            options: spawnOptions
        };
    }

    async createProcess(readPort: number, writePort: number) {
        let options = await this.processOptions(readPort, writePort);
        let sclangProcess = cp.spawn(options.command, options.args, options.options);

        if (!sclangProcess || !sclangProcess.pid) {
            return null;
        }

        return sclangProcess;
    }

    disposeProcess() {
        if (this.sclangProcess?.connected) {
            this.sclangProcess.kill();
        }
        this.sclangProcess = null;
        this.setState('stopped');

        this.incrementEvalGeneration();
    }

    dispose() {
        // Sync-only fallback if deactivate() wasn't called (or didn't finish)
        if (this.activated) {
            this.activated = false;
            this.disposeProcess();
            // Can't await — fire and forget
            this.client?.dispose(0);
            for (const d of this.subscriptions) {
                d.dispose();
            }
            this.subscriptions.length = 0;
        }

        // Final resource cleanup
        this.serverPorts?.dispose();
        this.serverPorts = null;
        this._outputEventEmitter.dispose();
        this._stateChangeEmitter.dispose();
        this._evalGenerationEmitter.dispose();
        this.globalState = null;
        this.outputChannel = null;
        this.client = null;
    }

    initializationOptions(configuration: vscode.WorkspaceConfiguration) {
        let options = {
            useGlobalStartupFile: configuration.get<boolean>('supercollider.sclang.useGlobalStartupFile', true),
            useWorkspaceStartupFile: configuration.get<boolean>('supercollider.sclang.useWorkspaceStartupFile', true),
            suggestedServerPortRange: this.serverPorts ? this.serverPorts.portRange() : null
        };

        return options;
    }

    async doEvaluate(textDocument: TextDocumentIdentifier, sourceCode: string, user: string | null, range?: EvaluatedRange): Promise<EvaluationResult> {
        return this.client.sendRequest("textDocument/evaluateSelection", {
            textDocument: textDocument,
            sourceCode: sourceCode,
            user: user,
            range: range
        });
    }

    private incrementEvalGeneration() {
        this._evalGeneration++;
        this._evalGenerationEmitter.fire(this._evalGeneration);
    }

    async evaluateWithTimeout(
        textDocument: TextDocumentIdentifier,
        sourceCode: string,
        user: string | null,
        timeoutMs: number
    ): Promise<EvaluationResult> {
        if (this._state !== 'running') {
            throw new EvaluationUnavailableError(
                this._state === 'starting'
                    ? 'sclang is still starting up (compiling the class library) — try again in a moment.'
                    : 'sclang is not running. Start or restart it before evaluating.'
            );
        }
        if (!this.client?.isRunning()) {
            throw new EvaluationUnavailableError(
                'The SuperCollider language client is not running. Restart sclang before evaluating.'
            );
        }

        const generation = this._evalGeneration;

        return new Promise<EvaluationResult>((resolve, reject) => {
            let settled = false;
            let timer: NodeJS.Timeout | undefined;

            const finish = (fn: () => void) => {
                if (settled) { return; }
                settled = true;
                if (timer) { clearTimeout(timer); }
                generationSub.dispose();
                fn();
            };

            // sclang died or was restarted while we were waiting.
            const generationSub = this._evalGenerationEmitter.event(() => {
                finish(() => reject(new EvaluationUnavailableError(
                    'sclang stopped or restarted while this evaluation was in flight; '
                    + 'the result was lost. Re-run it once sclang is back up.'
                )));
            });

            // wall clock.
            if (timeoutMs > 0) {
                timer = setTimeout(() => {
                    finish(() => reject(new EvaluationTimeoutError(
                        `Evaluation did not return within ${timeoutMs}ms. sclang may be blocked `
                        + '(an infinite loop, a modal dialog, a long synchronous operation, or a '
                        + '.wait outside a Routine). The code may still be running.',
                        timeoutMs
                    )));
                }, timeoutMs);

                // Don't hold the event loop open on shutdown.
                timer.unref?.();
            }

            this.doEvaluate(textDocument, sourceCode, user).then(
                (result) => finish(() => {
                    if (generation !== this._evalGeneration) {
                        reject(new EvaluationUnavailableError(
                            'sclang restarted while this evaluation was in flight; discarding a '
                            + 'result that belongs to the previous interpreter.'
                        ));
                    } else {
                        resolve(result);
                    }
                }),
                (err) => finish(() => reject(err))
            );
        });
    }

    async evaluateSnippet(sourceCode: string): Promise<EvaluationResult | null> {
        const document = vscode.workspace.textDocuments.find(
            (doc) => doc.languageId === 'supercollider' && doc.uri.scheme === 'file'
        );

        if (!document) {
            vscode.window.showWarningMessage(
                'Open a SuperCollider file before running this command.'
            );
            return null;
        }

        const documentIdentifier = TextDocumentIdentifier.create(document.uri.toString());

        return this.doEvaluate(documentIdentifier, sourceCode, null);
    }

    async activate(outputChannel: vscode.OutputChannel, globalState: vscode.Memento, instanceId: string) {
        if (this.activated) { return }
        let that = this;

        this.globalState = globalState;
        this.outputChannel = outputChannel;

        // Subscribe the output channel to the output event
        this.subscriptions.push(this.onOutputMessage(message => {
            outputChannel.append(message.text);
        }));

        outputChannel.show();

        if (workspace.getConfiguration().get<boolean>('supercollider.sclang.autoAllocateServerPorts', true)) {
            this.serverPorts = new ServerPortRange(globalState, instanceId);
        }

        const serverOptions: ServerOptions = function () {
            // @TODO what if terminal launch fails?

            const configuration = workspace.getConfiguration()

            return new Promise<MessageTransports>((res, err) => {
                let readerSocket = new Promise<dgram.Socket>((resolve, reject) => {
                    let socket = dgram.createSocket('udp4');
                    socket.bind(0, lspAddress, () => {
                        resolve(socket);
                    })
                });
                let writerSocket = new Promise<dgram.Socket>((resolve, reject) => {
                    let socket = dgram.createSocket('udp4');
                    socket.bind({
                        address: lspAddress,
                        exclusive: false
                    },
                        () => {
                            resolve(socket);
                        })
                }).then((socket) => {
                    // SUBTLE: SuperCollider cannot open port=0 (e.g. OS assigneded) ports. So, we stand a better chance of
                    //         finding an open port by opening on our end, then immediately closing and pointing SC that one.
                    var port = socket.address().port;
                    return new Promise<number>((resolve, reject) => {
                        socket.close(() => {
                            resolve(port);
                        })
                    })
                });

                Promise.all([readerSocket, writerSocket]).then(async (sockets) => {
                    let socket = sockets[0];

                    let readerPort = socket.address().port;
                    let writerPort = sockets[1];
                    let reader = new UDPMessageReader(socket);
                    let writer = new UDPMessageWriter(socket, writerPort, lspAddress);

                    that.setState('starting');
                    let sclangProcess = that.sclangProcess = await that.createProcess(readerPort, writerPort);

                    if (!sclangProcess) {
                        err("Problem launching sclang executable. Check your settings to ensure `supercollider.sclang.cmd` points to a valid sclang path.")
                    }

                    const streamInfo: MessageTransports = { reader: reader, writer: writer, detached: false };
                    let resolved = false;

                    const cleanup = () => {
                        reader.dispose();
                        writer.dispose();
                        try { socket.close(); } catch { }
                        if (that.sclangProcess === sclangProcess) {
                            that.disposeProcess();
                        }
                    };

                    const rejectIfPending = (message: string) => {
                        if (!resolved) {
                            resolved = true;
                            cleanup();
                            err(message);
                        }
                    };

                    sclangProcess.stdout
                        .on('data', data => {
                            let string = data.toString();
                            // Emit event instead of direct outputChannel access
                            that._outputEventEmitter.fire({
                                text: string,
                                source: 'sclang'
                            });

                            if (string.indexOf('***LSP READY***') != -1) {
                                resolved = true;
                                that.setState('running');
                                res(streamInfo);
                            }

                            if (string.indexOf('Library has not been compiled successfully') != -1) {
                                rejectIfPending('SuperCollider class library failed to compile. Check the output for errors.');
                            }
                        })
                        .on('end', async (args) => {
                            // Emit end event
                            that._outputEventEmitter.fire({
                                text: "\nsclang exited\n",
                                source: 'vscode'
                            });

                            rejectIfPending('sclang exited before initialization completed.');
                        })
                        .on('error', async (e) => {
                            // Emit error event
                            that._outputEventEmitter.fire({
                                text: "\nsclang errored: " + e,
                                source: 'sclang'
                            });

                            rejectIfPending('sclang errored: ' + e);
                        });

                    // If stderr isn't consumed, the OS pipe buffer fills (~64KB)
                    // and sclang's write(2) calls eventually block — stalling the
                    // interpreter. Drain it into the same output channel.
                    sclangProcess.stderr
                        .on('data', (data: Buffer) => {
                            that._outputEventEmitter.fire({
                                text: data.toString(),
                                source: 'sclang'
                            });
                        })
                        .on('error', (e: Error) => {
                            that._outputEventEmitter.fire({
                                text: "\nsclang stderr errored: " + e,
                                source: 'sclang'
                            });
                        });

                    sclangProcess.on('exit', async (code, signal) => {
                        rejectIfPending('sclang exited (code=' + code + ') before initialization completed.');
                        // Always clean up, even after successful startup.
                        // Without this, sclangProcess stays non-null after an
                        // unexpected exit, causing restart to attempt a graceful
                        // LSP shutdown on a dead process (which times out).
                        cleanup();
                    });

                    // Emit startup message
                    that._outputEventEmitter.fire({
                        text: "\n\n*********************************************************\n\n\n",
                        source: 'vscode'
                    });
                });
            });
        };

        const clientOptions: LanguageClientOptions = {
            // Help files are synced too (they were the supercollider language
            // until scdoc was split out): evaluating a code:: example resolves
            // the document by uri on the server.
            documentSelector: [
                { scheme: 'file', language: 'supercollider' },
                { scheme: 'file', language: 'scdoc' },
                // Unsaved buffers: synced under their untitled: URI, so the
                // server has their text and can publish diagnostics to them.
                { scheme: 'untitled', language: 'supercollider' },
            ],
            synchronize: {
                fileEvents: workspace.createFileSystemWatcher('**/*.{sc,scd}'),
            },
            outputChannel: outputChannel,
            markdown: {
                supportHtml: true,
                isTrusted: true
            },
            initializationOptions: this.initializationOptions(workspace.getConfiguration()),
        };

        this.client = new LanguageClient('SuperColliderLanguageServer', 'SuperCollider Language Server', serverOptions, clientOptions, true);
        const evaluateSelectionFeature = new EvaluateSelectionFeature(this.client, this, this);
        this.client.registerFeature(evaluateSelectionFeature);
        this.subscriptions.push(evaluateSelectionFeature);

        var [disposable, _] = evaluateSelectionFeature.registerLanguageProvider();
        this.subscriptions.push(disposable);

        // Co-op: guests of a co-op session evaluate on the host's sclang.
        let collab: CollabProvider | null = null;
        let collabSubscription: vscode.Disposable | null = null;
        let collabGeneration = 0;
        let sessionRole: CollabRole | null = null;
        let currentLiveShareSession: string | null = null;
        let currentCoopSession: string | null = null;
        this.commandDelegate = this;

        const updateLiveshareSession = () => {
            const enabled = workspace.getConfiguration().get<boolean>('supercollider.enableLiveShareCoop', false);
            const provider = collab;
            const hasActiveLiveShareSession = provider !== null && sessionRole !== null;

            // End coop
            if (!enabled || !hasActiveLiveShareSession || currentCoopSession === null || currentCoopSession !== currentLiveShareSession) {
                currentCoopSession = null;

                this.liveshareHost?.dispose();
                this.liveshareHost = null;
                this.liveshareGuestProxy?.dispose();
                this.liveshareGuestProxy = null;

                evaluateSelectionFeature.evaluationDelegate = this;
                this.commandDelegate = this;
            } else if (provider && sessionRole === 'host') {
                if (!this.liveshareHost) {
                    const host = this.liveshareHost = new LiveshareHost(provider, this.onOutputMessage);
                    host.connect(this, this).catch((error) => {
                        outputChannel.appendLine(`Error: eould not start co-op: ${error.message}`);
                    });
                    host.onPeersChanged((e) => {
                        e.added.forEach((peer) => outputChannel.appendLine(`User joined: ${peer.name}`));
                        e.removed.forEach((peer) => outputChannel.appendLine(`User left: ${peer.name}`));
                    });

                    outputChannel.appendLine(`*** Hosting co-op ${provider.displayName} session, id: ${currentLiveShareSession} ***`);
                    outputChannel.appendLine(`*** Remote ${provider.displayName} users can execute code on your machine! ***`);
                }
                evaluateSelectionFeature.evaluationDelegate = this.liveshareHost;
                this.commandDelegate = this;
            } else if (provider && sessionRole === 'guest') {
                if (!this.liveshareGuestProxy) {
                    this.liveshareGuestProxy = new LiveshareGuestProxy(provider);
                }
                evaluateSelectionFeature.evaluationDelegate = this.liveshareGuestProxy;
                this.commandDelegate = this.liveshareGuestProxy;
            }

            vscode.commands.executeCommand(
                'setContext', 'supercollider.startLiveShareCoopSession.enabled',
                enabled && hasActiveLiveShareSession && currentCoopSession === null
            );
            vscode.commands.executeCommand(
                'setContext', 'supercollider.endLiveShareCoopSession.enabled',
                enabled && hasActiveLiveShareSession && currentCoopSession !== null
            );
        };

        this.subscriptions.push(vscode.commands.registerCommand(
            'supercollider.startLiveShareCoopSession',
            async () => {
                currentCoopSession = currentLiveShareSession;
                updateLiveshareSession();
            }));

        this.subscriptions.push(vscode.commands.registerCommand(
            'supercollider.endLiveShareCoopSession',
            async () => {
                currentCoopSession = null;
                updateLiveshareSession();
            }));

        const onSessionChanged = (session: CollabSession | null) => {
            const enabled = workspace.getConfiguration().get<boolean>('supercollider.enableLiveShareCoop', false);
            const role = session?.role ?? null;
            const id = session?.id ?? null;
            const provider = collab;

            if (enabled && session && provider) {
                const options = ['Yes', 'No'];

                const description = role === 'host'
                    ? `You are hosting a ${provider.displayName} session. Do you want to use co-op mode? THIS MEANS REMOTE USERS CAN EXECUTE CODE ON YOUR MACHINE.`
                    : `You are joining a ${provider.displayName} session. Do you want to use co-op mode? This means you will be executing code on the host machine.`;

                vscode.window.showQuickPick(options, {
                    placeHolder: description,
                    canPickMany: false,
                    ignoreFocusOut: false
                }).then((result) => {
                    // The session may have ended, or the backend changed, while asking.
                    if (collab !== provider || provider.session?.id !== id) {
                        return;
                    }
                    if (result == 'Yes') {
                        currentCoopSession = id;
                    }
                    sessionRole = role;
                    currentLiveShareSession = id;
                    updateLiveshareSession();
                });
            } else {
                sessionRole = role;
                currentLiveShareSession = id;
                updateLiveshareSession();
            }
        };

        // (Re)connects to the collaboration backend, ending any co-op on the old one.
        const connectCollab = async () => {
            const generation = ++collabGeneration;
            collabSubscription?.dispose();
            collabSubscription = null;
            collab?.dispose();
            collab = null;
            sessionRole = null;
            currentLiveShareSession = null;
            updateLiveshareSession();   

            let provider: CollabProvider;
            try {
                provider = await createCollabProvider();
            } catch (error) {
                if (generation !== collabGeneration) {
                    return;
                }
                const reason = error instanceof Error ? error.message : String(error);
                console.warn('Co-op is unavailable:', error);
                // Only tell someone who asked for co-op.
                if (workspace.getConfiguration().get<boolean>('supercollider.enableLiveShareCoop', false)) {
                    outputChannel.appendLine(`*** Co-op is unavailable: ${reason} ***`);
                    const openSettings = 'Open Settings';
                    vscode.window.showWarningMessage(`SuperCollider co-op is unavailable: ${reason}`, openSettings)
                        .then((choice) => {
                            if (choice === openSettings) {
                                vscode.commands.executeCommand('workbench.action.openSettings', providerSetting);
                            }
                        });
                }
                return;
            }
            if (generation !== collabGeneration) {
                provider.dispose();
                return;
            }
            collab = provider;
            collabSubscription = provider.onDidChangeSession(onSessionChanged);
            if (provider.session) {
                onSessionChanged(provider.session);
            }
        };

        this.subscriptions.push(workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('supercollider.enableLiveShareCoop')) {
                updateLiveshareSession()
            }
            if (e.affectsConfiguration(providerSetting)) {
                connectCollab();
            }
        }));

        this.subscriptions.push({
            dispose: () => {
                collabGeneration++;
                collabSubscription?.dispose();
                collab?.dispose();
            }
        });

        await connectCollab();

        this.activated = true;
    }

    async deactivate() {
        if (!this.activated) { return }

        this.activated = false;

        await this.stopClient();

        // Dispose subscriptions (features, liveshare, commands)
        for (const d of this.subscriptions) {
            d.dispose();
        }
        this.subscriptions.length = 0;

        this.serverPorts?.dispose();
        this.serverPorts = null;
    }

    async startClient() {
        if (this.client?.isRunning()) { return }

        await this.client.start();

        // Extract custom data from the server's initialize result

        const sclangConfig = this.client.initializeResult?.sclang;
        if (sclangConfig) {
            this.serverConfYamlPath = sclangConfig.confPath ?? null;
            this.serverIncludePaths = sclangConfig.includes ?? [];
            this.serverExcludePaths = sclangConfig.excludes ?? [];
            this.sclangVersion = sclangConfig.version ?? "?"
            this.sclangArgs = sclangConfig.argv ?? [];
            this.startupFiles = sclangConfig.startupFiles ?? [];
        }

        // Use the emitter instead of direct outputChannel access
        this._outputEventEmitter.fire({
            text: `Starting SuperCollider Language Server (sessionId = ${vscode.env.sessionId})\n`,
            source: 'vscode'
        });

        // Fire state change to trigger panel re-render with server data
        this._stateChangeEmitter.fire(this._state);
    }

    async stopClient() {
        this.disposeProcess();

        if (!this.client) { return; }

        if (!this.client.isRunning()) {
            // Client isn't running — force-reset internal state so it can
            // accept a new start(). LanguageClient has no public API for
            // recovering from StartFailed state.
            const client = this.client as any;
            client._state = 'initial';
            client._onStart = undefined;
            client._connection = undefined;
            return;
        }

        // Process is already dead (disposeProcess above) — LSP shutdown
        // will never get a response, so use timeout 0.
        try { await this.client.stop(0); } catch { }
    }

    async restart() {
        if (this._restarting) {
            vscode.window.showWarningMessage('SuperCollider is already restarting');
            return;
        }

        this._restarting = true;
        try {
            await this.stopClient();
            await this.startClient();
        } catch (e) {
            // Log but don't block — user can restart again via command.
            const message = e instanceof Error ? e.message : String(e);
            console.error('SuperCollider start failed:', message);
        } finally {
            this._restarting = false;
        }
    }

    doCommand(command: string, user?: string) {
        let result = this.client.sendRequest(ExecuteCommandRequest.type, { command });
        result.then(function (result) {
            console.log(result)
        });
    }

    executeCommand(command: string) {
        this.commandDelegate.doCommand(command);
    }
}