// The record of code evaluations, in memory and persisted per workspace.
import * as vscode from 'vscode';
import {
    EvaluationKind,
    EvaluationOutcome,
    LifecycleKind,
    onDidChangeLifecycle,
    onDidEndEvaluation,
    onDidStartEvaluation,
} from '../evaluationEvents';

// The kinds come from the notifier, so there is one vocabulary rather than a
// parallel copy that can drift.
//
// MCP/agent evaluations are deliberately NOT recorded — the timeline is a
// record of what the USER did, and agent traffic would drown that signal. The
// MCP path (SuperColliderContext.evaluateWithTimeout) is never announced on
// the notifier, so the exclusion is structural, not a filter here.
export type EvalKind = EvaluationKind;

export type EvalOutcome = 'pending' | EvaluationOutcome;

export interface EvalRecord {
    // Unique and monotonic within a session; also the TimelineItem id, which
    // is what lets several evaluations share one timestamp and still be
    // addressable individually.
    id: string;

    // Milliseconds since the epoch, from Date.now() at submit time.
    timestamp: number;

    // Monotonic submit counter. Two evaluations in the same millisecond are
    // common (evaluateRegionByName fires a whole multi-selection in one go),
    // and `timestamp` alone cannot order them — this can.
    seq: number;

    // Where the code came from.
    uri: string;
    // 0-indexed, in the document as it was at evaluation time.
    startLine: number;
    endLine: number;
    startCharacter: number;
    endCharacter: number;

    kind: EvalKind;
    // The region's name, when evaluateRegionByName supplied one.
    regionName?: string;

    // The evaluated text. Truncated on store to keep workspaceState small;
    // `sourceTruncated` says whether anything was dropped.
    source: string;
    sourceTruncated: boolean;
    // Line count of the ORIGINAL source, before truncation.
    lineCount: number;

    outcome: EvalOutcome;
    // Result value, or the error/compile-error text.
    resultText?: string;
    // Round-trip duration in ms; undefined while pending.
    durationMs?: number;

    // Set when sclang was restarted/recompiled after this evaluation, so the
    // interpreter state it ran against is gone.
    staleAfterRestart?: boolean;

    // Set once the file has been edited in a way that moved this range. The
    // range is kept up to date (see positionTracking.ts), but the code now at
    // that position may differ from what ran — `source` is the record of what
    // actually ran.
    positionMoved?: boolean;

    // Set when an edit replaced the recorded range outright: there is no
    // longer anywhere sensible to jump to.
    positionDeleted?: boolean;

    // Set on a record restored from storage. Edits made while the extension
    // was not running are invisible to position tracking, so the range cannot
    // be trusted even though it was correct when written.
    positionStale?: boolean;
}

// A marker for an interpreter-lifecycle event. These are what make the
// timeline a record of PROJECT STATE and not just of keystrokes: an eval that
// happened before a recompile ran against a different world than one after it.
export type MarkerKind = LifecycleKind;

export interface MarkerRecord {
    id: string;
    timestamp: number;
    seq: number;
    kind: MarkerKind;
    detail?: string;
}

export type TimelineRecord =
    | ({ type: 'eval' } & EvalRecord)
    | ({ type: 'marker' } & MarkerRecord);

const STORAGE_KEY = 'supercollider.timeline.records.v1';

// Keep the persisted source snippet small — workspaceState is not a database
// and is read synchronously at activation.
const MAX_SOURCE_CHARS = 2000;

export interface StoreLimits {
    maxRecords: number;
    persist: boolean;
}

export class EvalStore implements vscode.Disposable {
    private records: TimelineRecord[] = [];
    private seqCounter = 0;
    private idCounter = 0;
    private readonly sessionId = Date.now().toString(36);

    private changeEmitter = new vscode.EventEmitter<void>();
    // Fired whenever records are added or mutated, so the providers can tell
    // the Timeline view to re-request.
    readonly onDidChange = this.changeEmitter.event;

    // Coalesce bursts: evaluateRegionByName can append a dozen records in one
    // tick, and one refresh for the batch is enough.
    private changeTimer: NodeJS.Timeout | undefined;
    private saveTimer: NodeJS.Timeout | undefined;

    constructor(
        private readonly state: vscode.Memento,
        private limits: StoreLimits
    ) {
        this.load();
    }

    setLimits(limits: StoreLimits) {
        this.limits = limits;
        this.trim();
        this.scheduleSave();
        this.scheduleChange();
    }

    private nextId(): string {
        return `${this.sessionId}-${this.idCounter++}`;
    }

    private load() {
        const raw = this.state.get<TimelineRecord[]>(STORAGE_KEY);
        if (!Array.isArray(raw)) return;
        // Defensive: a record written by a future version may be missing
        // fields this version reads. Drop anything that does not look right
        // rather than letting the provider throw on every refresh.
        this.records = raw.filter((r) =>
            r && typeof (r as any).timestamp === 'number' && typeof (r as any).id === 'string'
        );
        // Reloaded evals ran in a previous process, so their interpreter state
        // is definitionally gone — and any edit made while we were not
        // running was not tracked, so their ranges are no longer trustworthy.
        for (const r of this.records) {
            if (r.type === 'eval') {
                r.staleAfterRestart = true;
                r.positionStale = true;
            }
        }
        this.trim();
    }

    private scheduleSave() {
        if (!this.limits.persist) return;
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            // Fire and forget: a failed write is not worth interrupting an
            // evaluation over.
            void this.state.update(STORAGE_KEY, this.records);
        }, 1000);
    }

    private scheduleChange() {
        if (this.changeTimer) return;
        this.changeTimer = setTimeout(() => {
            this.changeTimer = undefined;
            this.changeEmitter.fire();
        }, 50);
    }

    private trim() {
        const max = Math.max(0, this.limits.maxRecords);
        if (this.records.length > max) {
            // Newest kept: the array is append-ordered, so drop from the front.
            this.records.splice(0, this.records.length - max);
        }
    }

    // Subscribe to the evaluation notifier. The store is a pure consumer:
    // nothing in the evaluate path knows it exists, so removing the timeline
    // means deleting this folder and one registerTimeline() call.
    listen(): vscode.Disposable {
        const pending = new Map<number, { type: 'eval' } & EvalRecord>();

        const subs = [
            onDidStartEvaluation((e) => {
                const lineCount = e.sourceCode.length === 0 ? 0 : e.sourceCode.split('\n').length;
                const truncated = e.sourceCode.length > MAX_SOURCE_CHARS;

                const record: { type: 'eval' } & EvalRecord = {
                    type: 'eval',
                    id: this.nextId(),
                    timestamp: e.timestamp,
                    seq: this.seqCounter++,
                    uri: e.document.toString(),
                    startLine: e.range.start.line,
                    endLine: e.range.end.line,
                    startCharacter: e.range.start.character,
                    endCharacter: e.range.end.character,
                    kind: e.kind,
                    regionName: e.regionName,
                    source: truncated ? e.sourceCode.slice(0, MAX_SOURCE_CHARS) : e.sourceCode,
                    sourceTruncated: truncated,
                    lineCount,
                    outcome: 'pending',
                };

                pending.set(e.token, record);
                this.records.push(record);
                this.trim();
                this.scheduleChange();
                // No save yet: a pending record settles within milliseconds.
            }),

            onDidEndEvaluation((e) => {
                const record = pending.get(e.token);
                if (!record) return;
                pending.delete(e.token);
                record.outcome = e.outcome;
                record.resultText = e.text;
                record.durationMs = e.durationMs;
                this.scheduleChange();
                this.scheduleSave();
            }),

            onDidChangeLifecycle((e) => {
                this.addMarker(e.kind, e.detail);
            }),
        ];

        return new vscode.Disposable(() => subs.forEach((d) => d.dispose()));
    }

    addMarker(kind: MarkerKind, detail?: string) {
        // A restart invalidates the interpreter state every prior eval ran
        // against — mark them, so the timeline can show the boundary.
        if (kind === 'sclangRestart' || kind === 'sclangStop' || kind === 'sclangStart') {
            for (const r of this.records) {
                if (r.type === 'eval') r.staleAfterRestart = true;
            }
        }

        this.records.push({
            type: 'marker',
            id: this.nextId(),
            timestamp: Date.now(),
            seq: this.seqCounter++,
            kind,
            detail,
        });
        this.trim();
        this.scheduleChange();
        this.scheduleSave();
    }

    // Newest first, which is the order the Timeline view wants. Ties on
    // timestamp are broken by seq so a burst keeps its submit order.
    all(): TimelineRecord[] {
        return this.records.slice().sort((a, b) =>
            b.timestamp - a.timestamp || b.seq - a.seq
        );
    }

    // Mutable eval records for one file, for position tracking. Returns the
    // live objects on purpose — the tracker edits them in place, which is why
    // it must pair every change with notePositionsChanged().
    liveEvalsForUri(uriString: string): EvalRecord[] {
        const out: EvalRecord[] = [];
        for (const r of this.records) {
            if (r.type === 'eval' && r.uri === uriString) out.push(r);
        }
        return out;
    }

    // Called after the tracker mutates ranges in place.
    notePositionsChanged() {
        this.scheduleChange();
        this.scheduleSave();
    }

    find(id: string): TimelineRecord | undefined {
        return this.records.find((r) => r.id === id);
    }

    forUri(uri: vscode.Uri): TimelineRecord[] {
        const key = uri.toString();
        return this.all().filter((r) => r.type === 'marker' || r.uri === key);
    }

    clear() {
        this.records = [];
        void this.state.update(STORAGE_KEY, []);
        this.changeEmitter.fire();
    }

    dispose() {
        if (this.changeTimer) clearTimeout(this.changeTimer);
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            if (this.limits.persist) void this.state.update(STORAGE_KEY, this.records);
        }
        this.changeEmitter.dispose();
    }
}
