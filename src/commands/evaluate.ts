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
import { announceEvaluation, EvaluationKind } from '../evaluationEvents';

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

// Evaluation-result hovers carry a small-caps label, matching the alphabet the
// LSP's own hover headers use (see LSPDatabase.sc: ᴄʟᴀꜱꜱ / ᴍᴇᴛʜᴏᴅ / ᴇɴᴠ ᴠᴀʀ).
// Without one, a result hover and a class hover look alike on the same line.
//
// Not superscripted, and no bold name beside it: the LSP pairs "**SinOsc**" with
// a <sup>ᴄʟᴀꜱꜱ</sup> because the name carries the information and the tag only
// says what kind of thing it is. Here the tag IS the whole header, so a bold
// "result" next to ʀᴇꜱᴜʟᴛ just said it twice.
function resultHover(responseText: string, isError: boolean): MarkdownString {
    const md = new MarkdownString();
    md.appendMarkdown(isError ? 'ᴇʀʀᴏʀ\n\n---\n\n' : 'ʀᴇꜱᴜʟᴛ\n\n---\n\n');
    // The payload is sclang output, not markdown: append it as a literal so a
    // result containing *, _ or backticks is shown verbatim.
    md.appendCodeblock(responseText, 'supercollider');
    return md;
}

function pendingHover(): MarkdownString {
    const md = new MarkdownString();
    md.appendMarkdown('ʀᴜɴɴɪɴɢ');
    return md;
}

// Start and end execution actions
async function onEndEvaluate(textEditor: TextEditor, range: Range, responseText: string, isError: boolean, flashDelay: Promise<void>) {
    await flashDelay;
    textEditor.setDecorations(evaluateDecorator, []);

    if (isError) {
        textEditor.setDecorations(successDecorator, [])
        textEditor.setDecorations(errorDecorator, [{
            range: range,
            hoverMessage: resultHover(responseText, true),
        }]);
    }
    else {
        textEditor.setDecorations(errorDecorator, [])
        textEditor.setDecorations(successDecorator, [{
            range: range,
            hoverMessage: resultHover(responseText, false)
        }]);
    }
}

function onStartEvaluate(textEditor: TextEditor, range: Range) {
    let currentEvaluateUID = ++evaluateUID;

    textEditor.setDecorations(successDecorator, [])
    textEditor.setDecorations(errorDecorator, [])
    textEditor.setDecorations(evaluateDecorator, [{
        range: range,
        hoverMessage: pendingHover()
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

    // Search backward for an opening paren line whose region actually encloses
    // lineIndex. A nearer candidate may belong to a sibling region that already
    // closed above the cursor - in that case keep searching outward.
    let start = lineIndex;
    while (start >= 0) {
        if (startRE.test(lines[start])) {
            const end = findRegionEnd(lines, start);
            if (end !== null && end >= lineIndex) {
                return { start, end };
            }
        }
        start--;
    }
    return null;
}

// Scan forward from an opening paren line, returning the line index where the
// region closes, or null if it never balances.
function findRegionEnd(lines: string[], start: number): number | null {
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

    return end;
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
    evaluateString(document: vscode.TextDocument, range: Range, kind?: EvaluationKind, regionName?: string): vscode.ProviderResult<EvaluateSelectionRequest.EvaluateSelectionResult>;
}

export function registerEvaluateProvider(context: SuperColliderContext, provider): vscode.Disposable {
    let subscriptions: vscode.Disposable[] = [];
    let lastEvaluated: Map<Uri, string[]> = new Map();

    subscriptions.push(
        vscode.commands.registerCommand(
            'supercollider.evaluateSelection',
            async (documentUri, inputRange, regionName?: string) => {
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
                    // A caller-supplied range comes from a CodeLens or the
                    // "by name" picker, which names the region it ran.
                    provider.evaluateString(document, range, inputRange != null ? 'region' : 'selection', regionName)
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
                    provider.evaluateString(document, range, 'line')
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
                    provider.evaluateString(document, range, 'region')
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

                    const options: vscode.QuickPickItem[] = lenses.map((lens, i) => {
                        var regionName = symbols[i].name;
                        return {
                            label: regionName,
                            description: lens.command.command,
                            command: lens.command.command,
                        }
                    });

                    let quickPick = vscode.window.createQuickPick();

                    const lastRegions = lastEvaluated.get(document.uri) || [];
                    quickPick.placeholder = 'Evaluate a region by name';
                    quickPick.items = options;
                    quickPick.canSelectMany = true;

                    const preselected = options.filter((item) => lastRegions.includes(item.label));
                    if (preselected.length == 1) {
                        quickPick.activeItems = preselected;
                    } else {
                        quickPick.activeItems = quickPick.selectedItems = preselected;
                    }
                    quickPick.show();

                    const selection = await new Promise<readonly vscode.QuickPickItem[] | undefined>((resolve) => {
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
                        lastEvaluated.set(document.uri, selection.map((item) => item.label));
                        for (let item of selection) {

                            vscode.commands.executeCommand(
                                'supercollider.evaluateSelection',
                                ...lenses[options.indexOf(item)].command.arguments,
                                item.label);
                            ;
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

async function evaluateString(delegate: EvaluationDelegate, client, document: vscode.TextDocument, range: Range, kind: EvaluationKind = 'unknown', regionName?: string): Promise<EvaluateSelectionRequest.EvaluateSelectionResult> {
    const activeTextEditor = vscode.window.activeTextEditor;
    const liveshare = await vsls.getApi();

    if (!activeTextEditor)
        return { compileError: undefined, result: undefined, error: 'No active editor to evaluate in.' };

    // A co-op guest's documents are shared ones (vsls:, p2p-live-share:): send
    // their URI as is, and the host maps it to its own file. An untitled
    // buffer is sent as is too (untitled:Untitled-1): it is synced under that
    // URI, and diagnostics published to it land on the editor. Rewriting it as
    // Uri.file(fileName) made file:///Untitled-1, a file no editor shows.
    const uri = document.uri.scheme === 'file' ? vscode.Uri.file(document.fileName) : document.uri;
    const docIdentifier = vscodelc.TextDocumentIdentifier.create(uri.toString());

    const sourceCode = document.getText(range);

    const finishFunc = onStartEvaluate(activeTextEditor, range);

    // Announce this evaluation for anything keeping a record of them (see
    // evaluationEvents.ts). With no subscribers this is a no-op, and a
    // subscriber cannot affect the evaluation.
    const announceFinish = announceEvaluation({
        document: uri,
        range,
        sourceCode,
        kind,
        regionName,
    });
    // Pass where this text came from: the server maps snippet positions back
    // onto document lines with it, and defaults to the top of the file without.
    const result = delegate.doEvaluate(
        docIdentifier,
        sourceCode,
        undefined,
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
            announceFinish('ok', result.result);
        }
        else if (result.compileError !== undefined) {
            // const prefix = '⇏ ';
            // vscode.window.showErrorMessage(prefix + result.compileError);
            finishFunc(result.compileError, true);
            announceFinish('compileError', result.compileError);
        }
        else if (result.error !== undefined) {
            // const prefix = '⇏ ';
            // vscode.window.showErrorMessage(prefix + result.error);
            finishFunc(result.error, true);
            announceFinish('error', result.error);
        }
    }, (err) => {
        // A rejected request still settles the announcement, so a recorder
        // does not keep a pending entry for ever.
        announceFinish('error', err instanceof Error ? err.message : String(err));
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
            evaluateString: (document: vscode.TextDocument, range: Range, kind?: EvaluationKind, regionName?: string) => {
                const that = this;
                const client = this._client;

                const provideEvaluateSelection = (document: vscode.TextDocument, range: Range) => {
                    return evaluateString(that._evaluationDelegate, client, document, range, kind, regionName);
                };

                return provideEvaluateSelection(document, range);
            }
        };

        const disposable = vscode.Disposable.from(registerEvaluateProvider(this._context, provider));
        return [disposable, provider];
    }
};