import * as vscode from 'vscode';
import { CollabPeersChange, CollabProvider, CollabService, CollabSession, CollabUnavailableError } from './types';

/**
 * Every available backend at once (Live Share, P2P Live Share), acting as the
 * one whose session is live: co-op runs over whichever session you are in.
 *
 * The first backend to start a session stays ACTIVE until that session ends,
 * even if another one starts meanwhile; then any backend still in a session
 * takes over. Session and peer events are forwarded from the active backend only.
 */
export class AnyCollabProvider implements CollabProvider {
    private readonly _sessionChanged = new vscode.EventEmitter<CollabSession | null>();
    private readonly _peersChanged = new vscode.EventEmitter<CollabPeersChange>();
    private readonly _subscriptions: vscode.Disposable[];
    private _active: CollabProvider | null = null;

    readonly onDidChangeSession = this._sessionChanged.event;
    readonly onDidChangePeers = this._peersChanged.event;

    /**
     * Creates every backend that can be used. Throws a CollabUnavailableError
     * listing each backend's reason when none can.
     */
    static async create(factories: readonly (() => Promise<CollabProvider>)[]): Promise<AnyCollabProvider> {
        const results = await Promise.allSettled(factories.map((create) => create()));
        const providers: CollabProvider[] = [];
        const reasons: string[] = [];
        for (const result of results) {
            if (result.status === 'fulfilled') {
                providers.push(result.value);
            } else {
                const error = result.reason;
                reasons.push(error instanceof Error ? error.message : String(error));
            }
        }
        if (providers.length === 0) {
            throw new CollabUnavailableError(reasons.join(' '));
        }
        return new AnyCollabProvider(providers, reasons);
    }

    private constructor(
        readonly providers: readonly CollabProvider[],
        /** Why the other backends could not be used. */
        readonly unavailableReasons: readonly string[],
    ) {
        this._active = providers.find((p) => p.session !== null) ?? null;
        this._subscriptions = [
            this._sessionChanged,
            this._peersChanged,
            ...providers.map((provider) => provider.onDidChangeSession(() => this._update())),
            ...providers.map((provider) => provider.onDidChangePeers((e) => {
                if (provider === this._active) {
                    this._peersChanged.fire(e);
                }
            })),
        ];
    }

    private _update() {
        const before = this._active;
        const beforeSession = this.session;
        if (!this._active?.session) {
            this._active = this.providers.find((p) => p.session !== null) ?? null;
        }
        const session = this.session;
        if (this._active !== before || session?.id !== beforeSession?.id || session?.role !== beforeSession?.role) {
            this._sessionChanged.fire(session);
        }
    }

    /** The active backend's name, or every available one's outside a session. */
    get displayName(): string {
        return this._active?.displayName ?? this.providers.map((p) => p.displayName).join(' or ');
    }

    get session(): CollabSession | null {
        return this._active?.session ?? null;
    }

    get userName(): string | undefined {
        return this._active?.userName;
    }

    async getService(name: string): Promise<CollabService | null> {
        return this._active ? this._active.getService(name) : null;
    }

    toLocalUri(uri: vscode.Uri): vscode.Uri | undefined {
        return this._active?.toLocalUri(uri);
    }

    toSharedUri(uri: vscode.Uri): vscode.Uri | undefined {
        return this._active?.toSharedUri(uri);
    }

    dispose() {
        this._subscriptions.forEach((s) => s.dispose());
        this.providers.forEach((p) => p.dispose());
    }
}
