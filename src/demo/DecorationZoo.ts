// A-Z demo of VS Code's in-editor decoration / annotation surfaces.
//
// TEMPORARY — this whole directory is meant to be deleted. It touches no core
// code; activation is a single `activateDecorationZoo(context)` call in
// extension.ts, and everything it registers is disposed when the sentinel
// document closes.
//
// Activates ONLY for a document whose first 40 lines contain the marker
// `@decoration-zoo`. Open `demo/decoration-zoo.scd` to see it.

import * as vscode from 'vscode';

const MARKER = '@decoration-zoo';
const CMD_PREFIX = 'supercollider.zoo';

function isZooDoc(doc: vscode.TextDocument | undefined): boolean {
    if (!doc) return false;
    const head = doc.getText(new vscode.Range(0, 0, Math.min(40, doc.lineCount), 0));
    return head.includes(MARKER);
}

// ---------------------------------------------------------------------------
// Tagging: the demo doc marks ranges with `//<id>` trailing comments, so each
// section can find its own target range without hardcoded line numbers.
// ---------------------------------------------------------------------------

interface Tagged { id: string; range: vscode.Range; line: number; lineRange: vscode.Range; }

function findTags(doc: vscode.TextDocument): Map<string, Tagged> {
    const out = new Map<string, Tagged>();
    for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text;
        const m = /\/\/<([A-Za-z0-9_-]+)>\s*$/.exec(text);
        if (!m) continue;
        const id = m[1];
        // The tagged range is the code before the marker comment, trimmed.
        const codeEnd = m.index;
        const code = text.slice(0, codeEnd);
        const start = code.length - code.trimStart().length;
        const end = code.trimEnd().length;
        out.set(id, {
            id,
            range: new vscode.Range(i, start, i, Math.max(end, start + 1)),
            line: i,
            lineRange: new vscode.Range(i, 0, i, text.length),
        });
    }
    return out;
}

// ---------------------------------------------------------------------------
// SVG helper — data: URIs are accepted by gutterIconPath and contentIconPath,
// which is the only route to arbitrary graphics inside the editor text flow.
// ---------------------------------------------------------------------------

function svgUri(svg: string): vscode.Uri {
    return vscode.Uri.parse('data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'));
}

function meterSvg(level: number, w = 48, h = 12): string {
    const filled = Math.max(0, Math.min(1, level)) * (w - 2);
    const hue = 120 - Math.min(1, level) * 120;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
        <rect x="0" y="0" width="${w}" height="${h}" rx="2" fill="#0003" stroke="#8886" stroke-width="1"/>
        <rect x="1" y="1" width="${filled.toFixed(1)}" height="${h - 2}" rx="1" fill="hsl(${hue} 80% 55%)"/>
    </svg>`;
}

function scopeSvg(phase: number, w = 72, h = 14): string {
    const pts: string[] = [];
    for (let i = 0; i <= w; i += 2) {
        const t = i / w;
        const y = h / 2 + Math.sin(t * Math.PI * 4 + phase) * Math.sin(t * Math.PI) * (h / 2 - 1.5);
        pts.push(`${i},${y.toFixed(1)}`);
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
        <polyline points="${pts.join(' ')}" fill="none" stroke="#4ec9b0" stroke-width="1.2"/>
    </svg>`;
}

function envSvg(w = 64, h = 14): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
        <polyline points="0,${h - 1} ${w * 0.12},1 ${w * 0.35},${h * 0.45} ${w * 0.7},${h * 0.5} ${w},${h - 1}"
            fill="none" stroke="#dcdcaa" stroke-width="1.3"/>
    </svg>`;
}

function dotSvg(color: string, r = 5): string {
    const s = r * 2 + 2;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}">
        <circle cx="${r + 1}" cy="${r + 1}" r="${r}" fill="${color}"/>
    </svg>`;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function activateDecorationZoo(context: vscode.ExtensionContext): vscode.Disposable {
    const zoo = new DecorationZoo(context);
    return zoo;
}

class DecorationZoo implements vscode.Disposable {
    // Disposables that live for the whole extension session.
    private outer: vscode.Disposable[] = [];
    // Disposables recreated each time a zoo document becomes active.
    private live: vscode.Disposable[] = [];
    private decoTypes: vscode.TextEditorDecorationType[] = [];
    private timer: NodeJS.Timeout | undefined;
    private tick = 0;

    private diagnostics: vscode.DiagnosticCollection;
    private statusItem: vscode.StatusBarItem;

    // Mutable demo state, driven by the commands below.
    private counter = 0;
    private frozen = false;
    private toggles = new Map<string, boolean>();

    private inlayEmitter = new vscode.EventEmitter<void>();
    private lensEmitter = new vscode.EventEmitter<void>();

    constructor(private context: vscode.ExtensionContext) {
        this.diagnostics = vscode.languages.createDiagnosticCollection('decoration-zoo');
        this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
        this.outer.push(this.diagnostics, this.statusItem, this.inlayEmitter, this.lensEmitter);

        this.registerCommands();
        this.registerProviders();

        this.outer.push(
            vscode.window.onDidChangeActiveTextEditor(() => this.sync()),
            vscode.workspace.onDidChangeTextDocument(e => {
                if (e.document === vscode.window.activeTextEditor?.document) this.sync();
            }),
            vscode.window.onDidChangeTextEditorSelection(e => {
                if (isZooDoc(e.textEditor.document)) this.renderCursorDependent(e.textEditor);
            }),
        );

        this.sync();
    }

    dispose() {
        this.teardownLive();
        this.outer.forEach(d => d.dispose());
    }

    // -----------------------------------------------------------------------
    // Commands — targets for hover command-links, inlay hints and code lenses.
    // -----------------------------------------------------------------------

    private registerCommands() {
        const reg = (name: string, fn: (...a: any[]) => any) =>
            this.outer.push(vscode.commands.registerCommand(`${CMD_PREFIX}.${name}`, fn));

        reg('bump', () => {
            this.counter++;
            this.refreshAll();
            vscode.window.setStatusBarMessage(`$(rocket) zoo counter = ${this.counter}`, 1500);
        });

        reg('toggle', (id: string) => {
            this.toggles.set(id, !this.toggles.get(id));
            this.refreshAll();
        });

        reg('freeze', () => {
            this.frozen = !this.frozen;
            vscode.window.setStatusBarMessage(
                this.frozen ? '$(debug-pause) zoo animation paused' : '$(play) zoo animation running', 2000);
            this.refreshAll();
        });

        reg('pick', async () => {
            const choice = await vscode.window.showQuickPick(
                ['SinOsc', 'Saw', 'Pulse', 'PinkNoise'],
                { title: 'Hover command-link opened a real QuickPick' });
            if (choice) vscode.window.showInformationMessage(`You picked ${choice}`);
        });

        reg('panel', () => {
            const panel = vscode.window.createWebviewPanel(
                'zooPanel', 'Decoration Zoo — webview', vscode.ViewColumn.Beside,
                { enableScripts: true });
            panel.webview.html = `<!doctype html><meta charset="utf-8">
                <style>
                  body{font:13px var(--vscode-font-family);padding:16px;
                       color:var(--vscode-foreground)}
                  input{width:100%}
                  .bar{height:18px;background:var(--vscode-button-background);
                       border-radius:3px;transition:width .08s}
                </style>
                <h3>The escape hatch</h3>
                <p>Full HTML + JS + CSS animation. The only surface with real
                   interactive widgets — but it cannot be anchored inline in the
                   editor text.</p>
                <input type="range" min="0" max="100" value="40" id="s">
                <div class="bar" id="b" style="width:40%"></div>
                <script>
                  const s=document.getElementById('s'), b=document.getElementById('b');
                  s.oninput = () => b.style.width = s.value + '%';
                </script>`;
        });

        reg('goto', (line: number) => {
            const ed = vscode.window.activeTextEditor;
            if (!ed) return;
            const pos = new vscode.Position(line, 0);
            ed.selection = new vscode.Selection(pos, pos);
            ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        });
    }

    private refreshAll() {
        this.inlayEmitter.fire();
        this.lensEmitter.fire();
        const ed = vscode.window.activeTextEditor;
        if (ed && isZooDoc(ed.document)) this.render(ed);
    }

    // -----------------------------------------------------------------------
    // Providers — registered once, but they bail out on non-zoo documents.
    // -----------------------------------------------------------------------

    private registerProviders() {
        const sel: vscode.DocumentSelector = { language: 'supercollider' };

        // --- HOVER: markdown, images, command links, codicons -------------
        this.outer.push(vscode.languages.registerHoverProvider(sel, {
            provideHover: (doc, pos) => {
                if (!isZooDoc(doc)) return;
                const tags = findTags(doc);
                for (const t of tags.values()) {
                    if (!t.range.contains(pos)) continue;
                    if (t.id === 'hover') return new vscode.Hover(this.richHover(), t.range);
                    if (t.id === 'hoverImg') return new vscode.Hover(this.imageHover(), t.range);
                    if (t.id === 'hoverLive')
                        return new vscode.Hover(this.liveHover(), t.range);
                }
                return;
            }
        }));

        // --- INLAY HINTS: inline, themed, CLICKABLE -----------------------
        this.outer.push(vscode.languages.registerInlayHintsProvider(sel, {
            onDidChangeInlayHints: this.inlayEmitter.event,
            provideInlayHints: (doc) => {
                if (!isZooDoc(doc)) return [];
                const tags = findTags(doc);
                const hints: vscode.InlayHint[] = [];

                const plain = tags.get('inlayPlain');
                if (plain) {
                    hints.push(new vscode.InlayHint(
                        plain.range.end, `  rate: ar`, vscode.InlayHintKind.Type));
                }

                const click = tags.get('inlayClick');
                if (click) {
                    const on = this.toggles.get('inlayClick') ?? false;
                    const part = new vscode.InlayHintLabelPart(` ${on ? 'ar' : 'kr'} `);
                    part.tooltip = new vscode.MarkdownString(
                        '**InlayHintLabelPart** carries its own `tooltip`, `command` and `location`.\n\n' +
                        'Click to flip the rate — this is the only *inline* surface with a real click target.');
                    part.command = { title: 'toggle', command: `${CMD_PREFIX}.toggle`, arguments: ['inlayClick'] };
                    const h = new vscode.InlayHint(click.range.end, [part]);
                    h.paddingLeft = true;
                    hints.push(h);
                }

                const live = tags.get('inlayLive');
                if (live) {
                    const v = (Math.sin(this.tick / 8) * 0.5 + 0.5);
                    const h = new vscode.InlayHint(
                        live.range.end, ` ${(v * 100).toFixed(0)}%`, vscode.InlayHintKind.Parameter);
                    h.paddingLeft = true;
                    hints.push(h);
                }

                const jump = tags.get('inlayJump');
                if (jump) {
                    const part = new vscode.InlayHintLabelPart(' →definition');
                    part.location = new vscode.Location(doc.uri, new vscode.Position(0, 0));
                    part.tooltip = 'A label part with a `location`: ctrl/cmd-click jumps there.';
                    const h = new vscode.InlayHint(jump.range.end, [part]);
                    h.paddingLeft = true;
                    hints.push(h);
                }

                return hints;
            }
        }));

        // --- CODE LENS: a clickable line above the code -------------------
        this.outer.push(vscode.languages.registerCodeLensProvider(sel, {
            onDidChangeCodeLenses: this.lensEmitter.event,
            provideCodeLenses: (doc) => {
                if (!isZooDoc(doc)) return [];
                const t = findTags(doc).get('lens');
                if (!t) return [];
                return [
                    new vscode.CodeLens(t.range, {
                        title: `$(rocket) bump (${this.counter})`,
                        command: `${CMD_PREFIX}.bump`,
                    }),
                    new vscode.CodeLens(t.range, {
                        title: this.frozen ? '$(play) resume' : '$(debug-pause) pause',
                        command: `${CMD_PREFIX}.freeze`,
                    }),
                    new vscode.CodeLens(t.range, {
                        title: '$(window) open webview',
                        command: `${CMD_PREFIX}.panel`,
                    }),
                ];
            }
        }));

        // --- COLOR PROVIDER: the one native inline interactive widget -----
        this.outer.push(vscode.languages.registerColorProvider(sel, {
            provideDocumentColors: (doc) => {
                if (!isZooDoc(doc)) return [];
                const out: vscode.ColorInformation[] = [];
                for (let i = 0; i < doc.lineCount; i++) {
                    const re = /Color\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/g;
                    const text = doc.lineAt(i).text;
                    let m: RegExpExecArray | null;
                    while ((m = re.exec(text))) {
                        out.push(new vscode.ColorInformation(
                            new vscode.Range(i, m.index, i, m.index + m[0].length),
                            new vscode.Color(+m[1], +m[2], +m[3], 1)));
                    }
                }
                return out;
            },
            provideColorPresentations: (color) => {
                const f = (n: number) => n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '.0');
                return [new vscode.ColorPresentation(
                    `Color(${f(color.red)}, ${f(color.green)}, ${f(color.blue)})`)];
            }
        }));

        // --- DOCUMENT HIGHLIGHTS: occurrences of the token at the cursor --
        this.outer.push(vscode.languages.registerDocumentHighlightProvider(sel, {
            provideDocumentHighlights: (doc, pos) => {
                if (!isZooDoc(doc)) return [];
                const wr = doc.getWordRangeAtPosition(pos);
                if (!wr) return [];
                const word = doc.getText(wr);
                if (word.length < 3) return [];
                const out: vscode.DocumentHighlight[] = [];
                for (let i = 0; i < doc.lineCount; i++) {
                    const text = doc.lineAt(i).text;
                    let idx = text.indexOf(word);
                    while (idx >= 0) {
                        out.push(new vscode.DocumentHighlight(
                            new vscode.Range(i, idx, i, idx + word.length),
                            vscode.DocumentHighlightKind.Text));
                        idx = text.indexOf(word, idx + 1);
                    }
                }
                return out;
            }
        }));
    }

    // -----------------------------------------------------------------------
    // Hover content variants
    // -----------------------------------------------------------------------

    private richHover(): vscode.MarkdownString {
        const md = new vscode.MarkdownString(undefined, true); // supportThemeIcons
        md.isTrusted = true;
        md.supportHtml = true;
        md.appendMarkdown([
            '### $(symbol-method) Hover: everything markdown can do',
            '',
            'Tables, code blocks, codicons, command links, a little HTML:',
            '',
            '| control | default | range |',
            '|---|---|---|',
            '| `freq` | 440 | 20 – 20000 |',
            '| `amp` | 0.1 | 0 – 1 |',
            '',
            '```supercollider',
            '{ SinOsc.ar(440) * 0.1 }.play;',
            '```',
            '',
            'Inline HTML swatch: <span style="background-color:#4ec9b0;">&nbsp;&nbsp;&nbsp;</span> ' +
            '<span style="background-color:#ce9178;">&nbsp;&nbsp;&nbsp;</span>',
            '',
            '---',
            '',
            '**Command links** make the hover a launcher:',
            '',
            `[$(rocket) bump counter](command:${CMD_PREFIX}.bump)`,
            ` &nbsp; [$(list-selection) quick pick](command:${CMD_PREFIX}.pick)`,
            ` &nbsp; [$(window) webview](command:${CMD_PREFIX}.panel)`,
            '',
            `_counter is currently **${this.counter}** — re-hover to see it change;`,
            ' the markdown itself cannot update while open._',
        ].join('\n'));
        return md;
    }

    private imageHover(): vscode.MarkdownString {
        const md = new vscode.MarkdownString(undefined, true);
        md.isTrusted = true;
        md.supportHtml = true;
        const env = svgUri(envSvg(220, 60));
        const scope = svgUri(scopeSvg(0, 220, 48));
        md.appendMarkdown([
            '### $(graph) Generated graphics in a hover',
            '',
            'A `data:` URI image — so any SVG you can generate, you can show.',
            '',
            `![envelope](${env.toString()})`,
            '',
            `![scope](${scope.toString()})`,
            '',
            '_Rendered once, at hover time. There is no way to animate it in place._',
        ].join('\n'));
        return md;
    }

    private liveHover(): vscode.MarkdownString {
        const md = new vscode.MarkdownString(undefined, true);
        md.isTrusted = true;
        md.appendMarkdown([
            '### $(watch) The hover freshness limit',
            '',
            `Captured at tick **${this.tick}**, counter **${this.counter}**.`,
            '',
            'Each *new* hover recomputes this, and `provideHover` may be async',
            '(query sclang, then render). But once the tooltip is on screen its',
            'markdown is immutable — no timer, no push, no re-render.',
            '',
            'For a value that must move while you watch it, use a **decoration**',
            '(see the `after:` attachments below) or an **inlay hint**.',
        ].join('\n'));
        return md;
    }

    // -----------------------------------------------------------------------
    // Lifecycle: build/teardown the per-document decorations
    // -----------------------------------------------------------------------

    private sync() {
        const ed = vscode.window.activeTextEditor;
        if (ed && isZooDoc(ed.document)) {
            if (this.live.length === 0) this.setupLive();
            this.render(ed);
            this.statusItem.show();
        } else {
            if (this.live.length > 0) this.teardownLive();
            this.statusItem.hide();
        }
    }

    private setupLive() {
        this.timer = setInterval(() => {
            if (this.frozen) return;
            this.tick++;
            const ed = vscode.window.activeTextEditor;
            if (ed && isZooDoc(ed.document)) this.renderAnimated(ed);
            if (this.tick % 6 === 0) this.inlayEmitter.fire();
        }, 80);
        this.live.push(new vscode.Disposable(() => {
            if (this.timer) clearInterval(this.timer);
            this.timer = undefined;
        }));
    }

    private teardownLive() {
        this.live.forEach(d => d.dispose());
        this.live = [];
        this.decoTypes.forEach(t => t.dispose());
        this.decoTypes = [];
        this.diagnostics.clear();
    }

    private deco(options: vscode.DecorationRenderOptions): vscode.TextEditorDecorationType {
        const t = vscode.window.createTextEditorDecorationType(options);
        this.decoTypes.push(t);
        return t;
    }

    // Animated types are kept across frames so we can re-point them rather
    // than churning decoration types (which flickers).
    private animated = new Map<string, vscode.TextEditorDecorationType>();

    private animatedDeco(key: string, options: vscode.DecorationRenderOptions) {
        this.animated.get(key)?.dispose();
        const t = vscode.window.createTextEditorDecorationType(options);
        this.animated.set(key, t);
        return t;
    }

    // -----------------------------------------------------------------------
    // The static decoration catalogue
    // -----------------------------------------------------------------------

    private render(editor: vscode.TextEditor) {
        const doc = editor.document;
        const tags = findTags(doc);
        const at = (id: string) => { const t = tags.get(id); return t ? [t.range] : []; };
        const lineAt = (id: string) => { const t = tags.get(id); return t ? [t.lineRange] : []; };

        // --- A. background / foreground ---------------------------------
        editor.setDecorations(this.deco({
            backgroundColor: '#4ec9b033',
            borderRadius: '3px',
        }), at('bg'));

        editor.setDecorations(this.deco({
            color: '#ff8c6b',
            fontWeight: 'bold',
        }), at('fg'));

        editor.setDecorations(this.deco({
            opacity: '0.35',
            fontStyle: 'italic',
        }), at('dim'));

        // --- B. borders, outlines, underlines ---------------------------
        editor.setDecorations(this.deco({
            border: '1px solid #dcdcaa',
            borderRadius: '3px',
        }), at('border'));

        editor.setDecorations(this.deco({
            outline: '2px dotted #c586c0',
            outlineOffset: '2px',
        } as vscode.DecorationRenderOptions), at('outline'));

        editor.setDecorations(this.deco({
            // Only bottom border: the classic "squiggle-free underline".
            borderWidth: '0 0 2px 0',
            borderStyle: 'solid',
            borderColor: '#569cd6',
        }), at('underline'));

        editor.setDecorations(this.deco({
            textDecoration: 'line-through wavy #f14c4c',
        }), at('strike'));

        // --- C. the textDecoration CSS escape hatch ---------------------
        // VS Code injects this string as raw CSS, so anything the renderer's
        // CSS supports is reachable — including keyframe animations, which
        // animate with NO timer on our side.
        // NOTE: an extension cannot inject a stylesheet, so `@keyframes` you
        // did not define are unavailable — but VS Code's own workbench
        // keyframes are in scope. Anything self-contained works outright.
        editor.setDecorations(this.deco({
            textDecoration: 'none; padding: 1px 4px; border-radius: 6px; ' +
                'background: #c586c033; box-shadow: inset 0 0 0 1px #c586c0, 0 1px 3px #0006; ' +
                'text-shadow: 0 0 6px #c586c0aa;',
        }), at('css'));

        editor.setDecorations(this.deco({
            // Properties with no dedicated field at all: transform, filter, clip.
            textDecoration: 'none; display: inline-block; transform: rotate(-2deg) scale(1.08); ' +
                'filter: hue-rotate(40deg) saturate(1.6);',
        }), at('transform'));

        editor.setDecorations(this.deco({
            textDecoration: 'none; background: linear-gradient(90deg,#4ec9b055,#c586c055); ' +
                'border-radius: 3px; box-shadow: 0 0 0 1px #8884;',
        }), at('gradient'));

        // --- D. before / after attachments ------------------------------
        editor.setDecorations(this.deco({
            after: {
                contentText: '  ← after: contentText',
                color: '#6a9955',
                fontStyle: 'italic',
            }
        }), at('after'));

        editor.setDecorations(this.deco({
            before: {
                contentText: '▶ ',
                color: '#4ec9b0',
                fontWeight: 'bold',
            }
        }), at('before'));

        editor.setDecorations(this.deco({
            after: {
                contentText: ' 0.5 ',
                color: '#1e1e1e',
                backgroundColor: '#dcdcaa',
                margin: '0 0 0 6px',
                border: '1px solid #0004',
                fontWeight: 'bold',
            }
        }), at('badge'));

        // --- E. graphics in the text flow via contentIconPath -----------
        editor.setDecorations(this.deco({
            after: {
                contentIconPath: svgUri(envSvg()),
                margin: '0 0 -3px 8px',
            }
        }), at('svgEnv'));

        // --- F. gutter icons ---------------------------------------------
        editor.setDecorations(this.deco({
            gutterIconPath: svgUri(dotSvg('#4ec9b0')),
            gutterIconSize: 'contain',
        }), lineAt('gutter'));

        editor.setDecorations(this.deco({
            gutterIconPath: new vscode.ThemeIcon('debug-breakpoint') as any,
            gutterIconSize: 'contain',
        }), lineAt('gutterIcon'));

        // --- G. whole-line + overview ruler ------------------------------
        editor.setDecorations(this.deco({
            isWholeLine: true,
            backgroundColor: '#c586c01a',
            overviewRulerColor: '#c586c0',
            overviewRulerLane: vscode.OverviewRulerLane.Full,
        }), lineAt('wholeLine'));

        editor.setDecorations(this.deco({
            overviewRulerColor: '#f14c4c',
            overviewRulerLane: vscode.OverviewRulerLane.Right,
            backgroundColor: '#f14c4c22',
        }), at('ruler'));

        // --- H. light / dark variants ------------------------------------
        editor.setDecorations(this.deco({
            light: { backgroundColor: '#0000ff18', color: '#000080' },
            dark: { backgroundColor: '#ffff0018', color: '#ffe066' },
        }), at('theme'));

        // --- I. letterSpacing + cursor -----------------------------------
        editor.setDecorations(this.deco({
            letterSpacing: '3px',
            cursor: 'crosshair',
            color: '#9cdcfe',
        }), at('spacing'));

        // --- J. decoration-attached hover (markdown on a range) ----------
        const hoverDeco = this.deco({
            backgroundColor: '#569cd622',
            borderWidth: '0 0 1px 0',
            borderStyle: 'dashed',
            borderColor: '#569cd6',
        });
        const hd = tags.get('decoHover');
        if (hd) {
            const md = new vscode.MarkdownString(undefined, true);
            md.isTrusted = true;
            md.appendMarkdown([
                '**A decoration can carry its own `hoverMessage`.**',
                '',
                'This is how error-lens and git-blame style extensions attach',
                'detail to a range without registering a HoverProvider.',
                '',
                `[$(rocket) it takes command links too](command:${CMD_PREFIX}.bump)`,
            ].join('\n'));
            editor.setDecorations(hoverDeco, [{ range: hd.range, hoverMessage: md }]);
        }

        // --- K. diagnostics ---------------------------------------------
        const diags: vscode.Diagnostic[] = [];
        for (const [sev, id] of [
            [vscode.DiagnosticSeverity.Error, 'diagError'],
            [vscode.DiagnosticSeverity.Warning, 'diagWarn'],
            [vscode.DiagnosticSeverity.Information, 'diagInfo'],
            [vscode.DiagnosticSeverity.Hint, 'diagHint'],
        ] as [vscode.DiagnosticSeverity, string][]) {
            const t = tags.get(id);
            if (!t) continue;
            const d = new vscode.Diagnostic(t.range,
                `${vscode.DiagnosticSeverity[sev]}: diagnostics give you a squiggle, a Problems entry, ` +
                `an overview-ruler mark and a code-action anchor — all from one object.`, sev);
            d.source = 'decoration-zoo';
            diags.push(d);
        }
        this.diagnostics.set(doc.uri, diags);

        // --- L. status bar (tracks cursor, updates freely) ---------------
        this.renderCursorDependent(editor);

        // And the animated layer.
        this.renderAnimated(editor);
    }

    // -----------------------------------------------------------------------
    // The animated layer — re-set on every timer tick. This is the ONLY way
    // to get a value that moves while the user simply watches.
    // -----------------------------------------------------------------------

    private renderAnimated(editor: vscode.TextEditor) {
        const tags = findTags(editor.document);
        const t = this.tick;

        // M. a live numeric readout in an `after` attachment
        const num = tags.get('liveNumber');
        if (num) {
            const v = Math.sin(t / 10) * 0.5 + 0.5;
            editor.setDecorations(this.animatedDeco('liveNumber', {
                after: {
                    contentText: `  ${v.toFixed(3)}`,
                    color: '#4ec9b0',
                    fontWeight: 'bold',
                }
            }), [num.range]);
        }

        // N. a bar meter drawn as a regenerated SVG, 12.5 fps
        const meter = tags.get('liveMeter');
        if (meter) {
            const v = (Math.sin(t / 7) * 0.5 + 0.5) * (0.6 + 0.4 * Math.sin(t / 23));
            editor.setDecorations(this.animatedDeco('liveMeter', {
                after: {
                    contentIconPath: svgUri(meterSvg(v)),
                    margin: '0 0 -2px 8px',
                }
            }), [meter.range]);
        }

        // O. a scrolling scope trace
        const scope = tags.get('liveScope');
        if (scope) {
            editor.setDecorations(this.animatedDeco('liveScope', {
                after: {
                    contentIconPath: svgUri(scopeSvg(t / 3)),
                    margin: '0 0 -3px 8px',
                }
            }), [scope.range]);
        }

        // P. a meter built from text blocks instead of SVG — no layout jitter
        const bars = tags.get('liveBars');
        if (bars) {
            const v = Math.sin(t / 9) * 0.5 + 0.5;
            const n = Math.round(v * 10);
            editor.setDecorations(this.animatedDeco('liveBars', {
                after: {
                    contentText: `  ${'█'.repeat(n)}${'░'.repeat(10 - n)} ${(v * 100).toFixed(0).padStart(3)}%`,
                    color: `hsl(${(120 - v * 120).toFixed(0)} 75% 60%)`,
                }
            }), [bars.range]);
        }

        // Q. an animated background colour on the range itself
        const pulse = tags.get('livePulse');
        if (pulse) {
            const a = Math.round((Math.sin(t / 6) * 0.5 + 0.5) * 60 + 10);
            editor.setDecorations(this.animatedDeco('livePulse', {
                backgroundColor: `#4ec9b0${a.toString(16).padStart(2, '0')}`,
                borderRadius: '3px',
            }), [pulse.range]);
        }

        // R. a moving gutter indicator — the decoration walks down the lines
        const gstart = tags.get('liveGutter');
        if (gstart) {
            const span = 4;
            const line = gstart.line + (Math.floor(t / 4) % span);
            editor.setDecorations(this.animatedDeco('liveGutter', {
                gutterIconPath: svgUri(dotSvg('#f9c859', 4)),
                gutterIconSize: 'contain',
            }), [new vscode.Range(line, 0, line, 0)]);
        }

        // S. a "playhead" that sweeps across a line, char by char
        const ph = tags.get('livePlayhead');
        if (ph) {
            const len = Math.max(1, ph.range.end.character - ph.range.start.character);
            const off = Math.floor(t / 2) % len;
            const c = ph.range.start.character + off;
            editor.setDecorations(this.animatedDeco('livePlayhead', {
                borderWidth: '0 0 0 2px',
                borderStyle: 'solid',
                borderColor: '#f14c4c',
            }), [new vscode.Range(ph.line, c, ph.line, c + 1)]);
        }

        this.statusItem.text =
            `$(pulse) zoo t=${this.tick} ${this.frozen ? '$(debug-pause)' : ''}`;
        this.statusItem.tooltip = 'Status bar: outside the text, but updates at any rate and is clickable.';
        this.statusItem.command = `${CMD_PREFIX}.freeze`;
    }

    // T. cursor-dependent decoration: highlight the enclosing block
    private renderCursorDependent(editor: vscode.TextEditor) {
        const tags = findTags(editor.document);
        const cur = tags.get('cursor');
        if (!cur) return;
        const sameLine = editor.selection.active.line === cur.line;
        editor.setDecorations(this.animatedDeco('cursor', {
            backgroundColor: sameLine ? '#f9c85933' : 'transparent',
            after: sameLine ? {
                contentText: '  ← cursor is on this line',
                color: '#f9c859',
                fontStyle: 'italic',
            } : undefined,
        }), [cur.range]);
    }
}
