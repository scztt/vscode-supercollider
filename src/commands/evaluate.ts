import * as vscode from 'vscode';
import {
    MarkdownString,
    Range,
    TextEditor,
    Uri
} from 'vscode';
import * as uuid from 'vscode-languageclient/lib/common/utils/uuid';
import * as vscodelc from 'vscode-languageclient/node';
import {
    CancellationToken,
    integer,
    ProtocolRequestType,
    StaticRegistrationOptions,
    TextDocumentLanguageFeature,
    TextDocumentRegistrationOptions,
    WorkDoneProgressOptions
} from 'vscode-languageclient/node';

import { SuperColliderContext, OutputMessage, EvaluationResult, EvaluationDelegate } from '../context';
import { evaluateHelpSelection } from './help';

function ensure(target, key) {
    if (target[key] === void 0) {
        target[key] = {};
    }
    return target[key];
}

let _globalOutputChannel: vscode.OutputChannel;

// These decorators are applied to evaluated regions of code during/after execution.
const evaluateDecorator = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(50, 50, 255, 0.05)",
    isWholeLine: true,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
});

const successDecorator = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(0, 255, 200, 0.05)",
    isWholeLine: true,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
});

const errorDecorator = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(255, 0, 0, 0.05)",
    isWholeLine: true,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
});

let evaluateUID = 0;

const configuration = vscode.workspace.getConfiguration()
const decoratorTimeout = 5000;

import * as vsls from 'vsls';

// Start and end execution actions
async function onEndEvaluate(textEditor: TextEditor, range: Range, responseText: string, isError: boolean, flashDelay: Promise<void>) {
    await flashDelay;
    textEditor.setDecorations(evaluateDecorator, []);

    if (isError) {
        textEditor.setDecorations(successDecorator, [])
        textEditor.setDecorations(errorDecorator, [{
            range: range,
            hoverMessage: new MarkdownString(responseText),
        }]);
    }
    else {
        textEditor.setDecorations(errorDecorator, [])
        textEditor.setDecorations(successDecorator, [{
            range: range,
            hoverMessage: new MarkdownString(responseText)
        }]);
    }
}

function onStartEvaluate(textEditor: TextEditor, range: Range) {
    let currentEvaluateUID = ++evaluateUID;

    textEditor.setDecorations(successDecorator, [])
    textEditor.setDecorations(errorDecorator, [])
    textEditor.setDecorations(evaluateDecorator, [{
        range: range,
        hoverMessage: "Evaluated the thing"
    }]);

    setTimeout(() => {
        // Execution has timed out, so clear - don't clear if we've had another evaluate in the mean time
        if (evaluateUID == currentEvaluateUID) {
            textEditor.setDecorations(evaluateDecorator, []);
        }
    }, decoratorTimeout);

    const decoratorFlashTime = configuration.get<integer>('supercollider.evaluate.flash_time', 50);
    let evaluateFlashDelay = new Promise<void>((res, err) => {
        setTimeout(res, decoratorFlashTime);
    });

    return (text: string, isError: boolean) => {
        if (evaluateUID == currentEvaluateUID) {
            onEndEvaluate(textEditor, range, text, isError, evaluateFlashDelay)
        }
    }
}

function currentDocumentSelection() {
    const activeTextEditor = vscode.window.activeTextEditor;
    if (!activeTextEditor)
        return null;

    return activeTextEditor.selection;
}

function currentDocumentLine() {
    const activeTextEditor = vscode.window.activeTextEditor;
    if (!activeTextEditor)
        return null;

    let selection = activeTextEditor.selection;
    let startLine = activeTextEditor.document.lineAt(selection.start);
    let endLine = activeTextEditor.document.lineAt(selection.end);
    let range = new Range(
        startLine.range.start,
        endLine.range.end);

    return range;
}

// Find a parenthesis-delimited region around a given line index (0-indexed).
// Works on an array of line strings. Returns { start, end } line indices or null.
export function findRegion(lines: string[], lineIndex: number): { start: number, end: number } | null {
    const startRE = /^\(\s*(\/\/)?\s*(.*)\s*$/;

    // Search backward for opening paren line
    let start = lineIndex;
    while (start >= 0 && !startRE.test(lines[start])) {
        start--;
    }
    if (start < 0) return null;

    // Track paren depth forward from the start line
    let parenDepth = 0;
    let inComment = false;
    let inLineComment = false;
    let inString = false;
    let inSymbol = false;
    let end = start;

    while (end < lines.length) {
        let lastCh;
        for (const ch of lines[end]) {
            const parsing = !inComment && !inLineComment && !inString && !inSymbol;

            if (!inComment && !inLineComment && !inSymbol && ch == "\"") {
                inString = !inString;
            }
            else if (!inComment && !inLineComment && !inString && ch == "\'") {
                inSymbol = !inSymbol;
            }
            else if (parsing && ch == "/" && lastCh == "/") {
                inLineComment = true;
            }
            else if (parsing && ch == "*" && lastCh == "/") {
                inComment = true;
            }
            else if (ch == "/" && lastCh == "*") {
                inComment = false;
            }
            else if (parsing && ch == "(") {
                parenDepth++;
            }
            else if (parsing && ch == ")") {
                parenDepth--;
            }

            lastCh = ch;
        }

        inLineComment = false;

        if (parenDepth == 0) {
            break;
        }

        if (end == lines.length - 1) {
            return null;
        }

        end++;
    }

    if (parenDepth !== 0) return null;

    return { start, end };
}

function currentDocumentRegion() {
    const activeTextEditor = vscode.window.activeTextEditor;
    if (!activeTextEditor)
        return null;

    const document = activeTextEditor.document;

    let selection = activeTextEditor.selection;
    const lineIndex = selection.start.line;
    const lines: string[] = [];
    for (let i = 0; i < document.lineCount; i++) {
        lines.push(document.lineAt(i).text);
    }

    const region = findRegion(lines, lineIndex);
    if (!region) return null;

    return new Range(
        document.lineAt(region.start).range.start,
        document.lineAt(region.end).range.end
    );
}

interface EvaluateSelectionProvider {
    evaluateString(document: vscode.TextDocument, range: Range): vscode.ProviderResult<EvaluateSelectionRequest.EvaluateSelectionResult>;
}

// A region that has been evaluated via the "evaluate region by name" picker.
// Tracked across files for the lifetime of the session, most-recent first.
interface RecentRegion {
    label: string,
    uri: string,        // document uri, as passed to supercollider.evaluateSelection
    range: any,         // lsp-style range, as passed to supercollider.evaluateSelection
    fileName: string    // workspace-relative path, used as the group heading
}

// A quick pick entry. `lensIndex` points back into the code lens array for
// regions in the current document; `recent` is set instead for entries in the
// "recently evaluated" section, which may belong to another file.
interface RegionItem extends vscode.QuickPickItem {
    lensIndex?: number,
    recent?: RecentRegion
}

// Label a file the way the picker shows it: relative to the workspace when it
// lives inside one, otherwise just the basename.
function workspaceRelative(uri: vscode.Uri): string {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder
        ? vscode.workspace.asRelativePath(uri, false)
        : uri.path.split('/').pop() || uri.toString();
}

const MAX_RECENT_REGIONS = 32;
let recentRegions: RecentRegion[] = [];

function pushRecentRegion(entry: RecentRegion) {
    // De-dupe on the region's identity (file + name) so re-running a region
    // moves it to the top rather than filling the list with copies.
    recentRegions = recentRegions.filter((r) => !(r.uri === entry.uri && r.label === entry.label));
    recentRegions.unshift(entry);
    recentRegions.length = Math.min(recentRegions.length, MAX_RECENT_REGIONS);
}

// Evaluate a recent region, bringing its document forward first. evaluateString()
// reads the source text out of the *active* editor, so the document must be
// focused before the range is evaluated or we would evaluate that range against
// whatever file happens to be frontmost.
async function evaluateRecentRegion(entry: RecentRegion) {
    const uri = vscode.Uri.parse(entry.uri);
    const active = vscode.window.activeTextEditor;

    if (!active || active.document.uri.toString() !== uri.toString()) {
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document, { preserveFocus: false });
    }

    await vscode.commands.executeCommand('supercollider.evaluateSelection', entry.uri, entry.range);
}

export function registerEvaluateProvider(context: SuperColliderContext, provider): vscode.Disposable {
    let subscriptions: vscode.Disposable[] = [];
    let lastEvaluated: Map<Uri, string[]> = new Map();

    subscriptions.push(
        vscode.commands.registerCommand(
            'supercollider.evaluateSelection',
            async (documentUri, inputRange) => {
                if (!documentUri && evaluateHelpSelection()) return;

                const document = documentUri
                    ? await vscode.workspace.openTextDocument(vscode.Uri.parse(documentUri))
                    : vscode.window.activeTextEditor?.document;

                if (!document) return;

                // Now you have the TextDocument
                let range: Range | null = (inputRange != null)
                    ? new vscode.Selection(
                        new vscode.Position(inputRange['start']['line'], inputRange['start']['character']),
                        new vscode.Position(inputRange['end']['line'], inputRange['end']['character']))
                    : currentDocumentSelection();

                if (range == null || range.isEmpty) {
                    range = currentDocumentLine();
                }

                if (range !== null) {
                    provider.evaluateString(document, range)
                }
            }));

    subscriptions.push(
        vscode.commands.registerCommand(
            'supercollider.evaluateLine',
            () => {
                if (evaluateHelpSelection()) return;
                if (!vscode.window.activeTextEditor) return;

                const document = vscode.window.activeTextEditor.document;
                const range = currentDocumentLine();
                if (range !== null) {
                    provider.evaluateString(document, range)
                }
            }));

    subscriptions.push(
        vscode.commands.registerCommand(
            'supercollider.evaluateRegion',
            () => {
                if (evaluateHelpSelection()) return;
                if (!vscode.window.activeTextEditor) return;

                const document = vscode.window.activeTextEditor.document;
                const range = currentDocumentRegion();
                if (range !== null) {
                    provider.evaluateString(document, range)
                }
            }));

    subscriptions.push(
        vscode.commands.registerCommand(
            'supercollider.evaluateRegionByName',
            async () => {
                if (!vscode.window.activeTextEditor) return;

                const document = vscode.window.activeTextEditor.document;
                let codeLensFeature = context.client.getFeature(vscodelc.CodeLensRequest.method);
                let documentSymbolProvider = context.client.getFeature(vscodelc.DocumentSymbolRequest.method);
                if (codeLensFeature && documentSymbolProvider) {
                    const cancel = {
                        isCancellationRequested: false,
                        onCancellationRequested: new vscode.EventEmitter().event
                    };

                    const lenses = await codeLensFeature.getProvider(document).provider.provideCodeLenses(document, cancel);
                    const symbols = await documentSymbolProvider.getProvider(document).provideDocumentSymbols(document, cancel);

                    // Items belonging to the current document. `recent` is set on
                    // entries mirrored into the "recently evaluated" section so that
                    // accepting either copy does the right thing.
                    const options: RegionItem[] = lenses.map((lens, i) => {
                        return {
                            label: symbols[i].name,
                            description: lens.command.command,
                            lensIndex: i,
                        }
                    });

                    const recentCount = vscode.workspace
                        .getConfiguration()
                        .get<number>('supercollider.evaluate.showRecentRegions', 5);

                    // The recents section is grouped by file, so regions drawn from
                    // several files read as a shallow tree rather than a flat jumble.
                    // Files are ordered by their most recent region, and regions stay
                    // in recency order within each file. Digit shortcuts are assigned
                    // in the order items are finally displayed.
                    const shown = recentCount > 0 ? recentRegions.slice(0, recentCount) : [];
                    const byFile = new Map<string, RecentRegion[]>();
                    for (const entry of shown) {
                        const group = byFile.get(entry.fileName);
                        if (group) {
                            group.push(entry);
                        } else {
                            byFile.set(entry.fileName, [entry]);
                        }
                    }

                    const recentItems: RegionItem[] = [];
                    let digit = 0;

                    let firstGroup = true;
                    for (const [fileName, entries] of byFile) {
                        // The first heading names the section as well as the file, so
                        // the recents never open with two stacked separators.
                        recentItems.push({
                            label: firstGroup ? `recent - ${fileName}` : fileName,
                            kind: vscode.QuickPickItemKind.Separator,
                        });
                        firstGroup = false;
                        for (const entry of entries) {
                            digit++;
                            recentItems.push({
                                label: entry.label,
                                description: digit <= 9 ? `$(keyboard) ${digit}` : undefined,
                                recent: entry,
                                // Keep recents visible even while the user filters, so a
                                // digit press is always unambiguous.
                                alwaysShow: true,
                            });
                        }
                    }

                    // Digit -> recent entry, for the numeric shortcuts below.
                    const byDigit = new Map<string, RegionItem>();
                    recentItems
                        .filter((item) => item.recent)
                        .forEach((item, i) => {
                            if (i < 9) byDigit.set(String(i + 1), item);
                        });

                    const items: RegionItem[] = recentItems.length > 0
                        ? [
                            ...recentItems,
                            { label: 'all regions in this file', kind: vscode.QuickPickItemKind.Separator },
                            ...options
                        ]
                        : options;

                    let quickPick = vscode.window.createQuickPick<RegionItem>();

                    const lastRegions = lastEvaluated.get(document.uri) || [];
                    quickPick.title = 'Evaluate region';
                    quickPick.placeholder = byDigit.size > 0
                        ? `Evaluate a region by name - press 1-${byDigit.size} for a recent region`
                        : 'Evaluate a region by name';
                    quickPick.items = items;
                    quickPick.canSelectMany = true;
                    quickPick.matchOnDetail = true;

                    const preselected = options.filter((item) => lastRegions.includes(item.label));
                    if (preselected.length == 1) {
                        quickPick.activeItems = preselected;
                    } else {
                        quickPick.activeItems = quickPick.selectedItems = preselected;
                    }
                    quickPick.show();

                    const selection = await new Promise<readonly RegionItem[] | undefined>((resolve) => {
                        // There is no per-item accelerator API, so a typed digit is
                        // intercepted from the filter box and treated as an immediate
                        // pick of the corresponding recent region.
                        quickPick.onDidChangeValue((value) => {
                            const item = byDigit.get(value);
                            if (item) {
                                quickPick.value = '';
                                resolve([item]);
                                quickPick.hide();
                            }
                        });
                        quickPick.onDidAccept(() => {
                            if (quickPick.selectedItems.length > 0) {
                                resolve(quickPick.selectedItems);
                            } else {
                                resolve(quickPick.activeItems);
                            }
                            quickPick.hide();
                        });
                        quickPick.onDidHide(() => {
                            resolve(undefined);
                            quickPick.dispose();
                        });
                    });

                    if (selection) {
                        const fromThisFile = selection.filter((item) => !item.recent);
                        if (fromThisFile.length > 0) {
                            lastEvaluated.set(document.uri, fromThisFile.map((item) => item.label));
                        }

                        for (let item of selection) {
                            if (item.recent) {
                                // May live in another file - focus it first.
                                await evaluateRecentRegion(item.recent);
                                pushRecentRegion(item.recent);
                            } else {
                                const lens = lenses[item.lensIndex];
                                await vscode.commands.executeCommand(
                                    'supercollider.evaluateSelection',
                                    ...lens.command.arguments);
                                pushRecentRegion({
                                    label: item.label,
                                    uri: lens.command.arguments[0],
                                    range: lens.command.arguments[1],
                                    fileName: workspaceRelative(document.uri),
                                });
                            }
                        }
                    }
                }

            }));

    return new vscode.Disposable(() => {
        subscriptions.forEach((d) => d.dispose());
    })
}

interface EvaluateSelectionOptions extends WorkDoneProgressOptions {
}

interface EvaluateSelectionRegistrationOptions extends EvaluateSelectionOptions, TextDocumentRegistrationOptions, StaticRegistrationOptions {
}

interface EvaluateSelectionMiddleware {
}

namespace EvaluateSelectionRequest {
    export const method = 'textDocument/evaluateSelection';

    export interface EvaluateSelectionParams {
        textDocument: vscodelc.TextDocumentIdentifier,
        sourceCode: string,
        guestUser?: string,
        range?: {
            start: { line: number, character: number },
            end?: { line: number, character: number }
        }
    }

    export interface EvaluateSelectionResult {
        compileError: string | undefined,
        result: string | undefined,
        error: string | undefined
    }

    export const type = new ProtocolRequestType<EvaluateSelectionParams, EvaluateSelectionResult, never, void, EvaluateSelectionRegistrationOptions>(method);
}

async function evaluateString(delegate: EvaluationDelegate, client, document: vscode.TextDocument, range: Range): Promise<EvaluateSelectionRequest.EvaluateSelectionResult> {
    const activeTextEditor = vscode.window.activeTextEditor;
    const liveshare = await vsls.getApi();

    if (!activeTextEditor)
        return { compileError: undefined, result: undefined, error: 'No active editor to evaluate in.' };

    const uri = vscode.Uri.file(document.fileName);
    const docIdentifier = vscodelc.TextDocumentIdentifier.create(uri.toString());

    const finishFunc = onStartEvaluate(activeTextEditor, range);

    const result = delegate.doEvaluate(
        docIdentifier,
        document.getText(range),
        null,
        {
            start: { line: range.start.line, character: range.start.character },
            end: { line: range.end.line, character: range.end.character }
        }
    );

    result.then((result) => {
        if (result.result !== undefined) {
            // const prefix = '⇒ ';
            // vscode.window.showInformationMessage(prefix + result.result);
            finishFunc(result.result, false);
        }
        else if (result.compileError !== undefined) {
            // const prefix = '⇏ ';
            // vscode.window.showErrorMessage(prefix + result.compileError);
            finishFunc(result.compileError, true);
        }
        else if (result.error !== undefined) {
            // const prefix = '⇏ ';
            // vscode.window.showErrorMessage(prefix + result.error);
            finishFunc(result.error, true);
        }
    });

    return result;

}

// @TODO A lot of boilerplate is required to register this as a feature, but in the end we just trigger the commands roughly the same way.
// Is there benefit here, apart from that we can specify client capabilities and pass options back to our client (which we do not do now anyway...)?
export class EvaluateSelectionFeature extends TextDocumentLanguageFeature<
    EvaluateSelectionOptions | boolean, EvaluateSelectionRegistrationOptions, EvaluateSelectionProvider, EvaluateSelectionMiddleware> {

    _context: SuperColliderContext;
    _evaluationDelegate: EvaluationDelegate;
    private outputSubscription: vscode.Disposable | null = null;

    constructor(client, context: SuperColliderContext, evaluationDelegate: EvaluationDelegate) {
        super(client, EvaluateSelectionRequest.type);
        this._context = context;
        this._evaluationDelegate = evaluationDelegate;
    }

    set evaluationDelegate(value: EvaluationDelegate) {
        this._evaluationDelegate = value;
    }

    fillClientCapabilities(capabilities) {
        (ensure(ensure(capabilities, 'textDocument'), 'evaluation')).evaluateSelection = true;
    }

    initialize(capabilities, documentSelector) {
        const options = this.getRegistrationOptions(documentSelector, capabilities.executionProvider);
        if (!options) {
            return;
        }
        this.register({
            id: uuid.generateUuid(),
            registerOptions: options
        });
    }

    registerLanguageProvider(): [vscode.Disposable, EvaluateSelectionProvider] {
        const provider: EvaluateSelectionProvider = {
            evaluateString: (document: vscode.TextDocument, range: Range) => {
                const that = this;
                const client = this._client;

                const provideEvaluateSelection = (document: vscode.TextDocument, range: Range) => {
                    return evaluateString(that._evaluationDelegate, client, document, range);
                };

                return provideEvaluateSelection(document, range);
            }
        };

        const disposable = vscode.Disposable.from(registerEvaluateProvider(this._context, provider));
        return [disposable, provider];
    }
};