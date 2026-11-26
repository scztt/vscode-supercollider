import { randomUUID } from 'crypto';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CancellationToken, DataTransfer, DocumentDropEdit, Position, TextDocument, workspace } from 'vscode';

import * as help from './commands/help'
import { SuperColliderContext } from './context';
import * as defaults from './util/defaults'
import { getSclangPath } from './util/sclang';
import { ServerStatusBar } from './ServerStatusBar';
import { ControlPanel } from './ControlPanel';
import { SclangInfoWebviewProvider } from './SclangInfoPanel';
import { CoopViewProvider } from './CoopPanel';
import { SuperColliderFormatter } from './providers/FormattingProvider';
import { IndentFoldingProvider } from './providers/IndentFoldingProvider';
import { startMcpServer, getMcpServer } from './mcp/server';
// TEMPORARY decoration/annotation feature demo — delete src/demo/ and these two lines.
import { activateDecorationZoo } from './demo/DecorationZoo';
import { activateDecorationBench } from './demo/DecorationBench';
import { activateDecorationMini } from './demo/DecorationMini';
import { activateTimeline } from './timeline';

export const internalCommands = [
    'supercollider.internal.bootServer',
    'supercollider.internal.rebootServer',
    'supercollider.internal.killAllServers',
    'supercollider.internal.showServerWindow',
    'supercollider.internal.showServerMeter',
    'supercollider.internal.showScope',
    'supercollider.internal.showFreqscope',
    'supercollider.internal.dumpNodeTree',
    'supercollider.internal.dumpNodeTreeWithControls',
    'supercollider.internal.showNodeTree',
    'supercollider.internal.startRecording',
    'supercollider.internal.pauseRecording',
    'supercollider.internal.stopRecording',
    'supercollider.internal.cmdPeriod',
];

let supercolliderContext: SuperColliderContext = null;

const instanceIdKey = 'supercollider.instanceId';

function getInstanceId(context: vscode.ExtensionContext): string {
    let id = context.workspaceState.get<string>(instanceIdKey);
    if (!id) {
        id = randomUUID();
        context.workspaceState.update(instanceIdKey, id);
    }
    return id;
}

export async function activate(context: vscode.ExtensionContext) {
    // Register early, before VS Code tries to restore stale webview panels
    help.activate(context);

    // TEMPORARY: in-editor decoration demo, active only for a document
    // containing the `@decoration-zoo` marker. See demo/decoration-zoo.scd.
    context.subscriptions.push(activateDecorationZoo(context));
    context.subscriptions.push(activateDecorationBench(context));
    context.subscriptions.push(activateDecorationMini(context));

    // Records user code evaluations into the Timeline view. Subscribes to
    // evaluationEvents; nothing else depends on it, so this line and
    // src/timeline/ can be removed together.
    const timeline = activateTimeline(context);
    context.subscriptions.push(timeline);

    const outputChannel = vscode.window.createOutputChannel('supercollider', 'supercollider-log');
    context.subscriptions.push(outputChannel);

    const serverStatusBar = new ServerStatusBar();
    const controlPanel = new ControlPanel(context);
    const sclangInfoPanel = new SclangInfoWebviewProvider(context);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(SclangInfoWebviewProvider.viewType, sclangInfoPanel)
    );
    // Retained while hidden: its webview holds co-op audio connections.
    const coopPanel = new CoopViewProvider();
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(CoopViewProvider.viewType, coopPanel, {
            webviewOptions: { retainContextWhenHidden: true },
        })
    );

    vscode.languages.registerDocumentDropEditProvider({ language: 'supercollider' }, {
        provideDocumentDropEdits: (document: TextDocument, position: Position, dataTransfer: DataTransfer, token: CancellationToken) => {
            let files = [];
            dataTransfer.forEach((item) => {
                var file = item.asFile();
                if (file) {
                    files.push('"' + item.asFile().uri.path + '"');
                }
            });

            if (files.length == 1) {
                return new DocumentDropEdit(files[0]);
            } else {
                return new DocumentDropEdit('[' + files.join(', ') + ']');
            }
        }
    });

    // The LSP's folding provider contributes only a few special cases, and registering
    // it suppresses VS Code's built-in indentation folding - so supply that separately.
    context.subscriptions.push(
        vscode.languages.registerFoldingRangeProvider({ language: 'supercollider' }, new IndentFoldingProvider())
    );

    const configuration = workspace.getConfiguration();
    const formatterPath = configuration.get<string>('supercollider.sclang.formatterCmd');
    if (formatterPath && formatterPath.length > 0) {
        const formatter = new SuperColliderFormatter(
            outputChannel,
            formatterPath,
            4, true
        );
        context.subscriptions.push(formatter);
        vscode.languages.registerDocumentFormattingEditProvider({ language: 'supercollider' }, formatter);
    }

    const doActivate = async () => {
        try {
            if (!supercolliderContext) {
                supercolliderContext = new SuperColliderContext();
                context.subscriptions.push(supercolliderContext);
            }

            timeline.observeSclangState(supercolliderContext);

            await supercolliderContext.activate(outputChannel, context.globalState, getInstanceId(context));

            coopPanel.setContext(supercolliderContext);
            await supercolliderContext.startClient();

            sclangInfoPanel.setContext(supercolliderContext);

            // Wire up the MCP server and help browser to sclang now that it's ready
            getMcpServer()?.setContext(supercolliderContext);
            help.setContext(supercolliderContext);

            supercolliderContext.client.onNotification('supercollider/serverStatus', (data) => {
                serverStatusBar.updateStatusBar(data);
            });

            // Control panel notifications - new format
            supercolliderContext.client.onNotification('supercollider/controlPanelSpec', (data) => {
                controlPanel.updatePanelData(data.specification);
            });

            supercolliderContext.client.onNotification('supercollider/controlPanelValue', (data) => {
                controlPanel.updateValue(data.path, data.displayValue, data.normalizedValue);
            });

            supercolliderContext.client.onNotification('supercollider/controlPanelSelect', (data) => {
                controlPanel.selectControl(data.path);
            });

            // Legacy control panel notifications - keep for compatibility
            supercolliderContext.client.onNotification('supercollider/controlPanelData', (data) => {
                controlPanel.updatePanelData(data);
            });

            // Set the client so the control panel can send notifications back
            controlPanel.setClient(supercolliderContext.client);
        }
        catch (error) {
            outputChannel.append(error)
        }
    };

    // An empty place holder for the activate command, otherwise we'll get an
    // "command is not registered" error.

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.updateLanguageServer',
        async () => {
            const configuration = workspace.getConfiguration();
            const sclangPath = await getSclangPath();
            const sclangConfYaml = configuration.get<string>('supercollider.sclang.confYaml', defaults.userConfigPath());

            const tempFolder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vscode-supercollider'))
            const tempFilePath = path.join(tempFolder, 'boostrap.scd');

            // We expect that at least one of either install or update will work.
            // If BOTH fail, something is wrong and we exit with a non-zero error code.
            await fs.promises.writeFile(
                tempFilePath, `
                (
                var errorCount = 0;
                try { Quarks.install("https://github.com/scztt/LanguageServer.quark") } { |e| e.reportError; errorCount = errorCount + 1 };
                try { Quarks.update("https://github.com/scztt/LanguageServer.quark") } { |e| e.reportError; errorCount = errorCount + 1 };
                exit(if (errorCount > 1) { 1 } { 0 });
                )
            `);

            outputChannel.appendLine(`\n***Installing/Updating LanguageServer quark...***`);
            let output = ""
            const args = ['-l', sclangConfYaml, tempFilePath];
            let sclangProcess = cp.spawn(sclangPath, args);

            sclangProcess.stdout.on('data', (data: Buffer) => {
                output += data.toString();
            });

            sclangProcess.stderr.on('data', (data: Buffer) => {
                output += data.toString();
            });

            await new Promise((res, rej) => {
                sclangProcess.on('exit', (code) => {
                    if (code === 0) {
                        outputChannel.appendLine(`\n***LanguageServer quark installed/updated successfully.***`);
                        res(true);
                    } else {
                        outputChannel.appendLine(`\n***Problems installing the LanguageServer quark.***`);
                        outputChannel.appendLine(`Output from sclang:`);
                        for (const line of output.split('\n')) {
                            outputChannel.appendLine("    | " + line);
                        }
                        rej(`Failed to install/update LanguageServer quark. Run command to see error: \n\n${(sclangProcess.spawnargs).join(' ')}`);
                    }
                });
            })
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.restart',
        async () => {
            await supercolliderContext.restart();
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.showSclangWindow',
        async () => {
            await supercolliderContext.evaluateSnippet(
                'Window.allWindows !? _.last !? _.front;'
            );
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.bootServer',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.bootServer')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.rebootServer',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.rebootServer')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.killAllServers',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.killAllServers')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.showServerWindow',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.showServerWindow')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.showServerMeter',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.showServerMeter')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.showScope',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.showScope')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.showFreqscope',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.showFreqscope')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.dumpNodeTree',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.dumpNodeTree')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.dumpNodeTreeWithControls',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.dumpNodeTreeWithControls')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.showNodeTree',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.showNodeTree')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.startRecording',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.startRecording')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.pauseRecording',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.pauseRecording')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.stopRecording',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.stopRecording')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.cmdPeriod',
        async () => {
            supercolliderContext.executeCommand('supercollider.internal.cmdPeriod')
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.startMcpServer',
        async () => {
            await startMcpServer(outputChannel);
        }));

    context.subscriptions.push(vscode.commands.registerCommand(
        'supercollider.searchHelp',
        async () => {
            if (!supercolliderContext?.client?.isRunning()) {
                vscode.window.showWarningMessage('SuperCollider must be running to search help');
                return;
            }
            await help.searchHelp(supercolliderContext);
        }));

    context.subscriptions.push(serverStatusBar.getStatusBarItem());
    serverStatusBar.updateStatusBar({ running: false, unresponsive: false, avgCPU: 0, peakCPU: 0, numUGens: 0, numSynths: 0, numGroups: 0, numSynthDefs: 0 });

    // Start MCP server early so it's available when Claude Code connects.
    // sclang context is wired up later in doActivate() — tools will return
    // a helpful error if called before sclang is ready.
    const mcpEnabled = workspace.getConfiguration().get<boolean>('supercollider.mcp.enabled', false);
    if (mcpEnabled) {
        startMcpServer(outputChannel);
    }
    context.subscriptions.push({ dispose: () => getMcpServer()?.dispose() });

    doActivate();

    outputChannel.appendLine('SuperCollider extension activated');
}

async function deactivate() {
    help.deactivate();
    await supercolliderContext?.deactivate();
}

exports.activate = activate;
exports.deactivate = deactivate;
