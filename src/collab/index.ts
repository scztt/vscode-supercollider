import * as vscode from 'vscode';
import { P2PCollabProvider } from './p2p';
import { CollabProvider, CollabUnavailableError } from './types';
import { VslsCollabProvider } from './vsls';

export * from './types';

export const providerSetting = 'supercollider.liveShareCoopProvider';

export type CollabProviderKind = 'vsls' | 'p2p';

export function configuredProviderKind(): CollabProviderKind {
    return vscode.workspace.getConfiguration().get<CollabProviderKind>(providerSetting, 'vsls');
}

/** Throws a CollabUnavailableError, saying why, when the backend cannot be used. */
export async function createCollabProvider(kind: CollabProviderKind = configuredProviderKind()): Promise<CollabProvider> {
    switch (kind) {
        case 'p2p': return P2PCollabProvider.create();
        case 'vsls': return VslsCollabProvider.create();
        default: throw new CollabUnavailableError(`Unknown co-op provider "${kind}" in ${providerSetting}.`);
    }
}
