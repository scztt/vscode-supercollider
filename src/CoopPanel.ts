import * as vscode from 'vscode';
import { CoopWebview, qualities } from './collab/audio';
import { SuperColliderContext } from './context';

/**
 * The Co-op section of the SuperCollider sidebar: co-op on/off for the current
 * Live Share / P2P Live Share session, and audio streaming (host) or listening
 * (guest). Its webview also runs the WebRTC connections and playback, so it
 * renders once and is updated by messages; it is retained
 * while hidden so audio keeps playing.
 */
export class CoopViewProvider implements vscode.WebviewViewProvider, CoopWebview {
    public static readonly viewType = 'supercolliderCoop';

    private _view?: vscode.WebviewView;
    private _context?: SuperColliderContext;
    private _stateSubscription?: vscode.Disposable;
    private readonly _pending = new Map<number, { resolve: (value: any) => void, reject: (reason: Error) => void }>();
    private _nextRequestId = 0;

    resolveWebviewView(webviewView: vscode.WebviewView) {
        this._view = webviewView;
        webviewView.webview.options = { enableScripts: true, enableCommandUris: true };
        webviewView.webview.html = getHtml();
        webviewView.webview.onDidReceiveMessage((message) => this._receive(message));
        webviewView.onDidDispose(() => {
            this._view = undefined;
            this._rejectPending('The Co-op view was closed.');
        });
    }

    setContext(context: SuperColliderContext) {
        this._stateSubscription?.dispose();
        this._context = context;
        context.coopWebview = () => (this._view ? this : undefined);
        this._stateSubscription = context.onDidChangeCoop(() => this._postState());
        this._postState();
    }

    post(message: any) {
        this._view?.webview.postMessage(message);
    }

    request<T = any>(type: string, payload?: any): Promise<T> {
        if (!this._view) {
            return Promise.reject(new Error('The Co-op view is not open.'));
        }
        const reqId = this._nextRequestId++;
        return new Promise<T>((resolve, reject) => {
            this._pending.set(reqId, { resolve, reject });
            setTimeout(() => {
                if (this._pending.delete(reqId)) {
                    reject(new Error(`The Co-op view did not answer "${type}".`));
                }
            }, 20000);
            this.post({ type, reqId, payload });
        });
    }

    private _rejectPending(reason: string) {
        for (const { reject } of this._pending.values()) {
            reject(new Error(reason));
        }
        this._pending.clear();
    }

    private _postState() {
        if (this._context) {
            this.post({ type: 'state', state: this._context.coopState });
        }
    }

    private _receive(message: any) {
        const context = this._context;
        switch (message.type) {
            case 'ready':
                this._postState();
                break;
            case 'response': {
                const pending = this._pending.get(message.reqId);
                if (pending) {
                    this._pending.delete(message.reqId);
                    if (message.error) {
                        pending.reject(new Error(message.error));
                    } else {
                        pending.resolve(message.result);
                    }
                }
                break;
            }
            case 'action':
                context?.coopAction(message.action, message.value);
                break;
            case 'host.listeners':
                context?.coopAudioHost?.setListeners(message.listeners);
                break;
            case 'host.error':
                context?.coopAudioHost?.reportError(message.message);
                break;
            case 'guest.connection':
                context?.coopAudioGuest?.setConnection(message.state);
                break;
            case 'guest.error':
                context?.coopAudioGuest?.reportError(message.message);
                break;
        }
    }
}

function getHtml(): string {
    const enableSetting = `command:workbench.action.openSettings?${encodeURIComponent(JSON.stringify('supercollider.enableLiveShareCoop'))}`;
    const qualityOptions = qualities.map((q) => `<option value="${q.id}">${q.label}</option>`).join('');
    return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <style>
        body {
            padding: 10px 14px;
            font-family: var(--vscode-font-family);
            font-size: var(--vscode-font-size);
            color: var(--vscode-foreground);
            line-height: 1.4;
        }
        .heading { font-weight: 600; margin-bottom: 6px; }
        .row { display: flex; align-items: center; gap: 6px; margin: 4px 0; cursor: pointer; }
        .row.indent { margin-left: 20px; }
        .row input:disabled + span { opacity: 0.5; }
        .field { display: grid; grid-template-columns: 5.5em 1fr; align-items: center; gap: 6px; margin: 4px 0 4px 20px; }
        .field label { color: var(--vscode-descriptionForeground); }
        select {
            min-width: 0;
            background: var(--vscode-dropdown-background);
            color: var(--vscode-dropdown-foreground);
            border: 1px solid var(--vscode-dropdown-border, transparent);
            padding: 2px 4px;
        }
        .section-label {
            font-size: 11px;
            font-weight: 600;
            text-transform: uppercase;
            letter-spacing: 0.5px;
            color: var(--vscode-descriptionForeground);
            margin: 12px 0 4px 0;
        }
        .note { font-size: 12px; color: var(--vscode-descriptionForeground); margin: 2px 0 6px 0; }
        .note:empty { display: none; }
        .details {
            display: grid; grid-template-columns: auto 1fr; gap: 1px 8px; margin: 6px 0 6px 20px;
            font-size: 11px; font-style: italic; color: var(--vscode-descriptionForeground);
        }
        .details:empty { display: none; }
        .details dt { opacity: 0.75; }
        .details dd { margin: 0; overflow-wrap: anywhere; }
        .warning { color: var(--vscode-editorWarning-foreground); }
        .error { color: var(--vscode-errorForeground); }
        a { color: var(--vscode-textLink-foreground); }
    </style>
</head>
<body>
    <div class="heading" id="heading"></div>
    <div class="note" id="sessionNote"></div>

    <label class="row"><input type="checkbox" id="coop"><span id="coopLabel">Co-op</span></label>
    <div class="note" id="coopNote"></div>
    <div class="note" id="settingNote" hidden>Co-op is off in settings. <a href="${enableSetting}">Turn on supercollider.enableLiveShareCoop</a>.</div>

    <div id="hostAudio" hidden>
        <div class="section-label">Audio</div>
        <label class="row"><input type="checkbox" id="stream"><span>Stream audio from scsynth</span></label>
        <div class="field"><label for="quality">Quality</label><select id="quality">${qualityOptions}</select></div>
        <div class="field"><label for="channels">Channels</label><select id="channels"></select></div>
        <label class="row indent"><input type="checkbox" id="hostMute"><span>Mute</span></label>
        <dl class="details" id="hostDetails"></dl>
        <div class="note warning" id="hostWarning"></div>
        <div class="note error" id="hostError"></div>
    </div>

    <div id="guestAudio" hidden>
        <div class="section-label">Audio</div>
        <div class="note" id="guestIdle">The host is not streaming audio.</div>
        <div id="guestControls">
            <label class="row"><input type="checkbox" id="listen"><span>Listen to the host</span></label>
            <div class="field"><label for="output">Play</label><select id="output"></select></div>
            <div class="field"><label for="buffer">Buffer</label><select id="buffer">
                <option value="100">0.1 s (low latency)</option>
                <option value="250">0.25 s</option>
                <option value="500">0.5 s (steadiest)</option>
            </select></div>
            <label class="row indent"><input type="checkbox" id="guestMute"><span>Mute</span></label>
            <dl class="details" id="guestDetails"></dl>
        </div>
        <div class="note error" id="guestError"></div>
    </div>

    <script type="text/plain" id="worklet">
        // Plays the stream: a ring of every channel, indexed by stream position,
        // so packets land exactly where they belong.
        class Player extends AudioWorkletProcessor {
            constructor() {
                super();
                this.size = sampleRate * 4;
                this.channels = 0;
                this.ring = [];
                this.epoch = null;
                this.target = Math.round(0.25 * sampleRate);
                this.output = 'mix';
                this.underruns = 0;
                this.skips = 0;
                this.reported = 0;
                this.reset();
                this.port.onmessage = (event) => this.message(event.data);
            }

            reset() {
                this.end = -1;
                this.pos = null;
                this.waiting = true;
                this.gain = 0;
                for (const ring of this.ring) ring.fill(0);
            }

            message(m) {
                if (m.type === 'format') {
                    if (m.epoch !== this.epoch) this.reset();
                    this.epoch = m.epoch;
                    if (m.channels !== this.channels) {
                        this.channels = m.channels;
                        this.ring = Array.from({ length: m.channels }, () => new Float32Array(this.size));
                    }
                    this.mixGains();
                } else if (m.type === 'reset') {
                    this.reset();
                    this.epoch = null;
                    this.underruns = 0;
                    this.skips = 0;
                } else if (m.type === 'config') {
                    this.target = Math.max(256, Math.round(m.bufferMs / 1000 * sampleRate));
                    this.output = m.output;
                    this.mixGains();
                } else if (m.type === 'data') {
                    this.write(m);
                }
            }

            // Stereo mix: channels spread evenly left to right, equal power (Splay).
            mixGains() {
                const n = this.channels;
                this.left = new Float32Array(n);
                this.right = new Float32Array(n);
                if (n === 1) { this.left[0] = 1; this.right[0] = 1; return; }
                if (n === 2) { this.left[0] = 1; this.right[1] = 1; return; }
                const level = Math.sqrt(1 / n);
                for (let c = 0; c < n; c++) {
                    const angle = (c / (n - 1)) * Math.PI / 2;
                    this.left[c] = Math.cos(angle) * level;
                    this.right[c] = Math.sin(angle) * level;
                }
            }

            write({ pos, frames, first, width, data }) {
                if (!this.channels) return;
                if (this.pos === null) this.pos = pos;
                if (pos + frames - this.pos > this.size) {
                    this.reset();
                    this.pos = pos;
                }
                const start = Math.max(0, this.pos - pos);   // late frames are dropped
                for (let c = 0; c < width; c++) {
                    const ring = this.ring[first + c];
                    if (!ring) continue;
                    for (let f = start; f < frames; f++) ring[(pos + f) % this.size] = data[f * width + c];
                }
                if (pos + frames > this.end) this.end = pos + frames;
            }

            process(inputs, outputs) {
                const out = outputs[0];
                const n = out[0].length;
                if (!this.channels || this.pos === null) return true;
                const fill = this.end - this.pos;
                if (this.waiting) {
                    if (fill < this.target) { this.report(fill); return true; }
                    this.waiting = false;
                }
                // Out of audio, or too far behind (network burst, clock drift):
                // fade this block out, then wait or jump.
                let fadeOut = false;
                let jump = null;
                if (fill < n) {
                    this.underruns++;
                    this.waiting = true;
                    fadeOut = true;
                } else if (fill > this.target + Math.max(0.1 * sampleRate, this.target / 2)) {
                    this.skips++;
                    jump = this.end - this.target;
                    fadeOut = true;
                }
                const step = fadeOut ? -this.gain / n : 1 / 256;
                const pair = /^(\\d+):(\\d+)$/.exec(this.output);
                const all = this.output === 'all';
                for (let i = 0; i < n; i++) {
                    this.gain = Math.min(1, Math.max(0, this.gain + step));
                    const p = (this.pos + i) % this.size;
                    if (all) {
                        for (let c = 0; c < this.channels && c < out.length; c++) out[c][i] = this.ring[c][p] * this.gain;
                    } else if (pair) {
                        const a = this.ring[+pair[1]] || this.ring[0];
                        const b = +pair[2] > 1 ? (this.ring[+pair[1] + 1] || a) : a;
                        out[0][i] = a[p] * this.gain;
                        if (out[1]) out[1][i] = b[p] * this.gain;
                    } else {
                        let l = 0, r = 0;
                        for (let c = 0; c < this.channels; c++) {
                            const x = this.ring[c][p];
                            l += x * this.left[c];
                            r += x * this.right[c];
                        }
                        out[0][i] = l * this.gain;
                        if (out[1]) out[1][i] = r * this.gain;
                    }
                    for (let c = 0; c < this.channels; c++) this.ring[c][p] = 0;
                }
                this.pos += n;
                if (jump !== null && jump > this.pos) {
                    for (let q = this.pos; q < jump; q++) {
                        for (let c = 0; c < this.channels; c++) this.ring[c][q % this.size] = 0;
                    }
                    this.pos = jump;
                }
                this.report(this.end - this.pos);
                return true;
            }

            report(fill) {
                if (currentTime - this.reported < 0.25) return;
                this.reported = currentTime;
                this.port.postMessage({ type: 'status', bufferedMs: Math.max(0, fill) / sampleRate * 1000,
                    waiting: this.waiting, underruns: this.underruns, skips: this.skips });
            }
        }
        registerProcessor('sc-coop-player', Player);
    </script>

    <script>
        const vscode = acquireVsCodeApi();
        const $ = (id) => document.getElementById(id);
        const send = (message) => vscode.postMessage(message);
        let lastState = null;

        // ---- UI ------------------------------------------------------------
        function setOptions(select, items, value) {
            const key = JSON.stringify(items);
            if (select.dataset.key !== key) {
                select.textContent = '';
                for (const [v, label] of items) {
                    const option = document.createElement('option');
                    option.value = v;
                    option.textContent = label;
                    select.appendChild(option);
                }
                select.dataset.key = key;
            }
            select.value = items.some(([v]) => v === value) ? value : items[0][0];
        }

        function pairs(n) {
            const items = [];
            for (let first = 0; first < n; first += 2) {
                const count = Math.min(2, n - first);
                items.push([first + ':' + count, count === 2 ? 'Channels ' + (first + 1) + '–' + (first + 2) : 'Channel ' + (first + 1)]);
            }
            return items;
        }

        const rate = (kbps) => kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : Math.round(kbps) + ' kbps';
        const khz = (hz) => (hz / 1000) + ' kHz';
        const codecName = (quality) => quality === 'pcm16' ? 'PCM 16-bit' : 'Opus ' + quality.slice(4) + ' kbps/pair';
        const streamDetails = (f) => f.channels + ' ch · ' + khz(f.sampleRate) + ' · ' + codecName(f.quality);

        // Small data rows: [label, value or list of values].
        function setDetails(list, rows) {
            list.textContent = '';
            for (const [label, value] of rows) {
                const dt = document.createElement('dt');
                const dd = document.createElement('dd');
                dt.textContent = label;
                for (const line of [].concat(value)) {
                    const div = document.createElement('div');
                    div.textContent = line;
                    dd.appendChild(div);
                }
                list.append(dt, dd);
            }
        }

        function render(s) {
            lastState = s;
            const inSession = s.available && s.role;
            $('heading').textContent = s.providerName;
            $('sessionNote').textContent = !s.available ? s.unavailableMessage : !s.role ? 'No session.' : '';

            $('coop').checked = s.coopActive;
            $('coop').disabled = !inSession || !s.settingEnabled;
            $('coopLabel').textContent = s.role === 'host' ? 'Co-op: let guests run code on this machine'
                : s.role === 'guest' ? 'Co-op: run my code on the host' : 'Co-op';
            $('coopNote').textContent = !s.coopActive ? ''
                : s.role === 'host' ? 'Guests evaluate in your sclang and play on your server. Only invite people you trust.'
                : 'Your code runs in the host\\'s sclang. The post window is in the "SuperCollider Coop" output.';
            $('settingNote').hidden = !inSession || s.settingEnabled;

            const host = s.coopActive && s.role === 'host' ? s.host : null;
            $('hostAudio').hidden = !host;
            if (host) {
                const source = host.source;
                $('stream').checked = host.streaming;
                $('quality').value = host.quality;
                setOptions($('channels'), source
                    ? [['all', 'All (' + source.channels + ')']].concat(source.channels > 2 ? pairs(source.channels) : [])
                    : [['all', 'All']], host.channels);
                $('channels').disabled = !source;
                $('hostMute').checked = host.muted;
                $('hostMute').disabled = !host.streaming;
                setDetails($('hostDetails'), !host.streaming ? []
                    : !host.format ? [['Status', 'starting…']]
                    : [
                        ['Source', source.device + ' · ' + khz(source.deviceSampleRate)],
                        ['Stream', streamDetails(host.format)],
                        ['Upload', rate(host.format.kbps) + ' per listener'],
                        ['Listeners', host.listeners.length ? host.listeners.map((l) => l.name + (l.behind ? ' · falling behind' : '')) : 'none'],
                    ]);
                $('hostWarning').textContent = host.warning || '';
                $('hostError').textContent = host.error || '';
            }

            const guest = s.coopActive && s.role === 'guest' ? s.guest : null;
            $('guestAudio').hidden = !guest;
            if (guest) {
                const n = guest.format ? guest.format.channels : 2;
                $('guestIdle').hidden = guest.hostStreaming;
                $('guestControls').hidden = !guest.hostStreaming;
                $('listen').checked = guest.listening;
                const outputs = [['mix', n > 2 ? 'Stereo mix' : 'Stereo']];
                if (n > 2) outputs.push(...pairs(n));
                if (n > 2 && deviceChannels >= n) outputs.push(['all', 'All ' + n + ' channels, one per output']);
                setOptions($('output'), outputs, guest.output);
                $('buffer').value = String(guest.bufferMs);
                $('guestMute').checked = guest.muted;
                $('guestMute').disabled = !guest.listening;
                $('guestError').textContent = guest.error || '';
                renderGuestDetails();
            }
        }

        // The stream, and while listening how it arrives (updated by the player).
        let playback = null;
        function renderGuestDetails() {
            const g = lastState && lastState.guest;
            if (!g) return;
            const rows = g.format ? [['Stream', streamDetails(g.format)]] : [];
            if (g.listening) {
                rows.push(['Connection', g.connection || 'connecting']);
                if (guest && guest.kbps) rows.push(['Receiving', rate(guest.kbps)]);
                if (playback) {
                    rows.push(['Buffer', playback.waiting ? 'filling…' : (playback.bufferedMs / 1000).toFixed(2) + ' s']);
                    if (playback.underruns) rows.push(['Dropouts', String(playback.underruns)]);
                }
            }
            setDetails($('guestDetails'), rows);
        }

        const action = (name, value) => (event) => send({ type: 'action', action: name, value: value(event.target) });
        const checked = (t) => t.checked;
        const selected = (t) => t.value;
        $('coop').addEventListener('change', action('coop', checked));
        $('stream').addEventListener('change', action('stream', checked));
        $('quality').addEventListener('change', action('quality', selected));
        $('channels').addEventListener('change', action('channels', selected));
        $('hostMute').addEventListener('change', action('hostMute', checked));
        $('output').addEventListener('change', action('output', selected));
        $('buffer').addEventListener('change', action('buffer', selected));
        $('guestMute').addEventListener('change', action('guestMute', checked));
        // Start audio inside the click, which is what lets the page play sound.
        $('listen').addEventListener('change', (event) => {
            if (event.target.checked) {
                const format = lastState && lastState.guest && lastState.guest.format;
                guestContext(format ? format.sampleRate : 48000);
            }
            action('listen', checked)(event);
        });

        // ---- Shared ------------------------------------------------------------
        // Answer once every candidate is in, so setup is one request and answer.
        function iceGathered(pc) {
            if (pc.iceGatheringState === 'complete') return Promise.resolve();
            return new Promise((resolve) => {
                const check = () => { if (pc.iceGatheringState === 'complete') resolve(); };
                pc.addEventListener('icegatheringstatechange', check);
                setTimeout(resolve, 3000);
            });
        }

        // One data channel per guest, set up identically on both ends. Ordered,
        // but a packet older than a second is abandoned rather than retried.
        const dataChannel = (pc) => {
            const dc = pc.createDataChannel('sc-audio', { negotiated: true, id: 0, ordered: true, maxPacketLifeTime: 1000 });
            dc.binaryType = 'arraybuffer';
            return dc;
        };

        // Packets: a 24-byte header, then 16-bit PCM (interleaved), or one
        // length-prefixed Opus packet per channel pair.
        //   0 u8 version (1)   1 u8 codec (0 PCM16, 1 Opus)   2 u8 channels   3 u8 Opus streams
        //   4 u32 sample rate   8 u32 stream epoch   12 f64 position (frames)   20 u32 frames
        const HEADER = 24;
        function header(buffer, codec, channels, streams, pos, frames) {
            const view = new DataView(buffer);
            view.setUint8(0, 1);
            view.setUint8(1, codec);
            view.setUint8(2, channels);
            view.setUint8(3, streams);
            view.setUint32(4, host.sampleRate, true);
            view.setUint32(8, host.epoch, true);
            view.setFloat64(12, pos, true);
            view.setUint32(20, frames, true);
            return view;
        }

        // ---- Host: samples from the extension -> packets -> every guest -------
        let host = null;

        function hostStart({ sampleRate }) {
            hostStop();
            host = {
                sampleRate,
                epoch: (Math.random() * 4294967296) >>> 0,
                position: 0,
                config: null,
                pcm: null,
                peers: new Map(),
                stats: setInterval(hostStats, 1000),
            };
        }

        async function hostConfig(config) {
            if (!host) throw new Error('Not streaming.');
            const old = host.config;
            host.config = config;
            if (!old || old.first !== config.first || old.count !== config.count) host.pcm = null;
            return { quality: 'pcm16' };
        }

        function hostPcm({ data, channels }) {
            if (!host || !host.config) return;
            const bytes = data.byteOffset % 2 ? data.slice() : data;
            const all = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
            const frames = all.length / channels;
            const { first, count, muted } = host.config;
            const pos = host.position;
            host.position += frames;

            // 16-bit PCM, in packets of up to 20 ms (smaller for many channels).
            const packetFrames = Math.min(960, Math.floor(24000 / count));
            for (let f = 0; f < frames; f++) {
                if (!host.pcm) {
                    host.pcm = { pos: pos + f, fill: 0, buffer: new ArrayBuffer(HEADER + packetFrames * count * 2) };
                    host.pcm.samples = new Int16Array(host.pcm.buffer, HEADER, packetFrames * count);
                }
                const pcm = host.pcm;
                if (!muted) {
                    for (let c = 0; c < count; c++) pcm.samples[pcm.fill * count + c] = all[f * channels + first + c];
                }
                if (++pcm.fill === packetFrames) {
                    header(pcm.buffer, 0, count, 0, pcm.pos, packetFrames);
                    broadcast(pcm.buffer);
                    host.pcm = null;
                }
            }
        }

        // A guest who cannot keep up skips packets rather than delaying everyone.
        function broadcast(buffer) {
            const budget = Math.max(65536, (host.config.quality === 'pcm16'
                ? host.sampleRate * 2 * host.config.count : host.config.bitrate * host.config.count / 16) * 0.75);
            for (const peer of host.peers.values()) {
                if (peer.dc.readyState !== 'open') continue;
                if (peer.dc.bufferedAmount > budget) {
                    peer.dropped++;
                    continue;
                }
                peer.dc.send(buffer);
                peer.sent += buffer.byteLength;
            }
        }

        function hostStats() {
            if (!host) return;
            for (const peer of host.peers.values()) {
                peer.kbps = peer.sent * 8 / 1000;
                peer.behind = peer.dropped > 0;
                peer.sent = 0;
                peer.dropped = 0;
            }
            reportListeners();
        }

        function reportListeners() {
            const listeners = host ? [...host.peers.values()].filter((p) => p.dc.readyState === 'open')
                .map((p) => ({ name: p.name, kbps: Math.round(p.kbps), behind: p.behind })) : [];
            const key = JSON.stringify(listeners.map((l) => [l.name, l.behind]));
            if (key !== reportListeners.last) {
                reportListeners.last = key;
                send({ type: 'host.listeners', listeners });
            }
        }

        async function hostAnswer({ id, name, offer, iceServers }) {
            if (!host) throw new Error('Not streaming.');
            hostClose({ id });
            const pc = new RTCPeerConnection({ iceServers });
            const peer = { id, name, pc, dc: dataChannel(pc), sent: 0, dropped: 0, kbps: 0, behind: false };
            host.peers.set(id, peer);
            peer.dc.onopen = reportListeners;
            peer.dc.onclose = () => hostClose({ id });
            pc.onconnectionstatechange = () => {
                if (pc.connectionState === 'failed' || pc.connectionState === 'closed') hostClose({ id });
            };
            await pc.setRemoteDescription(offer);
            await pc.setLocalDescription(await pc.createAnswer());
            await iceGathered(pc);
            return { type: 'answer', sdp: pc.localDescription.sdp };
        }

        function hostClose({ id }) {
            const peer = host && host.peers.get(id);
            if (peer) {
                host.peers.delete(id);
                peer.pc.close();
                reportListeners();
            }
        }

        function hostStop() {
            if (!host) return;
            clearInterval(host.stats);
            host.peers.forEach((peer) => peer.pc.close());
            host = null;
            reportListeners();
        }

        // ---- Guest: one connection to the host, played by a worklet -----------
        let guest = null;
        let guestCtx = null;
        let guestWorklet = null;
        let guestNode = null;
        let guestGain = null;
        let guestConfig = { output: 'mix', bufferMs: 250, muted: false };
        let deviceChannels = 2;

        function guestContext(sampleRate) {
            if (guestCtx && guestCtx.sampleRate !== sampleRate) {
                guestCtx.close();
                guestCtx = null;
                guestNode = null;
            }
            if (!guestCtx) {
                guestCtx = new AudioContext({ sampleRate, latencyHint: 'playback' });
                const url = URL.createObjectURL(new Blob([$('worklet').textContent], { type: 'application/javascript' }));
                guestWorklet = guestCtx.audioWorklet.addModule(url);
            }
            if (guestCtx.state === 'suspended') guestCtx.resume();
            return guestCtx;
        }

        async function guestPlayer() {
            await guestWorklet;
            if (!guestNode) {
                deviceChannels = guestCtx.destination.maxChannelCount;
                guestNode = new AudioWorkletNode(guestCtx, 'sc-coop-player', {
                    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [Math.max(2, deviceChannels)],
                });
                guestGain = guestCtx.createGain();
                guestNode.connect(guestGain);
                guestGain.connect(guestCtx.destination);
                guestCtx.destination.channelInterpretation = 'discrete';
                guestNode.port.onmessage = (event) => guestStatus(event.data);
                if (lastState) render(lastState);
            }
            applyGuestConfig();
            return guestNode;
        }

        function applyGuestConfig() {
            if (!guestNode) return;
            const channels = guest && guest.format ? guest.format.channels : 2;
            const all = guestConfig.output === 'all' && channels > 2 && deviceChannels >= channels;
            guestCtx.destination.channelCount = all ? channels : 2;
            guestGain.gain.value = guestConfig.muted ? 0 : 1;
            guestNode.port.postMessage({ type: 'config', output: all ? 'all' : guestConfig.output === 'all' ? 'mix' : guestConfig.output, bufferMs: guestConfig.bufferMs });
        }

        async function guestOffer({ id, iceServers, output, bufferMs, muted }) {
            guestClose();
            guestConfig = { output, bufferMs, muted };
            if (!guestCtx) guestContext(48000);
            await guestPlayer();
            const pc = new RTCPeerConnection({ iceServers });
            guest = { id, pc, dc: dataChannel(pc), formatKey: null, format: null, received: 0 };
            guest.dc.onmessage = (event) => guestPacket(event.data);
            guest.stats = setInterval(() => { if (guest) { guest.kbps = guest.received * 8 / 1000; guest.received = 0; } }, 1000);
            pc.onconnectionstatechange = () => send({ type: 'guest.connection', state: pc.connectionState });
            await pc.setLocalDescription(await pc.createOffer());
            await iceGathered(pc);
            return { type: 'offer', sdp: pc.localDescription.sdp };
        }

        async function guestAnswer({ id, answer }) {
            if (guest && guest.id === id) await guest.pc.setRemoteDescription(answer);
        }

        function guestPacket(buffer) {
            if (!guest || !guestNode || !(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER) return;
            const view = new DataView(buffer);
            if (view.getUint8(0) !== 1) return;
            const codec = view.getUint8(1), channels = view.getUint8(2), streams = view.getUint8(3);
            const sampleRate = view.getUint32(4, true), epoch = view.getUint32(8, true);
            const pos = view.getFloat64(12, true), frames = view.getUint32(20, true);
            guest.received += buffer.byteLength;
            const key = [codec, channels, streams, sampleRate, epoch].join('/');
            if (guest.formatKey !== key) guestFormat(key, codec, channels, streams, sampleRate, epoch);

            if (codec === 0) {
                const samples = new Int16Array(buffer, HEADER, frames * channels);
                const data = new Float32Array(samples.length);
                for (let i = 0; i < samples.length; i++) data[i] = samples[i] / 32768;
                guestNode.port.postMessage({ type: 'data', pos, frames, first: 0, width: channels, data }, [data.buffer]);
            }
        }

        function guestFormat(key, codec, channels, streams, sampleRate, epoch) {
            guest.formatKey = key;
            guest.format = { codec, channels, sampleRate };
            guestNode.port.postMessage({ type: 'format', channels, epoch });
            applyGuestConfig();
        }

        function guestStatus(status) {
            if (!guest) return;
            playback = status;
            renderGuestDetails();
        }

        function guestClose() {
            if (guest) {
                clearInterval(guest.stats);
                guest.pc.close();
                guest = null;
            }
            if (guestNode) guestNode.port.postMessage({ type: 'reset' });
            playback = null;
            renderGuestDetails();
        }

        // ---- Messages from the extension ---------------------------------------
        const requests = { 'host.start': hostStart, 'host.config': hostConfig, 'host.answer': hostAnswer, 'guest.offer': guestOffer };
        const notifications = {
            'state': (m) => render(m.state),
            'host.pcm': hostPcm,
            'host.close': hostClose,
            'host.stop': hostStop,
            'guest.answer': (m) => guestAnswer(m).catch((e) => send({ type: 'guest.connection', state: 'failed: ' + e.message })),
            'guest.config': (m) => {
                guestConfig = { output: m.output, bufferMs: m.bufferMs, muted: m.muted };
                applyGuestConfig();
            },
            'guest.close': guestClose,
        };

        window.addEventListener('message', async (event) => {
            const message = event.data;
            if (message.reqId !== undefined && requests[message.type]) {
                try {
                    const result = await requests[message.type](message.payload || {});
                    send({ type: 'response', reqId: message.reqId, result });
                } catch (error) {
                    send({ type: 'response', reqId: message.reqId, error: String(error && error.message || error) });
                }
            } else if (notifications[message.type]) {
                notifications[message.type](message);
            }
        });

        send({ type: 'ready' });
    </script>
</body>
</html>`;
}
