import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CollabService } from './types';

// Co-op audio: the host captures every channel scsynth sends to its output
// device and streams it to guests over WebRTC data channels, as 16-bit PCM or
// Opus. Connection setup (one offer/answer per guest) runs over the co-op
// service; the connections, encoding and playback live in the Co-op view's
// webview, so it must be open (it is retained while hidden).

/** Streams are always 48 kHz, which Opus requires; the helper resamples. */
export const sampleRate = 48000;

export interface CoopQuality {
    id: string;
    label: string;
    /** Opus bits per second per stereo pair; none for 16-bit PCM. */
    bitrate?: number;
}

export const qualities: CoopQuality[] = [
    { id: 'pcm16', label: 'Lossless, PCM 16-bit' },
    { id: 'opus510', label: 'Opus 510 kbps/pair', bitrate: 510000 },
    { id: 'opus256', label: 'Opus 256 kbps/pair', bitrate: 256000 },
    { id: 'opus128', label: 'Opus 128 kbps/pair', bitrate: 128000 },
    { id: 'opus64', label: 'Opus 64 kbps/pair', bitrate: 64000 },
];

/** Bandwidth for one listener, in kbit/s. */
export function streamKbps(qualityId: string, channels: number): number {
    const quality = qualities.find((q) => q.id === qualityId) ?? qualities[0];
    if (!quality.bitrate) {
        return sampleRate * 16 * channels / 1000;
    }
    return (Math.floor(channels / 2) * quality.bitrate + (channels % 2) * quality.bitrate / 2) / 1000;
}

/** What the host streams. */
export interface CoopStreamFormat {
    channels: number;
    sampleRate: number;
    quality: string;
    kbps: number;
}

export interface CoopListener {
    name: string;
    kbps: number;
    behind: boolean;
}

export interface CoopAudioHostState {
    streaming: boolean;
    muted: boolean;
    quality: string;
    /** 'all', or 'first:count' (0-based) of the captured channels. */
    channels: string;
    source?: { device: string; channels: number; serverChannels: number; deviceSampleRate: number };
    format?: CoopStreamFormat;
    listeners: CoopListener[];
    warning?: string;
    error?: string;
}

export interface CoopAudioGuestState {
    hostStreaming: boolean;
    format?: CoopStreamFormat;
    listening: boolean;
    muted: boolean;
    /** 'mix' (stereo), 'all' (one output per channel), or 'first:count'. */
    output: string;
    bufferMs: number;
    /** 0 (off) to 100 (as streamed); only ever turns the stream down. */
    volume: number;
    connection?: string;
    error?: string;
}

/** Co-op as the Co-op view shows it. */
export interface CoopState {
    providerName: string;
    available: boolean;
    unavailableMessage: string;
    settingEnabled: boolean;
    role: 'host' | 'guest' | null;
    sessionId: string | null;
    coopActive: boolean;
    /** Jump to code other participants evaluate. */
    follow: boolean;
    host: CoopAudioHostState | null;
    guest: CoopAudioGuestState | null;
}

/** The Co-op view's webview, as the audio code uses it. */
export interface CoopWebview {
    post(message: any): void;
    request<T = any>(type: string, payload?: any): Promise<T>;
}

/** The scsynth to capture, as sclang reports it. */
export interface ScsynthInfo {
    pid: number;
    outputs: number;
}

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

/** Parses 'first:count'; anything else is every channel. */
export function parseChannels(choice: string, available: number): { first: number, count: number } {
    const match = /^(\d+):(\d+)$/.exec(choice);
    if (match) {
        const first = Math.min(parseInt(match[1], 10), available - 1);
        return { first, count: Math.max(1, Math.min(parseInt(match[2], 10), available - first)) };
    }
    return { first: 0, count: available };
}

/**
 * The same public STUN servers P2P Live Share's WebRTC uses, plus any relay
 * configured for it, so audio needs no setup of its own.
 */
export function iceServers(): any[] {
    const trystero = vscode.workspace.getConfiguration('p2p-live-share').get<any>('trystero') ?? {};
    const servers = trystero.rtcConfig?.iceServers ?? [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    ];
    return servers.concat(trystero.turnConfig ?? []);
}

export interface TapInfo {
    device: string;
    channels: number;
    streams: number[];
    sampleRate: number;
    deviceSampleRate: number;
}

/**
 * Captures every output channel one process sends to its output device, with
 * bin/sc-audio-tap (Core Audio process taps, macOS 14.2+): interleaved 16-bit
 * PCM on stdout, JSON status lines on stderr.
 */
export class AudioTap {
    private _process: cp.ChildProcess | null = null;
    private _info: TapInfo | null = null;
    private _carry = new Uint8Array(0);
    private _early: Uint8Array[] = [];

    constructor(private readonly _events: {
        ready(info: TapInfo): void;
        data(bytes: Uint8Array, channels: number): void;
        error(message: string): void;
        ended(message: string): void;
    }) { }

    static binaryPath(): string {
        return path.join(__dirname, '..', '..', 'bin', 'sc-audio-tap');
    }

    get info(): TapInfo | null {
        return this._info;
    }

    start(pid: number) {
        if (process.platform !== 'darwin') {
            throw new Error('Streaming audio needs macOS 14.2 or later for now.');
        }
        const binary = AudioTap.binaryPath();
        if (!fs.existsSync(binary)) {
            throw new Error(`The audio capture helper is missing (${binary}); run native/build.sh.`);
        }
        try {
            fs.accessSync(binary, fs.constants.X_OK);
        } catch {
            fs.chmodSync(binary, 0o755);
        }
        this.stop();
        const tap = this._process = cp.spawn(binary, ['--pid', String(pid), '--sample-rate', String(sampleRate)]);
        let stderr = '';
        tap.stdout?.on('data', (data: Buffer) => this._process === tap && this._receive(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
        tap.stderr?.on('data', (data: Buffer) => {
            stderr += data.toString('utf8');
            const lines = stderr.split('\n');
            stderr = lines.pop() ?? '';
            for (const line of lines) {
                if (this._process === tap) {
                    this._status(line);
                }
            }
        });
        tap.on('error', (error) => this._process === tap && this._events.error(error.message));
        tap.on('exit', (code) => {
            if (this._process === tap) {
                this._process = null;
                if (code) {
                    this._events.error(`Audio capture stopped (exit code ${code}).`);
                }
            }
        });
    }

    private _status(line: string) {
        let message: any;
        try {
            message = JSON.parse(line);
        } catch {
            return;
        }
        switch (message.type) {
            case 'ready':
                this._info = message;
                this._early.forEach((bytes) => this._receive(bytes));
                this._early = [];
                this._events.ready(message);
                break;
            case 'error':
                this._events.error(message.message ?? 'Audio capture failed.');
                break;
            case 'ended':
                this._events.ended(message.message ?? 'Audio capture ended.');
                break;
        }
    }

    // Chunks can split a frame; carry the rest over to the next one.
    private _receive(data: Uint8Array) {
        if (!this._info) {
            this._early.push(new Uint8Array(data));
            return;
        }
        const frameBytes = 2 * this._info.channels;
        let bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (this._carry.length) {
            const joined = new Uint8Array(this._carry.length + bytes.length);
            joined.set(this._carry);
            joined.set(bytes, this._carry.length);
            bytes = joined;
        }
        const whole = bytes.length - bytes.length % frameBytes;
        this._carry = bytes.slice(whole);
        if (whole) {
            // A copy, so the samples start at an even offset of their own buffer.
            this._events.data(bytes.slice(0, whole), this._info.channels);
        }
    }

    stop() {
        this._process?.kill('SIGTERM');
        this._process = null;
        this._info = null;
        this._carry = new Uint8Array(0);
        this._early = [];
    }
}

/** Host: streams scsynth's output to every guest that listens. */
export class CoopAudioHost implements vscode.Disposable {
    private _state: CoopAudioHostState = { streaming: false, muted: false, quality: 'pcm16', channels: 'all', listeners: [] };
    private readonly _subscriptions: vscode.Disposable[] = [];
    private readonly _tap: AudioTap;
    private _serverChannels = 0;
    private _lastSound = 0;
    private _silenceTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly _service: CollabService,
        private readonly _webview: () => CoopWebview | undefined,
        private readonly _findScsynth: () => Promise<ScsynthInfo>,
        private readonly _changed: () => void,
    ) {
        this._tap = new AudioTap({
            ready: (info) => this._ready(info),
            data: (bytes, channels) => this._forward(bytes, channels),
            error: (message) => this._failed(message),
            ended: (message) => {
                this._stop();
                this._update({ warning: `${message} Streaming ended; turn it on again after rebooting.` });
            },
        });
        this._subscriptions.push(
            _service.onRequest('audio/state', () => this._announcement()),
            _service.onRequest('audio/connect', ([id, offer], sender) => this._connect(id, offer, sender)),
            _service.onRequest('audio/disconnect', ([id]) => {
                this._webview()?.post({ type: 'host.close', id });
            }),
        );
    }

    get state(): CoopAudioHostState {
        return this._state;
    }

    private _update(change: Partial<CoopAudioHostState>) {
        this._state = { ...this._state, ...change };
        this._changed();
    }

    private _announcement() {
        return { streaming: this._state.streaming && !!this._state.format, format: this._state.format };
    }

    private _announce() {
        this._service.notify('audio/state', this._announcement());
    }

    private _requireWebview(): CoopWebview {
        const webview = this._webview();
        if (!webview) {
            throw new Error('Open the Co-op view in the SuperCollider sidebar to stream audio.');
        }
        return webview;
    }

    async setStreaming(on: boolean) {
        if (on === this._state.streaming) {
            return;
        }
        if (!on) {
            this._stop();
            return;
        }
        try {
            const webview = this._requireWebview();
            const server = await this._findScsynth();
            this._serverChannels = server.outputs;
            await webview.request('host.start', { sampleRate, muted: this._state.muted });
            this._tap.start(server.pid);
            this._update({ streaming: true, error: undefined, warning: undefined, listeners: [], source: undefined, format: undefined });
        } catch (error) {
            this._stop();
            this._update({ error: errorMessage(error) });
        }
    }

    setMuted(muted: boolean) {
        this._update({ muted });
        this._configure();
    }

    setQuality(quality: string) {
        if (qualities.some((q) => q.id === quality)) {
            this._update({ quality, error: undefined });
            this._configure();
        }
    }

    setChannels(channels: string) {
        this._update({ channels });
        this._configure();
    }

    /** The webview reports who is connected. */
    setListeners(listeners: CoopListener[]) {
        this._update({ listeners });
    }

    /** The webview reports a problem with the stream. */
    reportError(message: string) {
        this._update({ error: message });
    }

    /** The webview had to change the stream's quality (its Opus encoder failed). */
    qualityFellBack(quality: string, error: string) {
        const format = this._state.format;
        if (!this._state.streaming || !format) {
            return;
        }
        this._update({ quality, error, format: { ...format, quality, kbps: streamKbps(quality, format.channels) } });
        this._announce();
    }

    private _ready(info: TapInfo) {
        this._lastSound = Date.now();
        this._silenceTimer = setInterval(() => this._checkSilence(), 1000);
        // Devices often have more outputs than the server uses.
        const used = this._serverChannels > 0 ? Math.min(info.channels, this._serverChannels) : info.channels;
        this._update({
            source: { device: info.device, channels: used, serverChannels: this._serverChannels, deviceSampleRate: info.deviceSampleRate },
        });
        this._configure();
    }

    // Applies quality, channels and mute to the stream, and tells the guests.
    private async _configure() {
        const source = this._state.source;
        const webview = this._webview();
        if (!this._state.streaming || !source || !webview) {
            return;
        }
        const { first, count } = parseChannels(this._state.channels, source.channels);
        try {
            const result = await webview.request<{ quality: string, error?: string }>('host.config', {
                first, count, quality: this._state.quality, muted: this._state.muted,
                bitrate: qualities.find((q) => q.id === this._state.quality)?.bitrate,
            });
            if (!this._state.streaming) {
                return;
            }
            const format = { channels: count, sampleRate, quality: result.quality, kbps: streamKbps(result.quality, count) };
            this._update({ format, quality: result.quality, error: result.error });
            this._announce();
        } catch (error) {
            this._update({ error: errorMessage(error) });
        }
    }

    private _forward(bytes: Uint8Array, channels: number) {
        const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
        // Dither keeps digital silence a bit or two off zero.
        for (let i = 0; i < samples.length; i++) {
            if (samples[i] > 4 || samples[i] < -4) {
                this._lastSound = Date.now();
                if (this._state.warning) {
                    this._update({ warning: undefined });
                }
                break;
            }
        }
        this._webview()?.post({ type: 'host.pcm', data: bytes, channels });
    }

    // A tap without the system audio permission records silence, without error.
    private _checkSilence() {
        if (this._state.streaming && !this._state.warning && Date.now() - this._lastSound > 5000) {
            this._update({
                warning: 'No sound from scsynth yet. If it is playing, give VS Code permission: System Settings → '
                    + 'Privacy & Security → Screen & System Audio Recording → System Audio Recording Only.',
            });
        }
    }

    private _failed(message: string) {
        this._stop();
        this._update({ error: message });
    }

    private async _connect(id: string, offer: any, sender: string | undefined) {
        if (!this._state.streaming || !this._state.format) {
            throw new Error('The host is not streaming audio.');
        }
        return this._requireWebview().request('host.answer', { id, name: sender ?? 'A guest', offer, iceServers: iceServers() });
    }

    private _stop() {
        const wasStreaming = this._state.streaming;
        this._tap.stop();
        if (this._silenceTimer) {
            clearInterval(this._silenceTimer);
            this._silenceTimer = null;
        }
        this._webview()?.post({ type: 'host.stop' });
        this._update({ streaming: false, listeners: [], warning: undefined, source: undefined, format: undefined });
        if (wasStreaming) {
            this._announce();
        }
    }

    dispose() {
        this._stop();
        this._subscriptions.forEach((s) => s.dispose());
    }
}

/** Guest: listens to the host's stream. */
export class CoopAudioGuest implements vscode.Disposable {
    private _state: CoopAudioGuestState = { hostStreaming: false, listening: false, muted: false, output: 'mix', bufferMs: 250, volume: 100 };
    private readonly _subscriptions: vscode.Disposable[] = [];
    private _connectionId: string | null = null;

    constructor(
        private readonly _service: CollabService,
        private readonly _webview: () => CoopWebview | undefined,
        private readonly _changed: () => void,
    ) {
        this._subscriptions.push(_service.onNotify('audio/state', (announcement) => this._hostChanged(announcement)));
        _service.request('audio/state', []).then(
            (announcement) => this._hostChanged(announcement),
            () => { /* The host has not started co-op audio. */ },
        );
    }

    get state(): CoopAudioGuestState {
        return this._state;
    }

    private _update(change: Partial<CoopAudioGuestState>) {
        this._state = { ...this._state, ...change };
        this._changed();
    }

    private _hostChanged({ streaming, format }: { streaming: boolean, format?: CoopStreamFormat }) {
        if (!streaming && this._state.listening) {
            this.setListening(false);
        }
        this._update({ hostStreaming: streaming, format: streaming ? format : undefined });
    }

    private _config() {
        const { output, bufferMs, muted, volume } = this._state;
        return { type: 'guest.config', output, bufferMs, muted, volume };
    }

    async setListening(on: boolean) {
        if (on === this._state.listening) {
            return;
        }
        if (!on) {
            this._close();
            return;
        }
        const webview = this._webview();
        if (!webview) {
            this._update({ error: 'Open the Co-op view in the SuperCollider sidebar to listen.' });
            return;
        }
        if (!this._state.hostStreaming) {
            this._update({ error: 'The host is not streaming audio.' });
            return;
        }
        const id = Math.random().toString(36).slice(2);
        this._connectionId = id;
        this._update({ listening: true, connection: 'connecting', error: undefined });
        try {
            const offer = await webview.request('guest.offer', { id, iceServers: iceServers(), ...this._config() });
            const answer = await this._service.request('audio/connect', [id, offer]);
            if (this._connectionId === id) {
                webview.post({ type: 'guest.answer', id, answer });
            }
        } catch (error) {
            if (this._connectionId === id) {
                this._close();
                this._update({ error: errorMessage(error) });
            }
        }
    }

    setMuted(muted: boolean) {
        this._update({ muted });
        this._webview()?.post(this._config());
    }

    setOutput(output: string) {
        this._update({ output });
        this._webview()?.post(this._config());
    }

    setVolume(volume: number) {
        if (volume >= 0 && volume <= 100) {
            this._update({ volume });
            this._webview()?.post(this._config());
        }
    }

    setBuffer(bufferMs: number) {
        if (bufferMs > 0) {
            this._update({ bufferMs });
            this._webview()?.post(this._config());
        }
    }

    /** The webview reports the WebRTC connection's state. */
    setConnection(connection: string) {
        this._update({ connection });
    }

    /** The webview reports a problem with playback. */
    reportError(message: string) {
        this._update({ error: message });
    }

    private _close() {
        const id = this._connectionId;
        this._connectionId = null;
        this._webview()?.post({ type: 'guest.close' });
        if (id) {
            this._service.request('audio/disconnect', [id]).catch(() => { });
        }
        this._update({ listening: false, connection: undefined });
    }

    dispose() {
        this._close();
        this._subscriptions.forEach((s) => s.dispose());
    }
}
