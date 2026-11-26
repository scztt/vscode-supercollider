import { CollabProvider } from './types';
import { VslsCollabProvider } from './vsls';

export * from './types';

/** The collaboration backend, or null if its extension is not installed. */
export async function createCollabProvider(): Promise<CollabProvider | null> {
    return VslsCollabProvider.create();
}
