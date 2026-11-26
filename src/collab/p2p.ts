import * as vscode from 'vscode';
import type { P2PLiveShareApi, Participant, Session } from './p2pApi';
import { CollabPeersChange, CollabProvider, CollabService, CollabSession, CollabUnavailableError } from './types';

const extensionId = 'kermanx.p2p-live-share';
const supportedApiVersion = 1;
const useVslsHint = 'Set supercollider.liveShareCoopProvider to "vsls" to use Microsoft Live Share instead.';

/** Co-op over P2P Live Share (kermanx.p2p-live-share). */
export class P2PCollabProvider implements CollabProvider {
    readonly displayName = 'P2P Live Share';

    private readonly _sessionChanged = new vscode.EventEmitter<CollabSession | null>();
    private readonly _peersChanged = new vscode.EventEmitter<CollabPeersChange>();
    private readonly _subscriptions: vscode.Disposable[];
    private _peers: readonly Participant[] = [];
    private _peersSubscription: vscode.Disposable | null = null;

    readonly onDidChangeSession = this._sessionChanged.event;
    readonly onDidChangePeers = this._peersChanged.event;

    // Throws a CollabUnavailableError when P2P Live Share is missing, fails to
    // activate, or is a build without the extension API (every released version, for now).
    static async create(): Promise<P2PCollabProvider> {
        const extension = vscode.extensions.getExtension<P2PLiveShareApi | undefined>(extensionId);
        if (!extension) {
            throw new CollabUnavailableError(`P2P Live Share (${extensionId}) is not installed. ${useVslsHint}`);
        }
        const version: string = extension.packageJSON?.version ?? 'unknown version';

        let api: P2PLiveShareApi | undefined;
        try {
            api = await extension.activate();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new CollabUnavailableError(`P2P Live Share ${version} failed to activate: ${reason}`);
        }

        if (api?.apiVersion === undefined) {
            throw new CollabUnavailableError(
                `P2P Live Share ${version} has no extension API. Co-op over P2P needs a build of P2P Live Share `
                + `with the extension API, which is not released yet. ${useVslsHint}`);
        }
        if (api.apiVersion !== supportedApiVersion) {
            throw new CollabUnavailableError(
                `P2P Live Share ${version} has extension API version ${api.apiVersion}, `
                + `but SuperCollider co-op needs version ${supportedApiVersion}. ${useVslsHint}`);
        }
        return new P2PCollabProvider(api);
    }

    private constructor(private readonly _api: P2PLiveShareApi) {
        this._watchPeers(_api.session);
        this._subscriptions = [
            this._sessionChanged,
            this._peersChanged,
            _api.onDidChangeSession((session) => {
                this._watchPeers(session);
                this._sessionChanged.fire(this.session);
            }),
        ];
    }

    private _watchPeers(session: Session | undefined) {
        this._peersSubscription?.dispose();
        this._peersSubscription = null;
        this._peers = session?.peers ?? [];
        if (!session) {
            return;
        }
        this._peersSubscription = session.onDidChangePeers((peers) => {
            const isIn = (list: readonly Participant[]) => (p: Participant) => list.some((q) => q.id === p.id);
            const added = peers.filter((p) => !isIn(this._peers)(p));
            const removed = this._peers.filter((p) => !isIn(peers)(p));
            this._peers = peers;
            if (added.length || removed.length) {
                this._peersChanged.fire({ added, removed });
            }
        });
    }

    get session(): CollabSession | null {
        const session = this._api.session;
        return session ? { role: session.role, id: session.id } : null;
    }

    get userName(): string | undefined {
        // The name the others see; the host labels its own evaluations with it.
        return this._api.session?.self?.name || undefined;
    }

    async getService(name: string): Promise<CollabService | null> {
        const session = this._api.session;
        if (!session) return null;

        const service = session.getService(name);
        const nameOf = (peerId: string) => session.peers.find((p) => p.id === peerId)?.name;
        return {
            request: (method, args) => service.request(method, args),
            onRequest: (method, handler) => service.onRequest(method, (params, sender) => handler(params as any[], nameOf(sender))),
            notify: (method, payload) => service.notify(method, payload),
            onNotify: (method, handler) => service.onNotify(method, (params) => handler(params)),
        };
    }

    toLocalUri(uri: vscode.Uri): vscode.Uri | undefined {
        return this._api.session?.toLocalUri(uri);
    }

    toSharedUri(uri: vscode.Uri): vscode.Uri | undefined {
        return this._api.session?.toSharedUri(uri);
    }

    dispose() {
        this._peersSubscription?.dispose();
        this._subscriptions.forEach((s) => s.dispose());
    }
}
