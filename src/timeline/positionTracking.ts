// Keeps recorded evaluation ranges pointing at the right code as the file is
// edited.
//
// WHY NOT REPLAY DIFFS ON DEMAND. Reconstructing "where was line 10 when I ran
// this, given everything typed since" after the fact would mean diffing the
// file against a stored snapshot per record per lookup — expensive, and it
// needs snapshots we would otherwise not keep.
//
// But VS Code hands us every edit as it happens (onDidChangeTextDocument), so
// the same answer is available incrementally: when an edit lands, shift the
// ranges below it. The work per keystroke is O(records for that file), each a
// few integer comparisons — nothing measurable. The snapshot-and-diff cost
// your instinct flagged only exists in the on-demand formulation.
//
// LIMITS, stated rather than hidden:
//  - Only edits made while this extension is running are seen. A file changed
//    on disk, by git, or in another window is invisible; `positionStale`
//    marks the record so the UI can say so instead of jumping somewhere wrong.
//  - An edit INSIDE a recorded range extends or shrinks it. That is right for
//    "the region I ran, as it is now", which is what clicking the item should
//    reveal. The code that actually ran is stored verbatim and unaffected.
import * as vscode from 'vscode';
import { EvalRecord, EvalStore } from './store';

// Applies one content change to one stored range, returning the new line
// positions. Pure, so it is testable without an editor.
export function migrateRange(
    record: { startLine: number; endLine: number; startCharacter: number; endCharacter: number },
    change: {
        startLine: number; startCharacter: number;
        endLine: number; endCharacter: number;
        newText: string;
    }
): { startLine: number; endLine: number; startCharacter: number; endCharacter: number } | 'deleted' {
    const addedLines = (change.newText.match(/\r\n|\r|\n/g) ?? []).length;
    const removedLines = change.endLine - change.startLine;
    const lineDelta = addedLines - removedLines;

    // Entirely below the edit: shift by the net line change.
    if (change.endLine < record.startLine) {
        return {
            startLine: record.startLine + lineDelta,
            endLine: record.endLine + lineDelta,
            startCharacter: record.startCharacter,
            endCharacter: record.endCharacter,
        };
    }

    // Entirely above the edit: untouched.
    if (change.startLine > record.endLine) {
        return { ...record };
    }

    // A pure insertion at or before the range's start pushes the whole range
    // down. Checked before the containment test below, since an insertion has
    // start == end and would otherwise look like it "covers" the range.
    const isInsertion = change.startLine === change.endLine
        && change.startCharacter === change.endCharacter;
    if (isInsertion && change.startLine <= record.startLine) {
        return {
            startLine: record.startLine + lineDelta,
            endLine: record.endLine + lineDelta,
            startCharacter: record.startCharacter,
            endCharacter: record.endCharacter,
        };
    }

    // The edit replaced the whole recorded range: the code is gone.
    if (change.startLine <= record.startLine && change.endLine >= record.endLine) {
        return 'deleted';
    }

    // Overlapping. Work in terms of how many of the range's own lines the edit
    // removed, so the result still covers the surviving code.
    //
    // The edit removed [change.startLine, change.endLine]. Intersect that with
    // the record's lines to find how much of the RANGE went away, then place
    // the new start at the edit's start when the edit began above the range
    // (the surviving tail moves up to meet it) and leave it alone otherwise.
    const overlapStart = Math.max(change.startLine, record.startLine);
    const overlapEnd = Math.min(change.endLine, record.endLine);
    const removedFromRange = Math.max(0, overlapEnd - overlapStart);

    const startLine = change.startLine < record.startLine
        ? change.startLine
        : record.startLine;

    // Lines the range keeps, plus whatever the edit inserted inside it.
    const keptLines = (record.endLine - record.startLine) - removedFromRange;
    const endLine = startLine + Math.max(0, keptLines + addedLines);

    return {
        startLine,
        endLine: Math.max(startLine, endLine),
        startCharacter: record.startCharacter,
        endCharacter: record.endCharacter,
    };
}

export function trackPositions(store: EvalStore): vscode.Disposable {
    return vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0) return;

        const key = event.document.uri.toString();
        const records = store.liveEvalsForUri(key);
        if (records.length === 0) return;

        // VS Code delivers changes for one event in descending position order,
        // so applying them in sequence to the same coordinate space is safe.
        for (const change of event.contentChanges) {
            for (const record of records) {
                if (record.positionDeleted) continue;

                const next = migrateRange(record, {
                    startLine: change.range.start.line,
                    startCharacter: change.range.start.character,
                    endLine: change.range.end.line,
                    endCharacter: change.range.end.character,
                    newText: change.text,
                });

                if (next === 'deleted') {
                    record.positionDeleted = true;
                    record.positionMoved = true;
                    continue;
                }

                if (next.startLine !== record.startLine || next.endLine !== record.endLine) {
                    record.positionMoved = true;
                }
                record.startLine = next.startLine;
                record.endLine = next.endLine;
                record.startCharacter = next.startCharacter;
                record.endCharacter = next.endCharacter;
            }
        }

        store.notePositionsChanged();
    });
}
