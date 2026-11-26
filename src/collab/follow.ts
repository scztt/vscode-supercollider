import * as vscode from 'vscode';
import { EvaluatedRange } from '../context';

/**
 * Co-op "follow": when someone else evaluates code, show where. The editor
 * jumps to it and the code is highlighted with their name for a moment —
 * unless you are typing or clicking, when it only highlights, and only if that
 * document is already in view.
 */
export class CoopFollower implements vscode.Disposable {
    enabled = false;

    private _lastActivity = 0;
    private readonly _highlight = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('editor.wordHighlightStrongBackground'),
        borderRadius: '2px',
    });
    private readonly _timers = new Map<vscode.TextEditor, NodeJS.Timeout>();
    private readonly _subscriptions: vscode.Disposable[];

    constructor() {
        this._subscriptions = [
            this._highlight,
            vscode.window.onDidChangeTextEditorSelection((e) => {
                // Only your own keyboard and mouse: others' edits move selections too.
                if (e.kind === vscode.TextEditorSelectionChangeKind.Keyboard
                    || e.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
                    this._lastActivity = Date.now();
                }
            }),
        ];
    }

    async show(uri: vscode.Uri, at: EvaluatedRange, user: string) {
        if (!this.enabled) {
            return;
        }
        const busy = Date.now() - this._lastActivity < 2000;
        let editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
        try {
            if (!busy) {
                const document = editor?.document ?? await vscode.workspace.openTextDocument(uri);
                editor = await vscode.window.showTextDocument(document, {
                    viewColumn: editor?.viewColumn, preserveFocus: true, preview: true,
                });
            }
        } catch {
            return;   // Not a document this participant can open.
        }
        if (!editor) {
            return;
        }
        const range = displayRange(editor.document, at);
        if (!busy) {
            editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        this._flash(editor, range, user);
    }

    private _flash(editor: vscode.TextEditor, range: vscode.Range, user: string) {
        editor.setDecorations(this._highlight, [{
            range,
            renderOptions: {
                after: {
                    contentText: `  ${user}`,
                    color: new vscode.ThemeColor('editorCodeLens.foreground'),
                    fontStyle: 'italic',
                },
            },
        }]);
        clearTimeout(this._timers.get(editor));
        this._timers.set(editor, setTimeout(() => {
            this._timers.delete(editor);
            editor.setDecorations(this._highlight, []);
        }, 1500));
    }

    dispose() {
        this._timers.forEach((timer) => clearTimeout(timer));
        this._subscriptions.forEach((s) => s.dispose());
    }
}

// A region ending at the start of a line ends, as shown, on the line before.
function displayRange(document: vscode.TextDocument, at: EvaluatedRange): vscode.Range {
    const end = at.end ?? at.start;
    const last = Math.min(end.line, document.lineCount - 1);
    const endPosition = end.character === 0 && end.line > at.start.line
        ? document.lineAt(Math.min(end.line - 1, document.lineCount - 1)).range.end
        : new vscode.Position(last, end.character);
    return new vscode.Range(new vscode.Position(Math.min(at.start.line, last), at.start.character), endPosition);
}
