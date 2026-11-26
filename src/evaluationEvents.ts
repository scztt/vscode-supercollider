// A notification channel for code evaluations.
//
// This module is deliberately self-contained and knows nothing about what
// consumes it: `evaluate.ts` announces that an evaluation started and later
// how it finished, and anything interested (the Timeline view, a log, a test)
// subscribes. Nothing here depends on a consumer existing — with no listeners
// an announcement is a no-op, so this is safe to land on its own.
//
// Scope: USER-initiated evaluations only. The MCP/agent path
// (SuperColliderContext.evaluateWithTimeout) does not go through
// `evaluate.ts`'s evaluateString and so is not announced here.
import * as vscode from 'vscode';

// Which editor gesture produced the evaluation.
export type EvaluationKind = 'selection' | 'line' | 'region' | 'regionByName' | 'unknown';

export type EvaluationOutcome = 'ok' | 'error' | 'compileError';

export interface EvaluationStartEvent {
    // Correlates this start with its later finish. Unique per process.
    readonly token: number;

    readonly document: vscode.Uri;
    // The evaluated range, in the document as it was when the user ran it.
    readonly range: vscode.Range;
    // The exact text sent to sclang.
    readonly sourceCode: string;

    readonly kind: EvaluationKind;
    // Present when the gesture named a region (evaluateRegionByName).
    readonly regionName?: string;

    // Date.now() at submit.
    readonly timestamp: number;
}

export interface EvaluationEndEvent {
    readonly token: number;
    readonly outcome: EvaluationOutcome;
    // The result value, or the error/compile-error text.
    readonly text: string;
    // Round-trip duration in milliseconds.
    readonly durationMs: number;
}

// Interpreter/server lifecycle, announced on the same channel because a
// consumer building a history needs to know when the state an evaluation ran
// against was discarded.
export type LifecycleKind =
    | 'sclangStart'
    | 'sclangStop'
    | 'sclangRestart'
    | 'cmdPeriod'
    | 'serverBoot'
    | 'serverQuit';

export interface LifecycleEvent {
    readonly kind: LifecycleKind;
    readonly detail?: string;
    readonly timestamp: number;
}

const startEmitter = new vscode.EventEmitter<EvaluationStartEvent>();
const endEmitter = new vscode.EventEmitter<EvaluationEndEvent>();
const lifecycleEmitter = new vscode.EventEmitter<LifecycleEvent>();

/** Fired when a user-initiated evaluation is submitted to sclang. */
export const onDidStartEvaluation = startEmitter.event;

/** Fired when a previously announced evaluation returns a result or an error. */
export const onDidEndEvaluation = endEmitter.event;

/** Fired on interpreter/server lifecycle transitions. */
export const onDidChangeLifecycle = lifecycleEmitter.event;

let tokenCounter = 0;

/**
 * Announce that an evaluation has been submitted. Returns a function to call
 * with the outcome — so a caller cannot announce a finish for an evaluation it
 * never started, and cannot get the token wrong.
 *
 * Never throws: a listener that fails must not break an evaluation. (VS Code's
 * EventEmitter already isolates listener exceptions, but the timing math and
 * the double-settle guard are ours.)
 */
export function announceEvaluation(
    event: Omit<EvaluationStartEvent, 'token' | 'timestamp'>
): (outcome: EvaluationOutcome, text: string) => void {
    const token = tokenCounter++;
    const timestamp = Date.now();

    startEmitter.fire({ ...event, token, timestamp });

    let settled = false;
    return (outcome: EvaluationOutcome, text: string) => {
        // sclang answers once, but the caller's result handling has several
        // branches; guard rather than trust it.
        if (settled) return;
        settled = true;
        endEmitter.fire({
            token,
            outcome,
            text,
            durationMs: Date.now() - timestamp,
        });
    };
}

/** Announce an interpreter/server lifecycle transition. */
export function announceLifecycle(kind: LifecycleKind, detail?: string) {
    lifecycleEmitter.fire({ kind, detail, timestamp: Date.now() });
}
