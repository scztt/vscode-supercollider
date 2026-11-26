// Serves the code a past evaluation actually ran, as a read-only document.
//
// This is the honest answer to "where was this?" when the file has since been
// edited. The stored source is exact — it is the text that was sent to sclang
// — whereas a position in the current file is at best a good guess. So the
// timeline offers both: jump to the (tracked) position in the live file, or
// open what actually ran.
//
// Because these are real documents with a uri, VS Code's diff editor works on
// them for free: `vscode.diff` against the live file shows what changed since
// the evaluation, and two snapshots can be compared with each other.
import * as vscode from 'vscode';
import { EvalStore } from './store';

export const SNAPSHOT_SCHEME = 'supercollider-eval';

// supercollider-eval:/<label>.scd?id=<record id>
//
// The path carries a readable name (it is what the editor tab shows) and the
// query carries the record id, which is what we actually resolve by.
export function snapshotUri(recordId: string, label: string): vscode.Uri {
    // Keep the path a plausible filename so the editor picks SuperCollider
    // syntax highlighting from the extension.
    const safe = label.replace(/[^\w.\- ]+/g, '_').slice(0, 60) || 'evaluation';
    return vscode.Uri.from({
        scheme: SNAPSHOT_SCHEME,
        path: `/${safe}.scd`,
        query: `id=${encodeURIComponent(recordId)}`,
    });
}

export function registerSnapshotProvider(store: EvalStore): vscode.Disposable {
    const provider: vscode.TextDocumentContentProvider = {
        provideTextDocumentContent(uri: vscode.Uri): string {
            const params = new URLSearchParams(uri.query);
            const id = params.get('id');
            if (!id) return '// No evaluation id in this uri.';

            const record = store.find(id);
            if (!record || record.type !== 'eval') {
                // Records are trimmed to maxRecords, so an old snapshot tab
                // can outlive its record. Say so rather than show nothing.
                return '// This evaluation is no longer in the history\n'
                    + '// (it was dropped when the record limit was reached).';
            }

            const when = new Date(record.timestamp);
            const header = [
                `// Evaluated ${when.toLocaleString()}`,
                `// ${vscode.Uri.parse(record.uri).path} lines ${record.startLine + 1}–${record.endLine + 1}`,
                record.outcome === 'ok'
                    ? `// Result: ${(record.resultText ?? '').split('\n')[0]}`
                    : `// ${record.outcome === 'compileError' ? 'Compile error' : 'Error'}: ${(record.resultText ?? '').split('\n')[0]}`,
                '',
            ].join('\n');

            return header
                + record.source
                + (record.sourceTruncated
                    ? '\n\n// … truncated: this evaluation exceeded the stored source limit.'
                    : '');
        },
    };

    return vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, provider);
}
