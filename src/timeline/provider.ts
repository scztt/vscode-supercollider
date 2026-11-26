// Renders eval records into the Timeline view.
import * as vscode from 'vscode';
import {
    getTimelineApi,
    hasWorkspaceTimeline,
    Timeline,
    TimelineItemLike,
    TimelineOptions,
} from './api';
import { EvalRecord, EvalStore, MarkerRecord, TimelineRecord } from './store';

export const PROVIDER_ID = 'supercollider.evaluations';
const PROVIDER_LABEL = 'SuperCollider Evaluations';

function outcomeIcon(record: EvalRecord): vscode.ThemeIcon {
    switch (record.outcome) {
        case 'pending':
            return new vscode.ThemeIcon('loading~spin');
        case 'ok':
            return new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
        case 'compileError':
            // The code never ran — a different failure from one that ran and
            // threw, and worth a different glyph.
            return new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('testing.iconErrored'));
        case 'error':
            return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    }
}

function markerIcon(kind: MarkerRecord['kind']): vscode.ThemeIcon {
    switch (kind) {
        case 'sclangStart': return new vscode.ThemeIcon('debug-start');
        case 'sclangStop': return new vscode.ThemeIcon('debug-stop');
        case 'sclangRestart': return new vscode.ThemeIcon('debug-restart');
        case 'cmdPeriod': return new vscode.ThemeIcon('debug-pause');
        case 'serverBoot': return new vscode.ThemeIcon('vm-running');
        case 'serverQuit': return new vscode.ThemeIcon('vm-outline');
    }
}

function markerLabel(record: MarkerRecord): string {
    switch (record.kind) {
        case 'sclangStart': return 'sclang started';
        case 'sclangStop': return 'sclang stopped';
        case 'sclangRestart': return 'sclang recompiled';
        case 'cmdPeriod': return 'Cmd-. (stop all)';
        case 'serverBoot': return 'server booted';
        case 'serverQuit': return 'server quit';
    }
}

// The first non-blank, non-comment line of the evaluated code — the most
// recognizable one-line summary of what ran. Falls back to the first line.
function sourceSummary(source: string): string {
    const lines = source.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        if (trimmed === '(' || trimmed === ')') continue;
        if (trimmed.startsWith('//')) continue;
        return trimmed.length > 72 ? trimmed.slice(0, 71) + '…' : trimmed;
    }
    const first = (lines[0] ?? '').trim();
    return first.length > 72 ? first.slice(0, 71) + '…' : first;
}

function evalLabel(record: EvalRecord): string {
    if (record.regionName) return record.regionName;
    const summary = sourceSummary(record.source);
    if (summary.length > 0) return summary;
    return record.kind === 'line' ? 'line' : 'selection';
}

// The first meaningful line of an error report. sclang's errors run to many
// lines (the RECEIVER/ARGS/CALL STACK dump), and the first line is the part
// that identifies the failure.
function errorSummary(text: string): string | undefined {
    const lines = text.split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (lines.length === 0) return undefined;
    // Prefer the line that names the error over a bare "ERROR:" header.
    const named = lines.find((l) => /^(ERROR|WARNING)\b/i.test(l) && l.replace(/^(ERROR|WARNING):?\s*/i, '').length > 0)
        ?? lines.find((l) => !/^(ERROR|WARNING):?$/i.test(l))
        ?? lines[0];
    const cleaned = named.replace(/^ERROR:?\s*/i, '');
    return cleaned.length > 60 ? cleaned.slice(0, 59) + '…' : cleaned;
}

function describeLocation(record: EvalRecord): string {
    const base = vscode.Uri.parse(record.uri).path.split('/').pop() ?? '';
    const lineLabel = record.startLine === record.endLine
        ? `${record.startLine + 1}`
        : `${record.startLine + 1}–${record.endLine + 1}`;
    return `${base}:${lineLabel}`;
}

function evalTooltip(record: EvalRecord): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.supportThemeIcons = true;
    md.isTrusted = false;

    const when = new Date(record.timestamp);
    // Local wall-clock with millisecond precision: a burst of evals is
    // ordered within a single second, and seeing the ms is how you tell.
    const time = when.toLocaleTimeString(undefined, { hour12: false })
        + '.' + String(when.getMilliseconds()).padStart(3, '0');

    md.appendMarkdown(`**${describeLocation(record)}** · ${time}`);
    if (record.durationMs !== undefined) {
        md.appendMarkdown(` · ${formatDuration(record.durationMs)}`);
    }
    md.appendMarkdown(`\n\n`);

    if (record.staleAfterRestart) {
        md.appendMarkdown(`_sclang was restarted after this — its state is gone._\n\n`);
    }

    // Positional notes live here rather than in a notification: clicking the
    // item just reveals the tracked position, and the hover is where you look
    // if you want to know whether the file moved under it.
    if (record.positionDeleted) {
        md.appendMarkdown(`_The code at this position has since been replaced._\n\n`);
    } else if (record.positionStale) {
        md.appendMarkdown(`_From an earlier session: edits since then were not tracked._\n\n`);
    } else if (record.positionMoved) {
        md.appendMarkdown(`_The file has been edited since; the position follows it._\n\n`);
    }

    md.appendMarkdown('---\n\n');
    md.appendCodeblock(
        record.source + (record.sourceTruncated ? '\n// … truncated' : ''),
        'supercollider'
    );

    if (record.resultText !== undefined && record.resultText.length > 0) {
        md.appendMarkdown('\n\n---\n\n');
        md.appendMarkdown(
            record.outcome === 'ok' ? 'ʀᴇꜱᴜʟᴛ\n\n'
                : record.outcome === 'compileError' ? 'ᴄᴏᴍᴘɪʟᴇ ᴇʀʀᴏʀ\n\n'
                    : 'ᴇʀʀᴏʀ\n\n'
        );
        md.appendCodeblock(record.resultText, 'supercollider');
    }

    return md;
}

// Sub-millisecond round trips are common for a trivial expression, and
// "0 ms" reads as a missing measurement rather than a fast one.
function formatDuration(ms: number): string {
    if (ms < 1) return '<1 ms';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

function evalDescription(record: EvalRecord): string {
    const parts: string[] = [describeLocation(record)];

    if (record.outcome === 'pending') {
        parts.push('running…');
        return parts.join(' · ');
    }

    // On a failure the error is more useful in the limited space than the line
    // count, so it replaces it.
    if (record.outcome === 'compileError' || record.outcome === 'error') {
        const summary = record.resultText ? errorSummary(record.resultText) : undefined;
        parts.push(record.outcome === 'compileError' ? 'compile error' : 'error');
        if (summary) parts.push(summary);
        return parts.join(' · ');
    }

    if (record.lineCount > 1) parts.push(`${record.lineCount} lines`);
    if (record.durationMs !== undefined) parts.push(formatDuration(record.durationMs));
    // A result value is the point of a successful evaluation — show it.
    if (record.resultText && record.resultText.length > 0) {
        const oneLine = record.resultText.split(/\r\n|\r|\n/)[0].trim();
        if (oneLine.length > 0) {
            parts.push('⇒ ' + (oneLine.length > 40 ? oneLine.slice(0, 39) + '…' : oneLine));
        }
    }
    return parts.join(' · ');
}

function toItem(record: TimelineRecord): TimelineItemLike {
    if (record.type === 'marker') {
        return {
            // Unique id, so several markers in one millisecond stay distinct.
            id: record.id,
            timestamp: record.timestamp,
            label: markerLabel(record),
            description: record.detail,
            iconPath: markerIcon(record.kind),
            // No resourceUri: a marker is not a version of a file, and setting
            // one would let VS Code offer to diff it.
            contextValue: 'supercolliderMarker',
        };
    }

    return {
        id: record.id,
        timestamp: record.timestamp,
        label: evalLabel(record),
        description: evalDescription(record),
        tooltip: evalTooltip(record),
        iconPath: outcomeIcon(record),
        // Clicking an item reopens the exact code that ran, selected.
        command: {
            command: 'supercollider.timeline.revealEvaluation',
            title: 'Show evaluated code',
            arguments: [record],
        },
        // Deliberately NOT set. resourceUri makes VS Code treat the item as a
        // version of a file and offer to compare two of them; we have no
        // content provider for a past document state, so comparing would open
        // two copies of the file as it is NOW and silently claim it is a diff.
        // The label carries the location instead.
        //
        // resourceUri: uri,
        // Menus key off this (see package.json timeline/item/context). The
        // three values let a contribution target successes, failures, or both
        // via the /^supercolliderEval/ prefix.
        contextValue:
            record.outcome === 'ok' ? 'supercolliderEval'
                : record.outcome === 'pending' ? 'supercolliderEvalPending'
                    : 'supercolliderEvalError',
        accessibilityInformation: {
            label: `${evalLabel(record)}, ${record.outcome}, ${describeLocation(record)}`,
        },
    };
}

// Paginates a sorted record list against TimelineOptions. The cursor is just
// the index of the next record — stable enough for a prototype, and the view
// always re-requests from the top after a change.
function paginate(records: TimelineRecord[], options: TimelineOptions): Timeline {
    const start = options.cursor ? parseInt(options.cursor, 10) || 0 : 0;
    const limit = options.limit ?? records.length;
    const slice = records.slice(start, start + limit);
    const next = start + slice.length;

    return {
        items: slice.map(toItem),
        cursor: next < records.length ? String(next) : undefined,
    };
}

// Two views, registered under the same provider id so the Timeline view shows
// them as ONE source:
//
//  - per-file: the evaluations that ran in the open file. This is where they
//    interleave with VS Code's own Local History, since that declares
//    scheme "*" and registers a per-file provider only.
//  - workspace: every evaluation across the project, in the order it ran.
//    Necessarily shows no file edits — nothing contributes edit entries at
//    workspace scope, and the Timeline API has no reader for another
//    provider's items, so they cannot be merged in.
export function registerTimeline(store: EvalStore): vscode.Disposable {
    const api = getTimelineApi();
    if (!api) {
        // Older VS Code: no Timeline API. Everything else still works.
        return new vscode.Disposable(() => { });
    }

    const subscriptions: vscode.Disposable[] = [];

    // Both providers registered under the SAME id, which the API explicitly
    // supports: they then appear as one source in the Timeline view's filter.
    const fileChange = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
    subscriptions.push(fileChange);
    subscriptions.push(
        api.registerTimelineProvider(PROVIDER_ID, PROVIDER_LABEL, ['file', 'untitled'], {
            onDidChangeTimeline: fileChange.event,
            provideTimeline: (uri, opts) => paginate(store.forUri(uri), opts),
        })
    );

    // Absent on a build with only the per-file provider, in which case the
    // per-file view above is the whole feature.
    const workspaceChange = new vscode.EventEmitter<void>();
    if (hasWorkspaceTimeline(api)) {
        subscriptions.push(workspaceChange);
        subscriptions.push(
            api.registerWorkspaceTimelineProvider!(PROVIDER_ID, PROVIDER_LABEL, {
                onDidChangeWorkspaceTimeline: workspaceChange.event,
                // The whole-project record: every eval, every file, plus the
                // interpreter-lifecycle markers.
                provideWorkspaceTimeline: (opts) =>
                    paginate(store.all(), opts),
            })
        );
    }

    subscriptions.push(
        store.onDidChange(() => {
            // undefined = "all timelines from this provider changed", which is
            // right: a marker invalidates records across every file.
            fileChange.fire(undefined);
            workspaceChange.fire();
        })
    );

    return new vscode.Disposable(() => {
        // Dispose in reverse order so the emitters outlive the providers.
        subscriptions.reverse().forEach((d) => d.dispose());
    });
}
