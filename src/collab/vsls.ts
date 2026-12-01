import * as vscode from 'vscode';
import * as vsls from 'vsls';
import { CollabPeer, CollabPeersChange, CollabProvider, CollabService, CollabSession, CollabUnavailableError } from './types';

const none: vscode.Disposable = { dispose() { } };

function asSession(session: vsls.Session | null | undefined): CollabSession | null {
    if (!session?.id) {
        return null;
    }
    switch (session.role) {
        case vsls.Role.Host: return { role: 'host', id: session.id };
        case vsls.Role.Guest: return { role: 'guest', id: session.id };
        default: return null;
    }
}

function asPeer(peer: vsls.Peer): CollabPeer {
    return { name: peer.user?.displayName || peer.user?.userName || 'unknown' };
}

/** Co-op over VS Code Live Share (ms-vsliveshare.vsliveshare). */
export class VslsCollabProvider implements CollabProvider {
    readonly displayName = 'Live Share';

    private readonly _sessionChanged = new vscode.EventEmitter<CollabSession | null>();
    private readonly _peersChanged = new vscode.EventEmitter<CollabPeersChange>();
    private readonly _subscriptions: vscode.Disposable[];

    readonly onDidChangeSession = this._sessionChanged.event;
    readonly onDidChangePeers = this._peersChanged.event;

    /** Throws a CollabUnavailableError when Live Share is not installed. */
    static async create(): Promise<VslsCollabProvider> {
        const api = await vsls.getApi();
        if (!api) {
            throw new CollabUnavailableError('Live Share (ms-vsliveshare.vsliveshare) is not installed.');
        }
        return new VslsCollabProvider(api);
    }

    private constructor(private readonly _api: vsls.LiveShare) {
        this._subscriptions = [
            this._sessionChanged,
            this._peersChanged,
            _api.onDidChangeSession((e) => this._sessionChanged.fire(asSession(e.session))),
            _api.onDidChangePeers((e) => this._peersChanged.fire({
                added: e.added.map(asPeer),
                removed: e.removed.map(asPeer),
            })),
        ];
    }

    get session(): CollabSession | null {
        return asSession(this._api.session);
    }

    get userName(): string | undefined {
        return this._api.session?.user?.userName ?? undefined;
    }

    async getService(name: string): Promise<CollabService | null> {
        const session = this.session;
        if (!session) {
            return null;
        }

        if (session.role === 'host') {
            const service = await this._api.shareService(name);
            return service && {
                request: () => Promise.reject(new Error('The host cannot send requests to its own service.')),
                // Live Share hands the host a context value ahead of the guest's
                // arguments (the original co-op implementation relied on this),
                // and does not say which guest sent the request.
                onRequest: (method, handler) => {
                    service.onRequest(method, ([_context, ...args]) => handler(args, undefined));
                    return none;
                },
                notify: (method, payload) => service.notify(method, payload),
                onNotify: (method, handler) => {
                    service.onNotify(method, handler);
                    return none;
                },
            };
        }

        const proxy = await this._api.getSharedService(name);
        return proxy && {
            request: (method, args) => proxy.request(method, args),
            onRequest: () => none,
            notify: (method, payload) => proxy.notify(method, payload),
            onNotify: (method, handler) => {
                proxy.onNotify(method, handler);
                return none;
            },
        };
    }

    toLocalUri(uri: vscode.Uri): vscode.Uri | undefined {
        // Guests running an older version of this extension sent their vsls:
        // document URIs rewritten as file: URIs.
        if (uri.scheme === 'file') {
            uri = uri.with({ scheme: 'vsls' });
        }
        return this._api.convertSharedUriToLocal(uri);
    }

    toSharedUri(uri: vscode.Uri): vscode.Uri | undefined {
        try {
            return this._api.convertLocalUriToShared(uri);
        } catch {
            return undefined;   // outside the shared workspace
        }
    }

    dispose() {
        this._subscriptions.forEach((s) => s.dispose());
    }
}
