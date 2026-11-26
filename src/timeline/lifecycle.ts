// Bridges sclang lifecycle transitions onto the evaluation notifier.
//
// This lives in src/timeline/ rather than in context.ts on purpose: the
// context already exposes a public `onStateChange`, so no change to the
// mainline evaluate/context code is needed to get lifecycle markers. If the
// timeline is removed, this goes with it and context.ts is untouched.
import * as vscode from 'vscode';
import { announceLifecycle } from '../evaluationEvents';

// Only the shape we use, so this does not depend on SuperColliderContext's
// full type (and keeps working if the context grows).
interface StateSource {
    readonly onStateChange: vscode.Event<'stopped' | 'starting' | 'running'>;
    readonly state?: 'stopped' | 'starting' | 'running';
}

export function bridgeLifecycle(source: StateSource): vscode.Disposable {
    // Transitions, not levels: 'running' means "started" only if we were not
    // already running, and a stop→start pair within one session is a
    // recompile, which is the distinction that matters for a history.
    let previous = source.state ?? 'stopped';
    let sawRunning = previous === 'running';

    return source.onStateChange((next) => {
        if (next === previous) return;

        if (next === 'running') {
            announceLifecycle(
                sawRunning ? 'sclangRestart' : 'sclangStart',
                sawRunning ? 'class library recompiled' : undefined
            );
            sawRunning = true;
        } else if (next === 'stopped' && previous !== 'stopped') {
            announceLifecycle('sclangStop');
        }
        // 'starting' is a transient on the way to 'running'; the running
        // transition is the one worth a marker.

        previous = next;
    });
}

// Cmd-. does not move sclang's state, so there is no event to observe for it.
//
// Rather than touch the command's implementation, note it from a keybinding-
// independent wrapper the user can opt into: the timeline contributes
// `supercollider.timeline.cmdPeriod`, which records the marker and then
// delegates to the real command. Bind Cmd-. to this instead of the original
// to get Cmd-. markers; without that binding everything else still works and
// no cmdPeriod markers appear.
//
// We deliberately do NOT re-register `supercollider.cmdPeriod` — VS Code
// forbids registering an existing command id, and silently shadowing another
// extension's command would be worse than missing a marker.
export function bridgeCmdPeriod(): vscode.Disposable {
    return vscode.commands.registerCommand('supercollider.timeline.cmdPeriod', async () => {
        announceLifecycle('cmdPeriod');
        await vscode.commands.executeCommand('supercollider.cmdPeriod');
    });
}
