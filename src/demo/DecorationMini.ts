// Live-value rendering: DECORATIONS and INLAY HINTS side by side, on the same
// cells, plus a bank of hint interactivity experiments.
//
// TEMPORARY — companion to DecorationZoo/DecorationBench. Same deletion story.
//
// Activates for a document containing `@decoration-mini`.
//
// THE COMPARISON
//   Each cell in banks 1 and 2 gets BOTH renderers at once:
//     · the decoration sits immediately after the code (always visible)
//     · the hint sits after the decoration (hidden unless Ctrl+Alt is held)
//   So holding the modifier shows you the two side by side on one line.
//
// Toggle either renderer independently:
//   supercollider.mini.toggleDecorations
//   supercollider.mini.toggleHints        (also: editor.inlayHints.enabled)

import * as vscode from 'vscode';
import { performance } from 'perf_hooks';

const MARKER = '@decoration-mini';
const CMD = 'supercollider.mini';

function isMiniDoc(doc: vscode.TextDocument | undefined): boolean {
    if (!doc) return false;
    const head = doc.getText(new vscode.Range(0, 0, Math.min(40, doc.lineCount), 0));
    return head.includes(MARKER);
}

// ---------------------------------------------------------------------------
// Meter glyphs
// ---------------------------------------------------------------------------

const BLOCKS = ['▁', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
function blockMeter(v: number): string {
    return BLOCKS[Math.round(Math.max(0, Math.min(1, v)) * 8)];
}

const BRAILLE_COL = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];
function brailleMeter(v: number): string {
    const level = Math.round(Math.max(0, Math.min(1, v)) * 4);
    let mask = 0;
    for (let c = 0; c < 2; c++)
        for (let r = 0; r < level; r++) mask |= BRAILLE_COL[c][3 - r];
    return String.fromCharCode(0x2800 + mask);
}

// Continuous single-char bar — decoration only, needs the CSS escape hatch.
function clippedBlock(v: number): string {
    return `none; display:inline-block; clip-path: inset(${((1 - v) * 100).toFixed(1)}% 0 0 0);`;
}

function sparkline(history: number[]): string {
    return history.map(v => BLOCKS[Math.max(1, Math.round(v * 8))]).join('');
}

function svgUri(svg: string): vscode.Uri {
    return vscode.Uri.parse('data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'));
}

function waveSvg(history: number[], w = 120, h = 34): string {
    const n = history.length, bw = w / n;
    let bars = '';
    for (let i = 0; i < n; i++) {
        const v = Math.max(0.02, Math.min(1, history[i]));
        const bh = v * (h - 2);
        bars += `<rect x="${(i * bw).toFixed(2)}" y="${(h - 1 - bh).toFixed(2)}" ` +
            `width="${(bw * 0.72).toFixed(2)}" height="${bh.toFixed(2)}" fill="#4ec9b0"/>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${bars}</svg>`;
}

interface Cell { line: number; tag: string; end: number; idx: number; }

export function activateDecorationMini(_c: vscode.ExtensionContext): vscode.Disposable {
    return new DecorationMini();
}

class DecorationMini implements vscode.Disposable {
    private outer: vscode.Disposable[] = [];
    private timer: NodeJS.Timeout | undefined;
    private tick = 0;
    private fps = 25;
    // Hints refresh FAR slower than decorations, on purpose. Firing the change
    // event at frame rate makes VS Code tear down and rebuild every hint each
    // frame, which visibly flashes the labels and — worse — destroys the hint
    // under the mouse mid-click, so label-part commands never fire. 4/sec is
    // smooth to read and leaves clicks reliable.
    private hintFps = 4;
    private hintAccum = 0;

    private showDecorations = true;
    private showHints = true;

    // While the pointer is over a clickable hint, suppress hint refreshes
    // entirely: a rebuild under the cursor is what eats the click.
    private hintHoverUntil = 0;

    // One decoration type per bank. No per-frame type churn.
    private numDeco: vscode.TextEditorDecorationType;
    private meterDeco: vscode.TextEditorDecorationType;

    private status: vscode.StatusBarItem;
    private emitter = new vscode.EventEmitter<void>();

    // Interactivity experiment state.
    private clicks = new Map<number, number>();
    private pinned = new Map<number, number>();
    private resolveCount = 0;
    private lastAction = 'none yet';

    // Rates: how often we ask for a refresh vs how often we are actually called.
    private fires = 0;
    private provides = 0;
    private windowStart = 0;
    private fireRate = 0;
    private provideRate = 0;
    private decoCost: number[] = [];
    private hintCost: number[] = [];

    private histories = new Map<number, number[]>();

    constructor() {
        this.numDeco = vscode.window.createTextEditorDecorationType({});
        this.meterDeco = vscode.window.createTextEditorDecorationType({});
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
        this.status.command = `${CMD}.menu`;
        this.outer.push(this.numDeco, this.meterDeco, this.status, this.emitter);

        this.registerCommands();

        this.outer.push(vscode.languages.registerInlayHintsProvider(
            { language: 'supercollider' }, {
            onDidChangeInlayHints: this.emitter.event,
            provideInlayHints: (doc, range) => this.provideHints(doc, range),
            // resolveInlayHint runs AT MOST ONCE per hint, lazily, when the
            // editor needs the tooltip. Useless for live data; ideal for an
            // expensive tooltip you only build if someone actually hovers.
            resolveInlayHint: (hint) => {
                this.resolveCount++;
                // There is no "hint hovered" event, but resolveInlayHint is
                // called when the editor wants a tooltip — i.e. the pointer is
                // on a hint. Freeze hint refreshes briefly so the label the
                // user is about to click is not rebuilt out from under them.
                this.hintHoverUntil = performance.now() + 2000;

                // The rich-tooltip cell (bank 3E) defers its whole markdown —
                // table, code fence and a generated SVG — to this moment.
                const rich = (hint as any).richIdx;
                if (rich !== undefined && !hint.tooltip) {
                    const v = this.level(rich);
                    const md = new vscode.MarkdownString(undefined, true);
                    md.supportHtml = true;
                    md.appendMarkdown([
                        '### $(graph) A hint tooltip is full markdown',
                        '',
                        '| field | value |', '|---|---|',
                        `| level | \`${v.toFixed(4)}\` |`,
                        `| cell | ${rich} |`,
                        '',
                        '```supercollider',
                        `Amplitude.kr(in) // ${v.toFixed(3)}`,
                        '```',
                        '',
                        `![history](${svgUri(waveSvg(this.history(rich + 200))).toString()})`,
                        '',
                        '_An image IS reachable from a hint — in the tooltip, never',
                        'the label. Built lazily, right now, because this markdown is',
                        'too expensive to rebuild on every refresh._',
                    ].join('\n'));
                    hint.tooltip = md;
                    return hint;
                }
                if (!hint.tooltip) {
                    hint.tooltip = new vscode.MarkdownString(
                        '**Resolved lazily.** This tooltip did not exist until you ' +
                        'hovered: `resolveInlayHint` filled it in.\n\n' +
                        `Resolutions so far this session: **${this.resolveCount}**.\n\n` +
                        '_The editor resolves a given hint at most once, so this is ' +
                        'for expensive-but-static content — never for live values._');
                }
                return hint;
            },
        }));

        this.outer.push(
            vscode.window.onDidChangeActiveTextEditor(() => this.sync()),
            vscode.workspace.onDidChangeTextDocument(() => this.sync()),
        );
        this.sync();
    }

    dispose() { this.stop(); this.outer.forEach(d => d.dispose()); }

    private registerCommands() {
        const reg = (n: string, f: (...a: any[]) => any) =>
            this.outer.push(vscode.commands.registerCommand(`${CMD}.${n}`, f));

        reg('menu', async () => {
            const pick = await vscode.window.showQuickPick([
                { label: `$(symbol-color) decorations: ${this.showDecorations ? 'on' : 'off'}`, id: 'deco' },
                { label: `$(symbol-parameter) hints: ${this.showHints ? 'on' : 'off'}`, id: 'hints' },
                { label: `$(watch) decoration fps: ${this.fps}`, id: 'fps' },
                { label: `$(symbol-parameter) hint refresh/sec: ${this.hintFps}` +
                    (this.hintFps > 8 ? '  ⚠ clicks get flaky above ~8' : ''), id: 'hintFps' },
                { label: '$(trash) reset counters', id: 'reset' },
            ], { title: 'Live-value demo' });
            if (!pick) return;
            if (pick.id === 'deco') this.toggleDecorations();
            else if (pick.id === 'hints') this.toggleHints();
            else if (pick.id === 'fps') {
                const p = await vscode.window.showQuickPick(['5', '10', '15', '25', '30', '60'],
                    { title: 'Target fps' });
                if (p) { this.fps = +p; this.resetStats(); this.restart(); }
            } else if (pick.id === 'hintFps') {
                const p = await vscode.window.showQuickPick(
                    ['1', '2', '4', '8', '15', '25'],
                    { title: 'Hint refreshes per second — above ~8 the labels flash ' +
                             'and clicks start missing' });
                if (p) { this.hintFps = +p; this.hintAccum = 0; this.resetStats(); }
            } else {
                this.clicks.clear(); this.pinned.clear(); this.resolveCount = 0;
                this.lastAction = 'counters reset';
                this.refresh();
            }
        });

        reg('toggleDecorations', () => this.toggleDecorations());
        reg('toggleHints', () => this.toggleHints());

        // --- interactivity experiments, invoked FROM hint label parts ------

        reg('hintClick', (idx: number) => {
            this.clicks.set(idx, (this.clicks.get(idx) ?? 0) + 1);
            this.lastAction = `clicked cell ${idx} (${this.clicks.get(idx)}x)`;
            this.refresh();
        });

        reg('hintPin', (idx: number) => {
            if (this.pinned.has(idx)) { this.pinned.delete(idx); this.lastAction = `unpinned ${idx}`; }
            else { this.pinned.set(idx, this.level(idx)); this.lastAction = `pinned ${idx}`; }
            this.refresh();
        });

        reg('hintInfo', (idx: number, v: number) => {
            vscode.window.showInformationMessage(
                `Cell ${idx} was ${v.toFixed(4)} when you clicked. ` +
                `A hint label part's command fires like any other command.`);
            this.lastAction = `info on ${idx}`;
        });

        reg('hintPanel', (idx: number) => {
            const hist = this.history(idx);
            const panel = vscode.window.createWebviewPanel(
                'miniPanel', `Cell ${idx}`, vscode.ViewColumn.Beside, {});
            panel.webview.html = `<!doctype html><meta charset="utf-8">
                <style>body{font:13px var(--vscode-font-family);padding:16px;
                  color:var(--vscode-foreground)}</style>
                <h3>Cell ${idx}</h3>
                <p>A hint click opened a real webview — the escape hatch from
                   everything a hint label cannot draw.</p>
                <img src="${svgUri(waveSvg(hist, 320, 90))}" />
                <p><small>20-step history, as an SVG a hint label could never
                   contain.</small></p>`;
            this.lastAction = `opened panel for ${idx}`;
        });
    }

    private toggleDecorations() {
        this.showDecorations = !this.showDecorations;
        if (!this.showDecorations) {
            const ed = vscode.window.activeTextEditor;
            ed?.setDecorations(this.numDeco, []);
            ed?.setDecorations(this.meterDeco, []);
        }
        this.lastAction = `decorations ${this.showDecorations ? 'on' : 'off'}`;
    }

    private toggleHints() {
        this.showHints = !this.showHints;
        this.lastAction = `hints ${this.showHints ? 'on' : 'off'}`;
        this.emitter.fire();
    }

    private resetStats() {
        this.fires = 0; this.provides = 0; this.windowStart = 0;
        this.fireRate = 0; this.provideRate = 0;
        this.decoCost = []; this.hintCost = [];
    }

    private refresh() {
        this.emitter.fire();
        const ed = vscode.window.activeTextEditor;
        if (ed && isMiniDoc(ed.document)) this.renderDecorations(ed);
    }

    private sync() {
        const ed = vscode.window.activeTextEditor;
        if (ed && isMiniDoc(ed.document)) { this.start(); this.status.show(); }
        else { this.stop(); this.status.hide(); }
    }
    private restart() { this.stop(); this.sync(); }
    private start() {
        if (!this.timer) this.timer = setInterval(() => this.frame(), Math.round(1000 / this.fps));
    }
    private stop() { if (this.timer) { clearInterval(this.timer); this.timer = undefined; } }

    private level(i: number): number {
        const t = this.tick;
        return Math.abs(Math.sin(t / (9 + i * 0.8) + i)) * (0.55 + 0.45 * Math.sin(t / (29 + i)));
    }

    private history(idx: number): number[] {
        let h = this.histories.get(idx);
        if (!h) { h = new Array(20).fill(0); this.histories.set(idx, h); }
        return h;
    }

    // -----------------------------------------------------------------------

    private cellsOf(doc: vscode.TextDocument): Cell[] {
        const counters = new Map<string, number>();
        const out: Cell[] = [];
        for (let i = 0; i < doc.lineCount; i++) {
            const text = doc.lineAt(i).text;
            const m = /\/\/<(num|meter|click)>\s*$/.exec(text);
            if (!m) continue;
            const tag = m[1];
            const idx = counters.get(tag) ?? 0;
            counters.set(tag, idx + 1);
            out.push({ line: i, tag, end: text.slice(0, m.index).trimEnd().length, idx });
        }
        return out;
    }

    private frame() {
        this.tick++;
        this.fires++;

        const now = performance.now();
        if (!this.windowStart) this.windowStart = now;
        const elapsed = now - this.windowStart;
        if (elapsed >= 1000) {
            this.fireRate = this.fires * 1000 / elapsed;
            this.provideRate = this.provides * 1000 / elapsed;
            this.fires = 0; this.provides = 0; this.windowStart = now;
        }

        const ed = vscode.window.activeTextEditor;
        if (!ed || !isMiniDoc(ed.document)) return;

        // Keep history for every cell, so the webview/tooltip has something.
        for (const c of this.cellsOf(ed.document)) {
            const h = this.history(c.idx + (c.tag === 'meter' ? 100 : c.tag === 'click' ? 200 : 0));
            h.push(this.level(c.idx));
            if (h.length > 20) h.shift();
        }

        if (this.showDecorations) this.renderDecorations(ed);

        // Hints: throttled, and paused while the pointer is on one.
        if (this.showHints) {
            this.hintAccum += this.hintFps / this.fps;
            if (this.hintAccum >= 1) {
                // Subtract, not reset: resetting discards the remainder and
                // undershoots the requested rate (4 Hz came out as 3.5).
                this.hintAccum -= 1;
                if (performance.now() >= this.hintHoverUntil) this.emitter.fire();
            }
        }
        this.updateStatus();
    }

    // --- renderer A: decorations -------------------------------------------

    private renderDecorations(ed: vscode.TextEditor) {
        if (!this.showDecorations) return;
        const t0 = performance.now();
        const cells = this.cellsOf(ed.document);

        const nums: vscode.DecorationOptions[] = [];
        const meters: vscode.DecorationOptions[] = [];

        for (const c of cells) {
            const v = this.level(c.idx);
            const range = new vscode.Range(c.line, c.end, c.line, c.end);

            if (c.tag === 'num') {
                nums.push({
                    range,
                    renderOptions: {
                        after: {
                            contentText: `  ${v.toFixed(4)}`,
                            color: '#4ec9b0',
                            fontWeight: 'bold',
                        }
                    }
                });
            } else if (c.tag === 'meter') {
                meters.push({
                    range,
                    renderOptions: {
                        after: {
                            contentText: '  █',
                            color: `hsl(${(120 - v * 120).toFixed(0)} 80% 60%)`,
                            textDecoration: clippedBlock(v),
                        } as vscode.ThemableDecorationAttachmentRenderOptions
                    }
                });
            }
        }

        ed.setDecorations(this.numDeco, nums);
        ed.setDecorations(this.meterDeco, meters);

        this.decoCost.push(performance.now() - t0);
        if (this.decoCost.length > 100) this.decoCost.shift();
    }

    // --- renderer B: inlay hints -------------------------------------------

    private provideHints(doc: vscode.TextDocument, range: vscode.Range): vscode.InlayHint[] {
        if (!isMiniDoc(doc) || !this.showHints) return [];
        this.provides++;
        const t0 = performance.now();

        const hints: vscode.InlayHint[] = [];
        const first = range.start.line;
        const last = Math.min(range.end.line, doc.lineCount - 1);

        for (const c of this.cellsOf(doc)) {
            if (c.line < first || c.line > last) continue;
            const v = this.level(c.idx);
            // Sit to the RIGHT of the decoration, so both are visible at once.
            // The decoration occupies no document columns, so the hint position
            // is still the end of the code; VS Code orders them by insertion.
            const pos = new vscode.Position(c.line, c.end);

            if (c.tag === 'num') {
                const h = new vscode.InlayHint(pos, `hint ${v.toFixed(4)}`,
                    vscode.InlayHintKind.Parameter);
                h.paddingLeft = true;
                h.tooltip = new vscode.MarkdownString(
                    `Cell ${c.idx} · \`${v.toFixed(6)}\`\n\n` +
                    'A hint label is a plain string — no colour of our choosing, ' +
                    'no image. Compare the decoration to its left.');
                hints.push(h);

            } else if (c.tag === 'meter') {
                const glyph = c.idx % 2 === 0 ? blockMeter(v) : brailleMeter(v);
                const kind = c.idx % 2 === 0 ? 'eighth-block (8 levels)' : 'braille (4x2 dots)';
                const part = new vscode.InlayHintLabelPart(`hint ${glyph}`);
                part.tooltip = new vscode.MarkdownString(
                    `**${kind}** · \`${v.toFixed(4)}\`\n\n` +
                    'Quantised, because a hint label is text. The decoration to ' +
                    'the left is the same value as one `█` clipped by CSS — ' +
                    'continuous, and coloured.');
                const h = new vscode.InlayHint(pos, [part]);
                h.paddingLeft = true;
                hints.push(h);

            } else {
                hints.push(...this.interactiveHint(doc, c, v, pos));
            }
        }

        this.hintCost.push(performance.now() - t0);
        if (this.hintCost.length > 100) this.hintCost.shift();
        return hints;
    }

    // --- bank 3: interactivity experiments ---------------------------------

    private interactiveHint(
        doc: vscode.TextDocument, c: Cell, v: number, pos: vscode.Position
    ): vscode.InlayHint[] {
        const idx = c.idx;
        const mk = (label: string | vscode.InlayHintLabelPart[]) => {
            const h = new vscode.InlayHint(pos, label);
            h.paddingLeft = true;
            return h;
        };

        switch (idx) {
            case 0: {
                // A. one part, one command, a counter proving it fired
                const p = new vscode.InlayHintLabelPart(
                    `click me (${this.clicks.get(idx) ?? 0})`);
                p.command = { title: 'click', command: `${CMD}.hintClick`, arguments: [idx] };
                p.tooltip = 'A single label part with a `.command`. Click increments a counter.';
                return [mk([p])];
            }
            case 1: {
                // B. several parts in ONE hint, each its own command
                const parts: vscode.InlayHintLabelPart[] = [];
                const add = (text: string, cmd: string, args: any[], tip: string) => {
                    const p = new vscode.InlayHintLabelPart(text);
                    p.command = { title: text, command: cmd, arguments: args };
                    p.tooltip = tip;
                    parts.push(p);
                };
                add('[info]', `${CMD}.hintInfo`, [idx, v], 'Shows a notification with the value at click time.');
                parts.push(new vscode.InlayHintLabelPart(' '));
                add('[pin]', `${CMD}.hintPin`, [idx], 'Freezes the value — click again to release.');
                parts.push(new vscode.InlayHintLabelPart(' '));
                add('[panel]', `${CMD}.hintPanel`, [idx], 'Opens a webview with an SVG a hint could never draw.');
                return [mk(parts)];
            }
            case 2: {
                // C. pinned vs live, driven by the pin command above
                const p = this.pinned.get(1);
                const label = p !== undefined
                    ? `pinned(cell1) ${p.toFixed(4)}`
                    : `live ${v.toFixed(4)} — pin cell 1 above`;
                const part = new vscode.InlayHintLabelPart(label);
                part.tooltip = 'Reflects the pin state set by the `[pin]` part on the line above.';
                return [mk([part])];
            }
            case 3: {
                // D. a part with .location — ctrl/cmd-click NAVIGATES
                const part = new vscode.InlayHintLabelPart('ctrl-click→top');
                part.location = new vscode.Location(doc.uri, new vscode.Position(0, 0));
                part.tooltip = 'A `.location` instead of a `.command`: ctrl/cmd-click jumps there. ' +
                    'The underline on hover is VS Code telling you it is navigable.';
                return [mk([part])];
            }
            case 4: {
                // E. tooltip markdown: table, code fence, codicon, SVG image.
                // The tooltip is NOT built here — it rebuilds a fresh base64
                // SVG every call, which is pure waste at refresh rate and
                // churns the hint. resolveInlayHint builds it on hover instead
                // (see the provider above); `richIdx` tells it which cell.
                const part = new vscode.InlayHintLabelPart('rich tooltip (hover)');
                const h = mk([part]);
                (h as any).richIdx = idx;
                return [h];
            }
            case 5: {
                // F. a tooltip with COMMAND LINKS (needs isTrusted)
                const part = new vscode.InlayHintLabelPart('tooltip w/ links');
                const md = new vscode.MarkdownString(undefined, true);
                md.isTrusted = true;
                md.appendMarkdown([
                    'Command links work inside a hint tooltip too:',
                    '',
                    `[$(rocket) click](command:${CMD}.hintClick?${encodeURIComponent(JSON.stringify([idx]))})`,
                    ` · [$(pin) pin](command:${CMD}.hintPin?${encodeURIComponent(JSON.stringify([idx]))})`,
                    ` · [$(window) panel](command:${CMD}.hintPanel?${encodeURIComponent(JSON.stringify([idx]))})`,
                    '',
                    `clicks on this cell: **${this.clicks.get(idx) ?? 0}**`,
                ].join('\n'));
                part.tooltip = md;
                return [mk([part])];
            }
            case 6: {
                // G. textEdits — DOUBLE-CLICK inserts text into the document
                const h = mk(`dbl-click to insert ${v.toFixed(3)}`);
                h.textEdits = [vscode.TextEdit.insert(
                    new vscode.Position(c.line, c.end), ` /* ${v.toFixed(4)} */`)];
                h.tooltip = new vscode.MarkdownString(
                    '**`InlayHint.textEdits`** — the accept gesture for a hint is a ' +
                    '**double click**, and it applies these edits to the document.\n\n' +
                    'This is how "insert the inferred type" hints work. Double-click ' +
                    'to paste the current value into the source as a comment.');
                return [h];
            }
            case 7: {
                // H. a hint with NO tooltip, filled in by resolveInlayHint
                const h = mk('lazy tooltip (hover me)');
                // deliberately no .tooltip — resolveInlayHint supplies it
                return [h];
            }
            case 8: {
                // I. kind affects theming; Type vs Parameter vs undefined
                // Three hints at the SAME position: VS Code renders them in
                // order. Bracketed so they do not read as one word.
                return [
                    mk(`[Type]`), mk(`[Parameter]`), mk(`[none]`),
                ].map((h, i) => {
                    h.kind = [vscode.InlayHintKind.Type, vscode.InlayHintKind.Parameter, undefined][i];
                    h.tooltip = `kind = ${['Type', 'Parameter', 'undefined'][i]} — ` +
                        `themes may colour these differently (editorInlayHint.typeForeground / .parameterForeground).`;
                    return h;
                });
            }
            default: {
                // J. padding: how the hint sits against the code
                const h = mk('padLeft+padRight');
                h.paddingLeft = true;
                h.paddingRight = true;
                h.tooltip = '`paddingLeft` / `paddingRight` are the only spacing control ' +
                    'a hint has — no margin, no width.';
                return [h];
            }
        }
    }

    // -----------------------------------------------------------------------

    private updateStatus() {
        const mean = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
        const d = this.showDecorations ? `${mean(this.decoCost).toFixed(2)}ms` : 'off';
        const frozen = performance.now() < this.hintHoverUntil;
        const h = this.showHints
            ? `${this.provideRate.toFixed(0)}/${this.hintFps}Hz ${mean(this.hintCost).toFixed(2)}ms` +
              (frozen ? ' $(lock)' : '')
            : 'off';
        this.status.text = `$(pulse) deco ${d} · hints ${h}`;
        this.status.tooltip = new vscode.MarkdownString([
            '**Both renderers on the same cells.**',
            '',
            `· decorations: ${this.showDecorations ? 'on' : 'off'} · build ${mean(this.decoCost).toFixed(2)} ms/frame`,
            `· hints: ${this.showHints ? 'on' : 'off'} · build ${mean(this.hintCost).toFixed(2)} ms`,
            `· \`provideInlayHints\` called **${this.provideRate.toFixed(1)}/s**` +
            ` (asking for ${this.hintFps}/s; decorations run at ${this.fireRate.toFixed(0)}/s)`,
            `· hint refresh ${frozen ? '**frozen** (pointer is on a hint)' : 'running'}`,
            `· lazy resolutions: ${this.resolveCount}`,
            '',
            `last action: _${this.lastAction}_`,
            '',
            'Hints are refreshed only a few times a second ON PURPOSE. Firing the',
            'change event at frame rate rebuilds every hint each frame: the labels',
            'flash, and the hint under the pointer is destroyed mid-click so its',
            'command never fires. Refresh also pauses entirely while you hover one.',
            '',
            'Click for the menu.',
        ].join('\n'));
    }
}
