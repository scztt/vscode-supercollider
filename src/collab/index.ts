import { AnyCollabProvider } from './any';
import { P2PCollabProvider } from './p2p';
import { VslsCollabProvider } from './vsls';

export * from './types';
export { AnyCollabProvider } from './any';

/**
 * Every collaboration backend that is installed and usable; co-op runs over
 * whichever one has a session. Throws a CollabUnavailableError, saying why for
 * each backend, when none can be used.
 */
export function createCollabProvider(): Promise<AnyCollabProvider> {
    return AnyCollabProvider.create([
        () => VslsCollabProvider.create(),
        () => P2PCollabProvider.create(),
    ]);
}
