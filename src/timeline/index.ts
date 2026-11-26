// The timeline feature's single entry point.
//
// Everything the rest of the extension needs is one call:
//
//     context.subscriptions.push(activateTimeline(context));
//
// It subscribes to `evaluationEvents` and registers Timeline providers. It
// does not touch the evaluate path, the LSP client, or sclang. Deleting this
// folder and that one line removes the feature completely; the notifier in
// `evaluationEvents.ts` stays useful on its own.
import * as vscode from 'vscode';
import { EvalStore } from './store';
import { registerTimeline } from './provider';
import { registerTimelineCommands } from './commands';
import { bridgeCmdPeriod, bridgeLifecycle } from './lifecycle';
import { registerSnapshotProvider } from './snapshotProvider';
import { trackPositions } from './positionTracking';

// `stateSource` is optional: pass the SuperColliderContext to get sclang
// start/stop/recompile markers. Omitted, the timeline records evaluations only.
// It is typed structurally so this module needs no import from context.ts.
interface StateSource {
    readonly onStateChange: vscode.Event<'stopped' | 'starting' | 'running'>;
    readonly state?: 'stopped' | 'starting' | 'running';
}

export interface TimelineHandle extends vscode.Disposable {
    // The sclang context is created lazily, after activation, so the state
    // source is attached when it exists rather than passed up front. Calling
    // this more than once replaces the previous subscription.
    observeSclangState(source: StateSource): void;
}

export function activateTimeline(context: vscode.ExtensionContext): TimelineHandle {
    const configSection = 'supercollider.timeline';
    const read = () => {
        const config = vscode.workspace.getConfiguration();
        return {
            enabled: config.get<boolean>(`${configSection}.enabled`, true),
            maxRecords: config.get<number>(`${configSection}.maxRecords`, 500),
            persist: config.get<boolean>(`${configSection}.persist`, true),
        };
    };

    let settings = read();

    // Records live in workspaceState: the history is per-project, which is what
    // makes it a record of this piece's session rather than of the editor.
    const store = new EvalStore(context.workspaceState, {
        maxRecords: settings.maxRecords,
        persist: settings.persist,
    });

    const subscriptions: vscode.Disposable[] = [store];

    // Commands work regardless of whether this VS Code has the Timeline API —
    // "clear history" and "reveal" are meaningful either way.
    subscriptions.push(registerTimelineCommands(store));
    subscriptions.push(bridgeCmdPeriod());
    // Serves the exact code each evaluation ran, so "what did I actually run"
    // never depends on the file being unchanged.
    subscriptions.push(registerSnapshotProvider(store));
    // Keeps stored ranges following the code as the file is edited.
    subscriptions.push(trackPositions(store));

    let lifecycleSubscription: vscode.Disposable | undefined;

    let feature: vscode.Disposable | undefined;
    const sync = () => {
        const wanted = settings.enabled;

        if (feature && !wanted) {
            feature.dispose();
            feature = undefined;
        }

        if (wanted && !feature) {
            const listener = store.listen();
            const providers = registerTimeline(store);
            feature = new vscode.Disposable(() => {
                providers.dispose();
                listener.dispose();
            });
        }
    };
    sync();

    subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (!e.affectsConfiguration(configSection)) return;
            settings = read();
            store.setLimits({ maxRecords: settings.maxRecords, persist: settings.persist });
            sync();
        })
    );

    return {
        observeSclangState(source: StateSource) {
            lifecycleSubscription?.dispose();
            lifecycleSubscription = bridgeLifecycle(source);
        },
        dispose() {
            lifecycleSubscription?.dispose();
            feature?.dispose();
            subscriptions.forEach((d) => d.dispose());
        },
    };
}
