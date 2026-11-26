import { Disposable, Event, EventEmitter, OutputChannel, Uri, window, workspace } from "vscode";
import { CollabPeersChange, CollabProvider, CollabService } from "../collab";
import { EvaluationDelegate, EvaluationResult, CommandDelegate, OutputMessage, EvaluatedRange } from "../context";
import { EvaluationStartEvent, onDidStartEvaluation } from "../evaluationEvents";
import { internalCommands } from "../extension";

// Co-op mode: guests evaluate code and run server commands on the host's
// sclang, and see the host's post window. Runs over whichever collaboration
// backend (CollabProvider) is configured.

const serviceName = 'supercollider';
const evaluateMethod = 'textDocument/evaluateSelection';
const outputMethod = 'textDocument/output';
const evaluatedMethod = 'textDocument/evaluated';

/**
 * Where someone evaluated code, as the host tells every guest: every
 * evaluation runs on the host, so it sees them all.
 */
interface EvaluationLocation {
    /** The document's shared URI. */
    uri: string;
    range: EvaluatedRange;
    user: string;
    /** Who sent it: 'host', or the evaluating guest's client id. */
    origin: string;
}

/** Shows another participant's evaluation (co-op "follow"). */
export type FollowHandler = (uri: Uri, range: EvaluatedRange, user: string) => void;

interface TextDocumentIdentifier {
    uri: string;
}

export class LiveshareGuestProxy implements Disposable, EvaluationDelegate, CommandDelegate {
    private readonly _outputChannel: OutputChannel;
    private readonly _service: Promise<CollabService>;
    private readonly _subscriptions: Disposable[] = [];
    // Marks this guest's own evaluations, which the host announces to everyone.
    private readonly _clientId = Math.random().toString(36).slice(2);

    constructor(private readonly _collab: CollabProvider, private readonly _follow?: FollowHandler) {
        this._outputChannel = window.createOutputChannel("SuperCollider Coop", 'supercollider-log');
        this._outputChannel.show();
        this._service = this.connect();
        this._service.catch((error) => {
            this._outputChannel.appendLine(`Could not connect to the host: ${error.message}`);
        });
    }

    /** The co-op service, once connected to the host. */
    get service(): Promise<CollabService> {
        return this._service;
    }

    private async connect(): Promise<CollabService> {
        const service = await this._collab.getService(serviceName);
        if (!service) {
            throw new Error(`No ${this._collab.displayName} session.`);
        }
        this._subscriptions.push(service.onNotify(outputMethod, (message: OutputMessage) => {
            this._outputChannel.append(message.text);
        }));
        this._subscriptions.push(service.onNotify(evaluatedMethod, (location: EvaluationLocation) => {
            if (location.origin !== this._clientId) {
                this._follow?.(Uri.parse(location.uri), location.range, location.user);
            }
        }));
        this._outputChannel.appendLine(`Connected to ${this._collab.displayName} session, id: ${this._collab.session?.id}`);
        return service;
    }

    async doEvaluate(textDocument: TextDocumentIdentifier, sourceCode: string, user?: string | null, range?: EvaluatedRange): Promise<EvaluationResult> {
        const service = await this._service;
        return service.request(evaluateMethod, [
            textDocument.uri,
            sourceCode,
            user || this._collab.userName || 'unknown',
            // The guest's document coordinates, so the host's server can
            // report error positions against real lines.
            range,
            this._clientId,
        ]);
    }

    async doCommand(command: string, user?: string): Promise<any> {
        const service = await this._service;
        return service.request(command, [user]);
    }

    dispose() {
        this._subscriptions.forEach((s) => s.dispose());
        this._outputChannel.dispose();
    }
}

export class LiveshareHost implements Disposable, EvaluationDelegate, CommandDelegate {
    private _service: CollabService | null = null;
    private _evaluationDelegate: EvaluationDelegate | null = null;
    private _commandDelegate: CommandDelegate | null = null;
    private readonly _peersChanged = new EventEmitter<CollabPeersChange>();
    private readonly _subscriptions: Disposable[] = [];

    constructor(private readonly _collab: CollabProvider, outputEvent: Event<OutputMessage>, private readonly _follow?: FollowHandler) {
        this._subscriptions.push(
            this._peersChanged,
            _collab.onDidChangePeers((e) => this._peersChanged.fire(e)),
            outputEvent((message: OutputMessage) => {
                this._service?.notify(outputMethod, message);
            }),
            onDidStartEvaluation((e) => this._hostEvaluated(e)),
        );
    }

    get onPeersChanged(): Event<CollabPeersChange> {
        return this._peersChanged.event;
    }

    /** The co-op service, once connect() has shared it. */
    get service(): CollabService | null {
        return this._service;
    }

    doEvaluate(textDocument: TextDocumentIdentifier, sourceCode: string, user?: string | null, range?: EvaluatedRange): Promise<EvaluationResult> {
        if (!this._evaluationDelegate) {
            return Promise.reject(new Error("No evaluation handler registered"));
        }
        return this._evaluationDelegate.doEvaluate(textDocument, sourceCode, user || this._collab.userName || 'unknown', range);
    }

    doCommand(command: string, user?: string): void {
        if (!this._commandDelegate) {
            throw new Error("No evaluation handler registered");
        }
        return this._commandDelegate.doCommand(command, user);
    }

    async connect(evaluationDelegate: EvaluationDelegate, commandDelegate: CommandDelegate): Promise<void> {
        this._evaluationDelegate = evaluationDelegate;
        this._commandDelegate = commandDelegate;

        const service = await this._collab.getService(serviceName);
        if (!service) {
            throw new Error(`No ${this._collab.displayName} session.`);
        }
        this._service = service;

        for (const command of internalCommands) {
            this._subscriptions.push(service.onRequest(command, ([user], sender) => {
                return this._commandDelegate?.doCommand(command, sender ?? user);
            }));
        }

        this._subscriptions.push(service.onRequest(evaluateMethod, ([docUri, sourceCode, guestUser, range, origin], sender) => {
            return this.evaluateForGuest(docUri, sourceCode, sender ?? guestUser, range, origin);
        }));
    }

    // The host's own evaluations, in documents guests can open.
    private _hostEvaluated(e: EvaluationStartEvent) {
        const shared = e.document.scheme === 'file' ? this._collab.toSharedUri(e.document) : undefined;
        if (shared) {
            this._service?.notify(evaluatedMethod, {
                uri: shared.toString(),
                range: {
                    start: { line: e.range.start.line, character: e.range.start.character },
                    end: { line: e.range.end.line, character: e.range.end.character },
                },
                user: this._collab.userName ?? 'Host',
                origin: 'host',
            } as EvaluationLocation);
        }
    }

    private async evaluateForGuest(docUri: string, sourceCode: string, user: string, range?: EvaluatedRange, origin?: string): Promise<EvaluationResult | { error: string }> {
        if (!this._evaluationDelegate) {
            return { error: "No evaluation handler registered" };
        }
        try {
            const localUri = this._collab.toLocalUri(Uri.parse(docUri));
            if (!localUri) {
                return { error: `Not a shared document: ${docUri}` };
            }
            // The language server finds the document by URI, and the host may
            // not have opened a file the guest is evaluating from.
            await workspace.openTextDocument(localUri);
            if (range) {
                this._service?.notify(evaluatedMethod, { uri: docUri, range, user, origin: origin ?? '' } as EvaluationLocation);
                this._follow?.(localUri, range, user);
            }
            return await this._evaluationDelegate.doEvaluate({ uri: localUri.toString() }, sourceCode, user, range);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { error: `Error handling evaluation: ${message || "Unknown error"}` };
        }
    }

    dispose() {
        this._subscriptions.forEach((s) => s.dispose());
        this._service = null;
        this._evaluationDelegate = null;
        this._commandDelegate = null;
    }
}
