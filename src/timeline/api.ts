// Local declarations for the Timeline API.
//
// The Timeline API became stable in VS Code 1.145 (it is NOT proposal-gated:
// `registerTimelineProvider` calls straight through in the extension host,
// unlike its neighbours `registerTunnelProvider` etc., which are wrapped in a
// proposal check). But this extension pins `@types/vscode` at ^1.60.0 and
// declares `engines.vscode: ^1.65.0`, and we want to keep running on those
// older builds — so we cannot import these types from the typings, and we
// cannot call the functions unconditionally.
//
// Hence: the shapes we need are declared here, and `getTimelineApi` below
// feature-detects at runtime. On an older VS Code the detect fails, we never
// register, and nothing else changes.
import * as vscode from 'vscode';

export const enum TimelineTriggerKind {
    Invoke = 1,
    Automatic = 2,
}

export interface TimelineOptions {
    readonly cursor?: string;
    readonly limit?: number;
    readonly triggerKind: TimelineTriggerKind;
}

export interface Timeline {
    readonly items: readonly TimelineItemLike[];
    readonly cursor?: string;
}

// Structural stand-in for the real `vscode.TimelineItem` class. We only ever
// construct plain objects — the host converts across the RPC boundary by
// field, so an instance of the real class is not required.
export interface TimelineItemLike {
    timestamp: number;
    label?: string;
    id?: string;
    iconPath?: vscode.ThemeIcon | vscode.Uri;
    description?: string;
    tooltip?: string | vscode.MarkdownString;
    command?: vscode.Command;
    resourceUri?: vscode.Uri;
    contextValue?: string;
    accessibilityInformation?: vscode.AccessibilityInformation;
}

export interface TimelineProviderLike {
    readonly onDidChangeTimeline?: vscode.Event<vscode.Uri | vscode.Uri[] | undefined>;
    provideTimeline(
        uri: vscode.Uri,
        options: TimelineOptions,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<Timeline>;
}

export interface WorkspaceTimelineProviderLike {
    readonly onDidChangeWorkspaceTimeline?: vscode.Event<void>;
    provideWorkspaceTimeline(
        options: TimelineOptions,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<Timeline>;
}

interface TimelineApi {
    registerTimelineProvider(
        id: string,
        label: string,
        scheme: string | readonly string[],
        provider: TimelineProviderLike
    ): vscode.Disposable;

    // Added alongside the stabilization; absent on builds that have only the
    // per-file provider, so it is optional and checked separately.
    registerWorkspaceTimelineProvider?(
        id: string,
        label: string,
        provider: WorkspaceTimelineProviderLike
    ): vscode.Disposable;
}

// Returns the Timeline API if this VS Code has it, else null. Callers must
// treat null as "this build has no Timeline view support" and carry on.
export function getTimelineApi(): TimelineApi | null {
    const ws = vscode.workspace as unknown as Partial<TimelineApi>;
    if (typeof ws.registerTimelineProvider !== 'function') {
        return null;
    }
    return ws as TimelineApi;
}

export function hasWorkspaceTimeline(api: TimelineApi): boolean {
    return typeof api.registerWorkspaceTimelineProvider === 'function';
}
