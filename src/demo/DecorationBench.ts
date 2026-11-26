// Performance harness for in-editor live decorations.
//
// TEMPORARY — companion to DecorationZoo.ts; same deletion story.
//
// Activates for a document containing `@decoration-bench`. Each tagged line
// becomes one "cell" of a 20-cell bank. A status-bar readout and the
// `supercollider.bench.report` command give timings.
//
// Measures the two strategies that matter:
//   PER-TYPE  — one TextEditorDecorationType per cell, disposed+recreated each
//               frame (what you must do when `after.contentIconPath` differs
//               per cell, since contentIconPath is NOT in DecorationInstanceRenderOptions
//               ... except it is, via renderOptions.after — see BATCHED).
//   BATCHED   — ONE decoration type, 20 DecorationOptions each carrying
//               `renderOptions.after`. No type churn at all.

import * as vscode from 'vscode';
import { performance } from 'perf_hooks';

const MARKER = '@decoration-bench';
const CMD = 'supercollider.bench';

export type BenchMode =
    | 'off'
    | 'text'          // 20 text-block meters
    | 'textBatched'   // same, one decoration type
    | 'svgWave'       // 20 SVG level-history sparklines (20 steps)
    | 'svgWaveBatched'
    | 'unicode'       // 20 single-character meters
    | 'unicodeBatched'
    | 'inlay'         // 20 inlay hints (text only — labels cannot hold images)
    | 'all';

function isBenchDoc(doc: vscode.TextDocument | undefined): boolean {
    if (!doc) return false;
    const head = doc.getText(new vscode.Range(0, 0, Math.min(40, doc.lineCount), 0));
    return head.includes(MARKER);
}

interface Cell { line: number; range: vscode.Range; }

function findCells(doc: vscode.TextDocument, tag: string): Cell[] {
    const out: Cell[] = [];
    const re = new RegExp(`//<${tag}>\\s*$`);
    for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text;
        const m = re.exec(text);
        if (!m) continue;
        const code = text.slice(0, m.index);
        const start = code.length - code.trimStart().length;
        const end = Math.max(code.trimEnd().length, start + 1);
        out.push({ line: i, range: new vscode.Range(i, start, i, end) });
    }
    return out;
}

// Find `trace()` / `poll()` style call sites and return the range BETWEEN the
// parens — for the "render inside the parens" question.
function findInsideParens(doc: vscode.TextDocument, fnNames: string[]): Cell[] {
    const out: Cell[] = [];
    const re = new RegExp(`\\b(${fnNames.join('|')})\\(\\s*\\)`, 'g');
    for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
            // Position of the empty slot between ( and )
            const open = m.index + m[1].length + 1;
            const close = m.index + m[0].length - 1;
            out.push({ line: i, range: new vscode.Range(i, open, i, close) });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Renderers for the four meter styles
// ---------------------------------------------------------------------------

const BLOCKS = ['', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

// A single-character meter. Three viable approaches:
//  (a) one of the 8 vertical eighth-blocks — true 1-char, 8 levels
//  (b) a braille cell — 1 char, 4 rows x 2 cols of dots = finer
//  (c) one char scaled/clipped with CSS via textDecoration
function unicodeMeter(v: number): string {
    return BLOCKS[Math.round(Math.max(0, Math.min(1, v)) * 8)] || '▁';
}

// Braille gives a 1-character bar with 4 vertical steps per column, and
// U+2800 + bitmask addresses the 8 dots individually.
// dot bits: col0 = 1,2,4,64  col1 = 8,16,32,128 (top->bottom)
const BRAILLE_COL = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];
function brailleMeter(v: number): string {
    const level = Math.round(Math.max(0, Math.min(1, v)) * 4);
    let mask = 0;
    for (let c = 0; c < 2; c++)
        for (let r = 0; r < level; r++)
            mask |= BRAILLE_COL[c][3 - r]; // fill from the bottom
    return String.fromCharCode(0x2800 + mask);
}

function textMeter(v: number, n = 10): string {
    const f = Math.round(Math.max(0, Math.min(1, v)) * n);
    return '█'.repeat(f) + '░'.repeat(n - f);
}

// A 20-step level-history sparkline as SVG.
function waveSvg(history: number[], w = 60, h = 13): string {
    const n = history.length;
    const bw = w / n;
    let bars = '';
    for (let i = 0; i < n; i++) {
        const v = Math.max(0.02, Math.min(1, history[i]));
        const bh = v * (h - 2);
        bars += `<rect x="${(i * bw).toFixed(2)}" y="${(h - 1 - bh).toFixed(2)}" ` +
            `width="${(bw * 0.72).toFixed(2)}" height="${bh.toFixed(2)}" fill="#4ec9b0"/>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${bars}</svg>`;
}

function svgUri(svg: string): vscode.Uri {
    return vscode.Uri.parse('data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'));
}

// ---------------------------------------------------------------------------
// A small rolling-stats accumulator
// ---------------------------------------------------------------------------

class Stat {
    private samples: number[] = [];
    push(ms: number) {
        this.samples.push(ms);
        if (this.samples.length > 240) this.samples.shift();
    }
    get n() { return this.samples.length; }
    get mean() { return this.samples.length ? this.samples.reduce((a, b) => a + b, 0) / this.samples.length : 0; }
    get max() { return this.samples.length ? Math.max(...this.samples) : 0; }
    pct(p: number) {
        if (!this.samples.length) return 0;
        const s = [...this.samples].sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.floor(s.length * p))];
    }
    reset() { this.samples = []; }
}

// ---------------------------------------------------------------------------

export function activateDecorationBench(context: vscode.ExtensionContext): vscode.Disposable {
    return new DecorationBench();
}

class DecorationBench implements vscode.Disposable {
    private outer: vscode.Disposable[] = [];
    private timer: NodeJS.Timeout | undefined;
    private tick = 0;
    private fps = 25;

    private mode: BenchMode = 'all';
    private status: vscode.StatusBarItem;

    // Per-mode timing of just OUR work (building strings/SVG + setDecorations).
    private stats = new Map<string, Stat>();
    // Wall-clock gap between timer firings — reveals whether the RENDERER is
    // falling behind, which our own synchronous timing cannot show.
    private frameGap = new Stat();
    private lastFrame = 0;

    // Per-type strategy needs its decoration types kept so we can dispose them.
    private perTypeCache = new Map<string, vscode.TextEditorDecorationType[]>();
    // Batched strategy needs exactly one type per mode, created once.
    private batchedTypes = new Map<string, vscode.TextEditorDecorationType>();

    private histories = new Map<string, number[][]>();
    private inlayEmitter = new vscode.EventEmitter<void>();

    constructor() {
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
        this.status.command = `${CMD}.pickMode`;
        this.outer.push(this.status, this.inlayEmitter);

        this.registerCommands();

        this.outer.push(vscode.languages.registerInlayHintsProvider(
            { language: 'supercollider' }, {
            onDidChangeInlayHints: this.inlayEmitter.event,
            provideInlayHints: (doc) => this.provideInlays(doc),
        }));

        this.outer.push(
            vscode.window.onDidChangeActiveTextEditor(() => this.sync()),
            vscode.workspace.onDidChangeTextDocument(() => this.sync()),
        );

        this.sync();
    }

    dispose() {
        this.stop();
        this.outer.forEach(d => d.dispose());
    }

    private stat(key: string): Stat {
        let s = this.stats.get(key);
        if (!s) { s = new Stat(); this.stats.set(key, s); }
        return s;
    }

    private registerCommands() {
        const reg = (n: string, f: (...a: any[]) => any) =>
            this.outer.push(vscode.commands.registerCommand(`${CMD}.${n}`, f));

        reg('pickMode', async () => {
            const modes: BenchMode[] = ['all', 'text', 'textBatched', 'svgWave',
                'svgWaveBatched', 'unicode', 'unicodeBatched', 'inlay', 'off'];
            const pick = await vscode.window.showQuickPick(
                modes.map(m => ({ label: m, description: m === this.mode ? 'current' : '' })),
                { title: 'Decoration bench: which bank to animate' });
            if (pick) {
                this.mode = pick.label as BenchMode;
                this.clearAll();
                this.resetStats();
                this.sync();
            }
        });

        reg('setFps', async () => {
            const pick = await vscode.window.showQuickPick(
                ['5', '10', '15', '20', '25', '30', '60'],
                { title: 'Target frames per second' });
            if (pick) { this.fps = +pick; this.resetStats(); this.restart(); }
        });

        reg('report', () => this.report());
        reg('resetStats', () => { this.resetStats(); vscode.window.setStatusBarMessage('bench stats reset', 1500); });
    }

    private resetStats() {
        this.stats.forEach(s => s.reset());
        this.frameGap.reset();
        this.lastFrame = 0;
    }

    private report() {
        const lines: string[] = [
            '# Decoration performance report',
            '',
            `mode: **${this.mode}**   target: **${this.fps} fps** (${(1000 / this.fps).toFixed(1)} ms budget)`,
            '',
            '## Our own synchronous cost per frame',
            '',
            '| bank | n | mean ms | p50 | p95 | max |',
            '|---|---|---|---|---|---|',
        ];
        const keys = [...this.stats.keys()].sort();
        for (const k of keys) {
            const s = this.stat(k);
            if (!s.n) continue;
            lines.push(`| \`${k}\` | ${s.n} | ${s.mean.toFixed(2)} | ` +
                `${s.pct(0.5).toFixed(2)} | ${s.pct(0.95).toFixed(2)} | ${s.max.toFixed(2)} |`);
        }
        lines.push('', '## Actual frame interval (reveals renderer backpressure)', '');
        lines.push(`target ${(1000 / this.fps).toFixed(1)} ms · ` +
            `mean ${this.frameGap.mean.toFixed(1)} ms · ` +
            `p95 ${this.frameGap.pct(0.95).toFixed(1)} ms · ` +
            `max ${this.frameGap.max.toFixed(1)} ms`);
        lines.push('',
            'If `mean` here tracks the target, the renderer is keeping up. If it',
            'drifts above while our own cost stays low, the cost is in VS Code\'s',
            'layout/paint, not in the extension host — watch the editor for jitter.');
        lines.push('', '## Notes', '',
            '- `*Batched` uses ONE decoration type with per-range `renderOptions`.',
            '  No type churn. Compare against the non-batched row.',
            '- Inlay hint labels are `string` only — **no images possible**.',
            '- Timings exclude paint: `setDecorations` is async internally.');

        const md = lines.join('\n');
        vscode.workspace.openTextDocument({ content: md, language: 'markdown' })
            .then(d => vscode.window.showTextDocument(d, vscode.ViewColumn.Beside));
    }

    private sync() {
        const ed = vscode.window.activeTextEditor;
        if (ed && isBenchDoc(ed.document) && this.mode !== 'off') {
            this.start();
            this.status.show();
        } else {
            this.stop();
            this.status.hide();
        }
    }

    private restart() { this.stop(); this.sync(); }

    private start() {
        if (this.timer) return;
        this.timer = setInterval(() => this.frame(), Math.round(1000 / this.fps));
    }

    private stop() {
        if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    }

    private clearAll() {
        this.perTypeCache.forEach(list => list.forEach(t => t.dispose()));
        this.perTypeCache.clear();
        this.batchedTypes.forEach(t => t.dispose());
        this.batchedTypes.clear();
    }

    // -----------------------------------------------------------------------

    private history(key: string, cells: number, steps = 20): number[][] {
        let h = this.histories.get(key);
        if (!h || h.length !== cells) {
            h = Array.from({ length: cells }, () => new Array(steps).fill(0));
            this.histories.set(key, h);
        }
        return h;
    }

    // A plausible level signal per cell, so the banks aren't all identical.
    private level(i: number): number {
        const t = this.tick;
        return Math.abs(Math.sin(t / (9 + i * 0.7) + i)) *
            (0.55 + 0.45 * Math.sin(t / (31 + i)));
    }

    private frame() {
        const now = performance.now();
        if (this.lastFrame) this.frameGap.push(now - this.lastFrame);
        this.lastFrame = now;

        this.tick++;
        const ed = vscode.window.activeTextEditor;
        if (!ed || !isBenchDoc(ed.document)) return;

        const m = this.mode;
        const want = (x: BenchMode) => m === 'all' || m === x;

        if (want('text')) this.benchText(ed, false);
        if (want('textBatched')) this.benchText(ed, true);
        if (want('svgWave')) this.benchSvgWave(ed, false);
        if (want('svgWaveBatched')) this.benchSvgWave(ed, true);
        if (want('unicode')) this.benchUnicode(ed, false);
        if (want('unicodeBatched')) this.benchUnicode(ed, true);
        if (want('inlay') && this.tick % 2 === 0) {
            const t0 = performance.now();
            this.inlayEmitter.fire();
            this.stat('inlay(fire)').push(performance.now() - t0);
        }

        // The "inside the parens" demo always runs — it is cheap and it is the
        // thing you actually asked to see.
        this.benchInsideParens(ed);

        this.updateStatus();
    }

    private updateStatus() {
        const total = [...this.stats.values()].reduce((a, s) => a + s.mean, 0);
        this.status.text = `$(dashboard) bench ${this.mode} ` +
            `${total.toFixed(1)}ms/f · gap ${this.frameGap.mean.toFixed(0)}ms`;
        this.status.tooltip = new vscode.MarkdownString(
            `Click to change bank.\n\n` +
            `Our cost **${total.toFixed(2)} ms**/frame · ` +
            `frame gap mean **${this.frameGap.mean.toFixed(1)} ms** ` +
            `(target ${(1000 / this.fps).toFixed(1)})\n\n` +
            `\`${CMD}.report\` for the full table.`);
    }

    // --- bank: text block meters -------------------------------------------

    private benchText(ed: vscode.TextEditor, batched: boolean) {
        const key = batched ? 'text(batched)' : 'text(perType)';
        const cells = findCells(ed.document, batched ? 'textB' : 'text');
        if (!cells.length) return;
        const t0 = performance.now();

        if (batched) {
            const type = this.batched(key, {});
            const opts: vscode.DecorationOptions[] = cells.map((c, i) => {
                const v = this.level(i);
                return {
                    range: c.range,
                    renderOptions: {
                        after: {
                            contentText: `  ${textMeter(v)} ${(v * 100).toFixed(0).padStart(3)}%`,
                            color: `hsl(${(120 - v * 120).toFixed(0)} 75% 60%)`,
                        }
                    }
                };
            });
            ed.setDecorations(type, opts);
        } else {
            const types = this.recycle(key, cells.length, i => {
                const v = this.level(i);
                return {
                    after: {
                        contentText: `  ${textMeter(v)} ${(v * 100).toFixed(0).padStart(3)}%`,
                        color: `hsl(${(120 - v * 120).toFixed(0)} 75% 60%)`,
                    }
                };
            });
            types.forEach((t, i) => ed.setDecorations(t, [cells[i].range]));
        }
        this.stat(key).push(performance.now() - t0);
    }

    // --- bank: SVG level-history sparklines ---------------------------------

    private benchSvgWave(ed: vscode.TextEditor, batched: boolean) {
        const key = batched ? 'svgWave(batched)' : 'svgWave(perType)';
        const cells = findCells(ed.document, batched ? 'waveB' : 'wave');
        if (!cells.length) return;
        const t0 = performance.now();

        const hist = this.history(key, cells.length, 20);
        for (let i = 0; i < cells.length; i++) {
            hist[i].push(this.level(i));
            if (hist[i].length > 20) hist[i].shift();
        }

        if (batched) {
            const type = this.batched(key, {});
            const opts: vscode.DecorationOptions[] = cells.map((c, i) => ({
                range: c.range,
                renderOptions: {
                    after: {
                        contentIconPath: svgUri(waveSvg(hist[i])),
                        margin: '0 0 -2px 8px',
                    }
                }
            }));
            ed.setDecorations(type, opts);
        } else {
            const types = this.recycle(key, cells.length, i => ({
                after: {
                    contentIconPath: svgUri(waveSvg(hist[i])),
                    margin: '0 0 -2px 8px',
                }
            }));
            types.forEach((t, i) => ed.setDecorations(t, [cells[i].range]));
        }
        this.stat(key).push(performance.now() - t0);
    }

    // --- bank: single-character unicode meters ------------------------------

    private benchUnicode(ed: vscode.TextEditor, batched: boolean) {
        const key = batched ? 'unicode(batched)' : 'unicode(perType)';
        const cells = findCells(ed.document, batched ? 'uniB' : 'uni');
        if (!cells.length) return;
        const t0 = performance.now();

        const render = (i: number) => {
            const v = this.level(i);
            // Alternate the three single-char techniques down the bank so you
            // can see all of them at once.
            const style = i % 3;
            let ch: string, extra: string;
            if (style === 0) {
                ch = unicodeMeter(v);              // eighth-blocks, 8 levels
                extra = '';
            } else if (style === 1) {
                ch = brailleMeter(v);              // braille cell, 4 levels x 2 col
                extra = '';
            } else {
                // One full block, CLIPPED by CSS to an arbitrary fraction —
                // continuous rather than quantised, via the textDecoration hatch.
                ch = '█';
                extra = `none; display:inline-block; ` +
                    `clip-path: inset(${((1 - v) * 100).toFixed(1)}% 0 0 0);`;
            }
            const o: vscode.ThemableDecorationAttachmentRenderOptions = {
                contentText: ` ${ch}`,
                color: `hsl(${(120 - v * 120).toFixed(0)} 80% 60%)`,
            };
            if (extra) (o as any).textDecoration = extra;
            return { after: o };
        };

        if (batched) {
            const type = this.batched(key, {});
            ed.setDecorations(type, cells.map((c, i) => ({
                range: c.range,
                renderOptions: render(i),
            })));
        } else {
            const types = this.recycle(key, cells.length, render);
            types.forEach((t, i) => ed.setDecorations(t, [cells[i].range]));
        }
        this.stat(key).push(performance.now() - t0);
    }

    // --- the ask: render INSIDE the parens of trace() / poll() --------------

    private benchInsideParens(ed: vscode.TextEditor) {
        const key = 'insideParens';
        const cells = findInsideParens(ed.document, ['trace', 'poll', 'scope']);
        if (!cells.length) return;
        const t0 = performance.now();

        const hist = this.history(key, cells.length, 20);
        for (let i = 0; i < cells.length; i++) {
            hist[i].push(this.level(i));
            if (hist[i].length > 20) hist[i].shift();
        }

        // ONE type, per-range renderOptions. The decoration sits on the ZERO-WIDTH
        // range between ( and ), so `before` renders inside the parens and the
        // surrounding source text is untouched.
        const type = this.batched(key, {});
        ed.setDecorations(type, cells.map((c, i) => {
            const v = this.level(i);
            const style = i % 3;
            const after: vscode.ThemableDecorationAttachmentRenderOptions =
                style === 0 ? {
                    contentText: `${(v).toFixed(3)}`,
                    color: '#4ec9b0', fontWeight: 'bold',
                } : style === 1 ? {
                    contentText: `${textMeter(v, 8)}`,
                    color: `hsl(${(120 - v * 120).toFixed(0)} 75% 60%)`,
                } : {
                    contentIconPath: svgUri(waveSvg(hist[i], 52, 11)),
                    margin: '0 0 -2px 0',
                };
            return {
                range: c.range,
                renderOptions: { after },
            };
        }));
        this.stat(key).push(performance.now() - t0);
    }

    // --- inlay hints: text only --------------------------------------------

    private provideInlays(doc: vscode.TextDocument): vscode.InlayHint[] {
        if (!isBenchDoc(doc)) return [];
        if (this.mode !== 'all' && this.mode !== 'inlay') return [];
        const cells = findCells(doc, 'inlay');
        const hist = this.history('inlay', cells.length, 20);

        return cells.map((c, i) => {
            const v = this.level(i);
            hist[i].push(v);
            if (hist[i].length > 20) hist[i].shift();

            // An inlay label is a STRING. No images. So the richest thing
            // available is a unicode sparkline built from the eighth-blocks.
            const spark = hist[i].map(x => BLOCKS[Math.max(1, Math.round(x * 8))]).join('');
            const h = new vscode.InlayHint(
                c.range.end,
                `${spark} ${(v * 100).toFixed(0)}%`,
                vscode.InlayHintKind.Parameter);
            h.paddingLeft = true;
            h.tooltip = new vscode.MarkdownString(
                '`InlayHint.label` is `string | InlayHintLabelPart[]`, and ' +
                '`InlayHintLabelPart.value` is a plain `string`.\n\n' +
                '**No image is possible here** — no `contentIconPath`, and the ' +
                'label is not markdown. Unicode glyphs are the ceiling.\n\n' +
                'The tooltip *is* markdown, so an SVG can live here — but only ' +
                'on hover, and frozen once shown.');
            return h;
        });
    }

    // --- strategy helpers ---------------------------------------------------

    // PER-TYPE: dispose last frame's types and build fresh ones. This is the
    // naive approach and the one to beat.
    private recycle(
        key: string, n: number,
        make: (i: number) => vscode.DecorationRenderOptions
    ): vscode.TextEditorDecorationType[] {
        const old = this.perTypeCache.get(key);
        if (old) old.forEach(t => t.dispose());
        const fresh: vscode.TextEditorDecorationType[] = [];
        for (let i = 0; i < n; i++)
            fresh.push(vscode.window.createTextEditorDecorationType(make(i)));
        this.perTypeCache.set(key, fresh);
        return fresh;
    }

    // BATCHED: one stable type, reused forever.
    private batched(key: string, base: vscode.DecorationRenderOptions) {
        let t = this.batchedTypes.get(key);
        if (!t) {
            t = vscode.window.createTextEditorDecorationType(base);
            this.batchedTypes.set(key, t);
        }
        return t;
    }
}
