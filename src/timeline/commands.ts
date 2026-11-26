// Commands for timeline items. Registered by the timeline feature only, so
// nothing outside src/timeline/ refers to them.
import * as vscode from 'vscode';
import { EvalRecord, EvalStore, TimelineRecord } from './store';
import { snapshotUri } from './snapshotProvider';

// Open the exact code that ran, as a read-only document.
async function openSnapshot(record: TimelineRecord | undefined) {
    if (!record || record.type !== 'eval') return;
    const label = record.regionName ?? `evaluation ${new Date(record.timestamp).toLocaleTimeString()}`;
    const doc = await vscode.workspace.openTextDocument(snapshotUri(record.id, label));
    await vscode.window.showTextDocument(doc, { preview: true });
}

// Diff what ran against what the file says now. This is the useful gesture
// when you have been iterating: it shows exactly what you changed since.
async function diffWithCurrent(record: TimelineRecord | undefined) {
    if (!record || record.type !== 'eval') return;
    const label = record.regionName ?? 'evaluation';
    await vscode.commands.executeCommand(
        'vscode.diff',
        snapshotUri(record.id, label),
        vscode.Uri.parse(record.uri),
        `${label} (evaluated) ↔ current`,
        { preview: true }
    );
}

// Re-open the code a past evaluation ran, and select it.
//
// The stored range is kept up to date as the file is edited (see
// positionTracking.ts), so this usually lands on the right code. Where it
// cannot — the range was deleted, or the record predates this session — we say
// so and offer the exact source instead of jumping somewhere misleading.
async function revealEvaluation(record: TimelineRecord | undefined) {
    if (!record || record.type !== 'eval') return;

    // The recorded range was replaced outright, so there is nothing in the
    // live file to select. Show what ran instead of jumping somewhere wrong —
    // no prompt, since there is only one sensible thing to do.
    if (record.positionDeleted) {
        await openSnapshot(record);
        return;
    }

    const uri = vscode.Uri.parse(record.uri);
    let document: vscode.TextDocument;
    try {
        document = await vscode.workspace.openTextDocument(uri);
    } catch {
        vscode.window.showWarningMessage(
            `Could not open ${uri.fsPath} — the file may have been moved or deleted.`
        );
        return;
    }

    const lastLine = Math.max(0, document.lineCount - 1);
    const startLine = Math.min(record.startLine, lastLine);
    const endLine = Math.min(record.endLine, lastLine);
    const start = new vscode.Position(
        startLine,
        Math.min(record.startCharacter, document.lineAt(startLine).text.length)
    );
    const end = new vscode.Position(
        endLine,
        Math.min(record.endCharacter, document.lineAt(endLine).text.length)
    );

    const editor = await vscode.window.showTextDocument(document, { preserveFocus: false });
    editor.selection = new vscode.Selection(start, end);
    editor.revealRange(
        new vscode.Range(start, end),
        vscode.TextEditorRevealType.InCenterIfOutsideViewport
    );
}

// Put a past evaluation's exact source on the clipboard — the stored text,
// not whatever the file says now.
async function copySource(record: TimelineRecord | undefined) {
    if (!record || record.type !== 'eval') return;
    await vscode.env.clipboard.writeText(record.source);
    // No toast on the ordinary path — a copy that worked speaks for itself.
    // Truncation is the one case the user cannot see from the clipboard.
    if (record.sourceTruncated) {
        vscode.window.showWarningMessage(
            'Copied evaluated code, truncated — it exceeded the stored source limit.'
        );
    }
}

// Run a past evaluation again, from its stored text. Goes through the normal
// evaluate command so it is announced on the notifier like any other user
// evaluation, and therefore lands on the timeline as a NEW entry.
async function reEvaluate(record: TimelineRecord | undefined) {
    if (!record || record.type !== 'eval') return;
    await vscode.commands.executeCommand(
        'supercollider.evaluateSelection',
        record.uri,
        {
            start: { line: record.startLine, character: record.startCharacter },
            end: { line: record.endLine, character: record.endCharacter },
        }
    );
}

export function registerTimelineCommands(store: EvalStore): vscode.Disposable {
    const subscriptions = [
        vscode.commands.registerCommand(
            'supercollider.timeline.revealEvaluation',
            revealEvaluation
        ),
        vscode.commands.registerCommand(
            'supercollider.timeline.copySource',
            copySource
        ),
        vscode.commands.registerCommand(
            'supercollider.timeline.reEvaluate',
            reEvaluate
        ),
        vscode.commands.registerCommand(
            'supercollider.timeline.openSnapshot',
            openSnapshot
        ),
        vscode.commands.registerCommand(
            'supercollider.timeline.diffWithCurrent',
            diffWithCurrent
        ),
        vscode.commands.registerCommand(
            'supercollider.timeline.clear',
            async () => {
                const yes = 'Clear';
                const answer = await vscode.window.showWarningMessage(
                    'Clear the SuperCollider evaluation history for this workspace?',
                    { modal: true },
                    yes
                );
                if (answer === yes) store.clear();
            }
        ),
    ];

    return new vscode.Disposable(() => subscriptions.forEach((d) => d.dispose()));
}
