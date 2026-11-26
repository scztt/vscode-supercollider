import * as vscode from 'vscode';

// What co-op mode needs from a collaboration extension (VS Code Live Share,
// P2P Live Share): the current session, who is in it, a request/notify channel
// between the host and its guests, and the host's view of guests' URIs.

export type CollabRole = 'host' | 'guest';

/** Thrown by a provider's `create()` when its backend cannot be used; the message says why. */
export class CollabUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CollabUnavailableError';
    }
}

export interface CollabSession {
    readonly role: CollabRole;
    /** The same for every participant of the session. */
    readonly id: string;
}

export interface CollabPeer {
    readonly name: string;
}

export interface CollabPeersChange {
    readonly added: readonly CollabPeer[];
    readonly removed: readonly CollabPeer[];
}

/** A named channel between the host and its guests, for the current session. */
export interface CollabService {
    /** Guest: send a request to the host and wait for its answer. */
    request(method: string, args: any[]): Promise<any>;
    /**
     * Host: answer guests' requests. `sender` is the guest's name when the
     * backend can tell who sent it.
     */
    onRequest(method: string, handler: (args: any[], sender: string | undefined) => any): vscode.Disposable;
    /** Host: notify every guest. */
    notify(method: string, payload: any): void;
    /** Guest: handle the host's notifications. */
    onNotify(method: string, handler: (payload: any) => void): vscode.Disposable;
}

export interface CollabProvider extends vscode.Disposable {
    /** For messages: "Live Share", "P2P Live Share". */
    readonly displayName: string;
    readonly session: CollabSession | null;
    readonly onDidChangeSession: vscode.Event<CollabSession | null>;
    readonly onDidChangePeers: vscode.Event<CollabPeersChange>;
    /** This participant's name, if the backend knows it. */
    readonly userName: string | undefined;
    /** The current session's service with this name, or null outside a session. */
    getService(name: string): Promise<CollabService | null>;
    /** Host: the local URI of a document a guest refers to by its shared URI. */
    toLocalUri(uri: vscode.Uri): vscode.Uri | undefined;
    /** Host: the URI guests know a local document by, if it is shared. */
    toSharedUri(uri: vscode.Uri): vscode.Uri | undefined;
}
