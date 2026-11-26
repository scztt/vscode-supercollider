import { FastMCP } from 'fastmcp';
import { z } from 'zod';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { TextDocumentIdentifier } from 'vscode-languageclient/node';
import {
    SuperColliderContext,
    EvaluationResult,
    EvaluationTimeoutError,
    EvaluationUnavailableError,
} from '../context';
import { findRegion } from '../commands/evaluate';

let mcpServer: SuperColliderMcpServer | null = null;

// HTTP-Stream endpoint path that FastMCP serves on.
const MCP_ENDPOINT = '/mcp';

// A class library recompile is slow but not unbounded; well past this, the
// restart is wedged rather than slow.
const RESTART_TIMEOUT_MS = 90000;

/**
 * Settle a promise no later than timeoutMs. The underlying work is abandoned,
 * not cancelled — used only where the alternative is an MCP tool that never
 * returns and takes the calling agent down with it.
 */
function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (err) => { clearTimeout(timer); reject(err); }
        );
    });
}

function getMcpConfigPath(): string | null {
    const folders = vscode.workspace.workspaceFolders;
    return folders?.[0] ? path.join(folders[0].uri.fsPath, '.mcp.json') : null;
}

/**
 * Ask the OS for a free port by binding to 0, then immediately closing.
 * FastMCP doesn't accept port: 0, so we pre-resolve it ourselves.
 *
 * There's a microsecond-wide window between us closing the test socket and
 * FastMCP binding the same port; if another process snatches it, FastMCP's
 * start() throws EADDRINUSE and the caller surfaces the error.
 */
function pickFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            if (addr && typeof addr === 'object') {
                const port = addr.port;
                srv.close(() => resolve(port));
            } else {
                srv.close(() => reject(new Error('failed to allocate port')));
            }
        });
    });
}

/**
 * Atomically write .mcp.json: write to a sibling tempfile, then rename. POSIX
 * rename on the same filesystem is atomic, so a watching client never sees a
 * partial / truncated file.
 *
 * Merges into existing .mcp.json so other MCP servers configured by the user
 * survive.
 */
async function writeMcpConfig(port: number, outputChannel: vscode.OutputChannel) {
    const configPath = getMcpConfigPath();
    if (!configPath) return;

    let existing: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
    try {
        existing = JSON.parse(await fs.promises.readFile(configPath, 'utf-8'));
    } catch {
        // missing or unparseable — start fresh
    }

    const merged = {
        ...existing,
        mcpServers: {
            ...(existing.mcpServers ?? {}),
            supercollider: {
                type: 'http',
                url: `http://127.0.0.1:${port}${MCP_ENDPOINT}`,
            },
        },
    };

    const tmp = configPath + '.tmp';
    try {
        await fs.promises.writeFile(tmp, JSON.stringify(merged, null, 4) + '\n');
        await fs.promises.rename(tmp, configPath);
        outputChannel.appendLine(`Wrote MCP config to ${configPath}`);
    } catch (err) {
        outputChannel.appendLine(`Failed to write ${configPath}: ${err}`);
        try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
    }
}

export async function startMcpServer(outputChannel: vscode.OutputChannel): Promise<SuperColliderMcpServer | null> {
    if (mcpServer) {
        outputChannel.appendLine('MCP server is already running');
        return mcpServer;
    }

    try {
        // Always allocate a fresh port — never trust whatever's in .mcp.json,
        // since a stale port from a sibling workspace would silently route
        // Claude in this window to the OTHER workspace's sclang.
        const port = await pickFreePort();
        mcpServer = new SuperColliderMcpServer(outputChannel);
        await mcpServer.start(port);
        outputChannel.appendLine(`MCP server started on port ${port}`);
        // Write .mcp.json AFTER bind succeeds, so the file is never lying
        // about where to find a live listener.
        await writeMcpConfig(port, outputChannel);
        return mcpServer;
    } catch (err) {
        mcpServer = null;
        outputChannel.appendLine(`Failed to start MCP server: ${err}`);
        return null;
    }
}

export function getMcpServer(): SuperColliderMcpServer | null {
    return mcpServer;
}

export class SuperColliderMcpServer {
    private server: FastMCP;
    private context: SuperColliderContext | null = null;
    private outputBuffer: string[] = [];
    private outputDisposable: vscode.Disposable | null = null;
    private maxOutputLines = 200;
    private outputChannel: vscode.OutputChannel;

    constructor(outputChannel: vscode.OutputChannel) {
        this.outputChannel = outputChannel;
        this.server = new FastMCP({
            name: 'SuperCollider',
            version: '0.1.0',
            instructions: [
                'This server gives you direct access to the running sclang interpreter for the user\'s active SuperCollider workspace.',
                '',
                'PREFER these tools over filesystem search, file reads, or web lookups for SuperCollider tasks. Reasons:',
                '- SC source lives in many locations (class library, Extensions, quarks). `goto_definition` and `find_methods` know all of them; Grep/Glob over the workspace will miss most class library and quark sources.',
                '- SC documentation (SCDoc) is a parsed format with method-level structure. `render_help` returns properly-rendered markdown for a class, section, or specific method, including walking superclass docs. Reading the raw .schelp file misses this.',
                '- `evaluate`, `evaluate_file`, and `evaluate_region` run code in the SAME sclang the user is using — same loaded classes, same Server, same current state. Spawning your own sclang via Bash loses all that context.',
                '',
                'Guidelines:',
                '- Looking up a class or method? → `goto_definition` (single name) or `find_methods` (search by method name, optionally filtered by class).',
                '- Reading documentation? → `render_help`. Use `methodName` to get just the docs for one method; use `section` to get a single section (description / classmethods / instancemethods / examples).',
                '- Running code? → `evaluate` for ad-hoc snippets, `evaluate_region` to run a `(...)` block from a file (the same thing Cmd+Enter does in the editor), `evaluate_file` for a specific line range.',
                '- Checking what just printed? → `get_post_window` returns the recent sclang output buffer.',
                '- Inspecting what\'s running on the audio server? → `dump_node_tree`.',
                '- Cleaning up before re-running? → `cmd_period` (stops all synths/routines, like Cmd+. in the editor).',
                '- After editing a class (.sc) file, the new code is NOT loaded until you call `restart_sclang`.',
                '',
                'Fall back to filesystem tools / Bash only when: the user explicitly asks for it, the task is unrelated to SC (e.g. editing build configs, READMEs), or the tools above have actually failed (the failure mode is visible — they return errors, they don\'t silently produce wrong answers).',
            ].join('\n'),
        });

        this.registerTools();
        this.installSessionGuard();
    }

    /**
     * Check that a connecting client's workspace roots match this VSCode
     * workspace folder. Without this, a Claude instance running in VSCode
     * workspace B can connect to workspace A's MCP port (e.g. because a stale
     * .mcp.json got copied between projects) and end up executing code in the
     * wrong sclang.
     *
     * Policy:
     *   - Roots reported AND match our workspace -> allow (silent OK log).
     *   - Roots reported AND none match           -> WARN + disconnect.
     *   - No roots reported / capability absent   -> WARN, but allow.
     */
    private installSessionGuard() {
        this.server.on('connect', ({ session }) => {
            // Roots are sent by the client AFTER the initialize response,
            // so we have to wait for ready before reading them.
            session.waitForReady().then(() => {
                const supportsRoots = session.clientCapabilities?.roots != null;
                const roots = session.roots;
                const ourFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

                if (!ourFolder) {
                    this.outputChannel.appendLine('MCP session ready (no VSCode workspace open; skipping root check)');
                    return;
                }

                if (!supportsRoots || roots.length === 0) {
                    this.outputChannel.appendLine(
                        `WARN: MCP client did not report any workspace roots ` +
                        `(supportsRoots=${supportsRoots}, roots=${JSON.stringify(roots)}). ` +
                        `Allowing connection, but cannot verify it belongs to this workspace (${ourFolder}).`
                    );
                    return;
                }

                const ourFolderResolved = path.resolve(ourFolder);
                const matched = roots.some(r => {
                    try {
                        const rootPath = path.resolve(vscode.Uri.parse(r.uri).fsPath);
                        // Match if the root IS our folder, or contains it, or is contained by it.
                        return rootPath === ourFolderResolved
                            || ourFolderResolved.startsWith(rootPath + path.sep)
                            || rootPath.startsWith(ourFolderResolved + path.sep);
                    } catch {
                        return false;
                    }
                });

                if (matched) {
                    this.outputChannel.appendLine(
                        `MCP session ready, workspace roots match (${JSON.stringify(roots.map(r => r.uri))})`
                    );
                } else {
                    this.outputChannel.appendLine(
                        `WARN: Refusing MCP session — client workspace roots ${JSON.stringify(roots.map(r => r.uri))} ` +
                        `do not match this workspace (${ourFolder}). Disconnecting.`
                    );
                    session.close().catch(() => { });
                }
            }).catch(() => { /* session likely already closed */ });
        });
    }

    setContext(context: SuperColliderContext) {
        this.context = context;
        this.captureOutput();
    }

    private captureOutput() {
        this.outputDisposable?.dispose();
        this.outputDisposable = this.context!.onOutputMessage((message) => {
            const lines = message.text.split('\n');
            this.outputBuffer.push(...lines);
            if (this.outputBuffer.length > this.maxOutputLines) {
                this.outputBuffer = this.outputBuffer.slice(-this.maxOutputLines);
            }
        });
    }

    private requireContext(): SuperColliderContext {
        if (!this.context) {
            throw new Error('sclang is still starting up — try again in a moment');
        }
        return this.context;
    }

    /**
     * How long to wait for an evaluation before giving up and reporting back.
     * An MCP caller is an agent, not a human watching a post window: it cannot
     * see that sclang is wedged and cannot Cmd-. it, so a request that never
     * returns blocks the agent indefinitely. Better to always answer, and say
     * plainly that the code may still be running.
     */
    private get evalTimeoutMs(): number {
        const configured = vscode.workspace
            .getConfiguration()
            .get<number>('supercollider.mcp.evaluateTimeout', 15000);
        // 0 / negative would mean "wait forever", which is the bug we're fixing.
        return (typeof configured === 'number' && configured > 0) ? configured : 15000;
    }

    /** Trim captured post output to the tail, so a chatty eval can't flood the reply. */
    private static summarizePost(lines: string[], maxLines = 10): string | null {
        // sclang's own result echo ("> ...") is already the tool's return value.
        const cleaned = lines
            .map(l => l.replace(/\s+$/, ''))
            .filter(l => l.length > 0);

        if (cleaned.length === 0) { return null; }

        if (cleaned.length <= maxLines) {
            return cleaned.join('\n');
        }
        const omitted = cleaned.length - maxLines;
        return `… (${omitted} earlier line${omitted === 1 ? '' : 's'} omitted)\n`
            + cleaned.slice(-maxLines).join('\n');
    }

    /**
     * The single entry point for every tool that runs sclang code.
     *
     * Guarantees, in order of why they exist:
     *  1. It ALWAYS settles. Never throws, never hangs — the worst case is a
     *     text result explaining why there is no result. An MCP tool that
     *     hangs takes the calling agent down with it.
     *  2. Post-window output produced *during* the eval is captured and
     *     appended, so `.postln` side effects come back without a second
     *     round-trip to get_post_window.
     *  3. Output is captured even on the failure paths — a timeout or an error
     *     is exactly when the post window matters most.
     */
    private async runEval(
        doc: TextDocumentIdentifier,
        code: string,
        options: { postLines?: number, settleMs?: number } = {}
    ): Promise<{ content: { type: 'text', text: string }[], isError?: boolean }> {
        const postLines = options.postLines ?? 10;
        const startLen = this.outputBuffer.length;

        const captured = (): string[] => this.outputBuffer.slice(startLen);

        const withPost = (
            body: string,
            isError?: boolean
        ): { content: { type: 'text', text: string }[], isError?: boolean } => {
            // postLines: 0 means "never append post output" (render_help).
            const post = postLines > 0
                ? SuperColliderMcpServer.summarizePost(captured(), postLines)
                : null;
            const text = post ? `${body}\n\n--- post window ---\n${post}` : body;
            return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
        };

        let context: SuperColliderContext;
        try {
            context = this.requireContext();
        } catch (err) {
            return withPost(`ERROR (unavailable): ${err instanceof Error ? err.message : String(err)}`, true);
        }

        let result: EvaluationResult;
        try {
            result = await context.evaluateWithTimeout(doc, code, 'mcp', this.evalTimeoutMs);
        } catch (err) {
            if (err instanceof EvaluationTimeoutError) {
                return withPost(
                    `ERROR (timeout): ${err.message}\n`
                    + 'Use cmd_period to stop running code, get_post_window to see what it printed, '
                    + 'or restart_sclang if the interpreter is wedged.',
                    true
                );
            }
            if (err instanceof EvaluationUnavailableError) {
                return withPost(`ERROR (unavailable): ${err.message}`, true);
            }
            // Transport-level rejection, or anything else we didn't anticipate.
            return withPost(
                `ERROR (evaluation failed): ${err instanceof Error ? err.message : String(err)}`,
                true
            );
        }

        // sclang answered, but the reply may have no usable shape: the liveshare
        // path can resolve to undefined, and a field-less result is not "nil".
        if (!result) {
            return withPost('ERROR (evaluation failed): sclang returned no response object.', true);
        }

        // Optionally wait for async output (queryAllNodes and friends print
        // after the request has already returned).
        if (options.settleMs) {
            await new Promise(r => setTimeout(r, options.settleMs));
        }

        if (result.compileError) {
            return withPost(`ERROR (compile): ${result.compileError}`, true);
        }
        if (result.error) {
            return withPost(`ERROR (runtime): ${result.error}`, true);
        }
        return withPost(result.result ?? '(no result)');
    }

    private registerTools() {
        // Evaluate arbitrary SuperCollider code
        this.server.addTool({
            name: 'evaluate',
            description: 'Run SuperCollider code in the user\'s active sclang interpreter and return the result. PREFER this over spawning sclang via Bash — this runs in the same interpreter the user is editing in, sharing all loaded classes, the Server, and current variable state. Use for any ad-hoc SC expression: testing an idea, querying a value, calling a method, etc.',
            parameters: z.object({
                code: z.string().describe('SuperCollider code to evaluate'),
                postLines: z.number().int().min(0).max(200).default(10).describe('How many trailing lines of post-window output (from .postln etc.) to append to the result. 0 to omit.'),
            }),
            execute: async (args) => {
                const doc: TextDocumentIdentifier = { uri: 'untitled:mcp-eval' };
                return this.runEval(doc, args.code, { postLines: args.postLines });
            },
        });

        // Evaluate code from a file at a specific line range
        this.server.addTool({
            name: 'evaluate_file',
            description: 'Run a specific line range from a SuperCollider file in the user\'s active sclang. PREFER this over reading the file with Read and pasting into `evaluate` — error backtraces will reference the real file location instead of an untitled buffer. Lines are 1-indexed, inclusive.',
            parameters: z.object({
                filePath: z.string().describe('Absolute path to the .sc or .scd file'),
                startLine: z.number().int().min(1).describe('Start line (1-indexed, inclusive)'),
                endLine: z.number().int().min(1).describe('End line (1-indexed, inclusive)'),
                postLines: z.number().int().min(0).max(200).default(10).describe('How many trailing lines of post-window output (from .postln etc.) to append to the result. 0 to omit.'),
            }),
            execute: async (args) => {
                const content = await fs.promises.readFile(args.filePath, 'utf-8');
                const lines = content.split('\n');

                if (args.startLine > lines.length) {
                    return { content: [{ type: 'text' as const, text: `Error: startLine ${args.startLine} is beyond end of file (${lines.length} lines)` }] };
                }

                const endLine = Math.min(args.endLine, lines.length);
                const code = lines.slice(args.startLine - 1, endLine).join('\n');

                const uri = vscode.Uri.file(args.filePath).toString();
                const doc: TextDocumentIdentifier = { uri };
                return this.runEval(doc, code, { postLines: args.postLines });
            },
        });

        // Evaluate a parenthesis-delimited region containing the given line
        this.server.addTool({
            name: 'evaluate_region',
            description: 'Run the parenthesis-delimited `(...)` region containing a given line in a SuperCollider file. This is the exact same operation as Cmd+Enter / Ctrl+Enter in the editor and is the IDIOMATIC way SC users execute code. PREFER this over `evaluate_file` with hand-counted line ranges whenever the user points at a region — the parser finds the right block automatically.',
            parameters: z.object({
                filePath: z.string().describe('Absolute path to the .sc or .scd file'),
                line: z.number().int().min(1).describe('Any line number inside the region (1-indexed)'),
                postLines: z.number().int().min(0).max(200).default(10).describe('How many trailing lines of post-window output (from .postln etc.) to append to the result. 0 to omit.'),
            }),
            execute: async (args) => {
                const content = await fs.promises.readFile(args.filePath, 'utf-8');
                const lines = content.split('\n');
                const lineIndex = args.line - 1;

                if (lineIndex >= lines.length) {
                    return { content: [{ type: 'text' as const, text: `Error: line ${args.line} is beyond end of file (${lines.length} lines)` }] };
                }

                const region = findRegion(lines, lineIndex);
                if (!region) {
                    return { content: [{ type: 'text' as const, text: `Error: no enclosing (...) region found around line ${args.line}` }] };
                }

                const code = lines.slice(region.start, region.end + 1).join('\n');
                const uri = vscode.Uri.file(args.filePath).toString();
                const doc: TextDocumentIdentifier = { uri };
                return this.runEval(doc, code, { postLines: args.postLines });
            },
        });

        // Get recent post window output
        this.server.addTool({
            name: 'get_post_window',
            description: 'Return recent lines from the sclang post window (stdout buffer). Use after `evaluate`/`evaluate_region` to see anything printed asynchronously — `.postln` output, error reports that arrived after the eval returned, server status messages, etc. The eval tools only return the final value; everything else lands here.',
            parameters: z.object({
                lines: z.number().int().min(1).max(200).default(50).describe('Number of recent lines to return'),
            }),
            execute: async (args) => {
                const recent = this.outputBuffer.slice(-args.lines);
                return recent.join('\n') || '(post window is empty)';
            },
        });

        // Stop all sounds
        this.server.addTool({
            name: 'cmd_period',
            description: 'Stop ALL running sounds, free all synths, and cancel all scheduled tasks. Same as Cmd+. in the editor. Use this before re-running code that allocates synths or starts patterns, to avoid stacking instances on top of each other.',
            execute: async () => {
                try {
                    this.requireContext().executeCommand('supercollider.internal.cmdPeriod');
                } catch (err) {
                    return `ERROR (unavailable): ${err instanceof Error ? err.message : String(err)}`;
                }
                return 'Stopped all sounds.';
            },
        });

        // Boot server
        this.server.addTool({
            name: 'boot_server',
            description: 'Boot the default SuperCollider audio server (scsynth/supernova). Required before any tool that produces sound or manipulates audio buses can do useful work. No-op if the server is already running.',
            execute: async () => {
                try {
                    this.requireContext().executeCommand('supercollider.internal.bootServer');
                } catch (err) {
                    return `ERROR (unavailable): ${err instanceof Error ? err.message : String(err)}`;
                }
                return 'Boot server command sent.';
            },
        });

        // Reboot server
        this.server.addTool({
            name: 'reboot_server',
            description: 'Stop and re-boot the default SuperCollider audio server, clearing all loaded synthdefs, buffers, and nodes. Use when the audio server has gotten into a bad state, or when you need a clean slate. Does NOT recompile the class library — use `restart_sclang` for that.',
            execute: async () => {
                try {
                    this.requireContext().executeCommand('supercollider.internal.rebootServer');
                } catch (err) {
                    return `ERROR (unavailable): ${err instanceof Error ? err.message : String(err)}`;
                }
                return 'Reboot server command sent.';
            },
        });

        // Kill all servers
        this.server.addTool({
            name: 'kill_all_servers',
            description: 'Force-kill every running scsynth/supernova process on the machine, including orphaned ones from prior sessions. Heavier hammer than `reboot_server` — use when a previous server is wedged on the audio device or holding ports the new server needs.',
            execute: async () => {
                try {
                    this.requireContext().executeCommand('supercollider.internal.killAllServers');
                } catch (err) {
                    return `ERROR (unavailable): ${err instanceof Error ? err.message : String(err)}`;
                }
                return 'Kill all servers command sent.';
            },
        });

        // Restart sclang (recompiles class library)
        this.server.addTool({
            name: 'restart_sclang',
            description: 'Restart the sclang interpreter and recompile the entire class library. REQUIRED after editing any .sc class file — those changes are not picked up until recompile. NOT needed after editing .scd script files (those are just re-evaluated). Takes several seconds. All current sclang state (variables, running routines) is lost.',
            execute: async () => {
                let context: SuperColliderContext;
                try {
                    context = this.requireContext();
                } catch (err) {
                    return `ERROR (unavailable): ${err instanceof Error ? err.message : String(err)}`;
                }

                const startLen = this.outputBuffer.length;
                // restart() catches its own failures and resolves either way,
                // so a bare await would report success after a failed class
                // library compile. Check the resulting state instead.
                try {
                    await withDeadline(
                        context.restart(),
                        RESTART_TIMEOUT_MS,
                        `sclang did not finish restarting within ${RESTART_TIMEOUT_MS}ms.`
                    );
                } catch (err) {
                    return `ERROR (restart): ${err instanceof Error ? err.message : String(err)}`;
                }

                const tail = SuperColliderMcpServer.summarizePost(this.outputBuffer.slice(startLen), 15);
                if (context.state !== 'running') {
                    return `ERROR (restart): sclang is '${context.state}' after restart — the class `
                        + 'library likely failed to compile. Recent output:\n\n'
                        + (tail ?? '(no output captured)');
                }
                return 'sclang restarted and class library recompiled.';
            },
        });

        // Dump node tree and return the output
        this.server.addTool({
            name: 'dump_node_tree',
            description: 'Return the current audio server node tree: all running synths, groups, and their hierarchy. Use to verify a synth actually started, to find a running node\'s ID for `evaluate` calls, or to diagnose "I can\'t hear anything" issues. Set `controls: true` to also dump every synth\'s parameter values.',
            parameters: z.object({
                controls: z.boolean().default(false).describe('Include control (parameter) values in the dump'),
            }),
            execute: async (args) => {
                const code = `s.queryAllNodes(${args.controls})`;
                const doc: TextDocumentIdentifier = { uri: 'untitled:mcp-eval' };
                // The node tree IS the post output here (queryAllNodes returns
                // the Server and prints asynchronously), so keep the whole
                // capture and wait for it to arrive before reading.
                return this.runEval(doc, code, { postLines: this.maxOutputLines, settleMs: 500 });
            },
        });

        // Go to definition: find source location for a class or method name
        this.server.addTool({
            name: 'goto_definition',
            description: 'Find the source file and line number for a SuperCollider class or method. PREFER this over Grep/Glob for ANY SC symbol lookup — it queries the live sclang, so it sees the class library, every installed Extension, every quark, and every user-added path. A workspace grep will miss most of those. Pass a class name (e.g. "SinOsc") to locate that class, or a method name (e.g. "ar", "midicps") to locate every class that implements it. Returns file path + line number for each hit.',
            parameters: z.object({
                name: z.string().describe('Class name (e.g. "SinOsc") or method name (e.g. "ar", "midicps")'),
            }),
            execute: async (args) => {
                const doc: TextDocumentIdentifier = { uri: 'untitled:mcp-eval' };
                const code = `(
                    var word = ${JSON.stringify(args.name)}.asSymbol;
                    var results = [];
                    if (word.asString[0].isUpper and: { word.asClass.notNil }) {
                        var class = word.asClass;
                        results = results.add((
                            type: "class",
                            name: class.name,
                            file: class.filenameSymbol,
                            line: File(class.filenameSymbol.asString, "r")
                                .readAllString.charToLineChar(class.charPos)[0]
                        ));
                    } {
                        Class.allClasses.do { |c|
                            c.methods.do { |m|
                                if (m.name == word) {
                                    results = results.add((
                                        type: "method",
                                        class: m.ownerClass.name,
                                        name: m.name,
                                        file: m.filenameSymbol,
                                        line: File(m.filenameSymbol.asString, "r")
                                            .readAllString.charToLineChar(m.charPos)[0]
                                    ));
                                }
                            }
                        };
                    };
                    results.asCompileString
                )`;
                return this.runEval(doc, code);
            },
        });

        // Find methods: look up method signatures across all classes
        this.server.addTool({
            name: 'find_methods',
            description: 'List every class that implements a given method, along with that method\'s argument names, default values, and source location. PREFER this over Grep when you want to compare implementations across classes (e.g. "what does .ar look like on every UGen?") or check a method\'s signature without opening the file. Optionally pass `className` to filter to one class and its superclass chain — useful for "what does THIS class inherit and override?".',
            parameters: z.object({
                name: z.string().describe('Method name to search for (e.g. "ar", "new", "play")'),
                className: z.string().optional().describe('Optional: filter to methods on this class and its superclasses'),
            }),
            execute: async (args) => {
                const doc: TextDocumentIdentifier = { uri: 'untitled:mcp-eval' };
                const classFilter = args.className
                    ? `var filterClass = ${JSON.stringify(args.className)}.asSymbol.asClass;
                       if (filterClass.notNil) {
                           var chain = [filterClass] ++ filterClass.superclasses;
                           methods = methods.select { |m| chain.includes(m.ownerClass) };
                       };`
                    : '';
                const code = `(
                    var word = ${JSON.stringify(args.name)}.asSymbol;
                    var methods = Class.allClasses.collect(_.methods).reject(_.isNil).flatten(1)
                        .select { |m| m.name == word };
                    ${classFilter}
                    methods.collect { |m|
                        var args = m.argNames !? _[1..] ?? [];
                        var defaults = m.prototypeFrame;
                        (
                            class: m.ownerClass.name,
                            method: m.name,
                            args: args.collect { |a, i|
                                var def = defaults[i + 1];
                                if (def.notNil) {
                                    "%=%".format(a, def)
                                } { a.asString }
                            }.join(", "),
                            file: m.filenameSymbol,
                            line: File(m.filenameSymbol.asString, "r")
                                .readAllString.charToLineChar(m.charPos)[0]
                        )
                    }.asCompileString
                )`;
                return this.runEval(doc, code);
            },
        });

        // Render class/topic help documentation as markdown
        this.server.addTool({
            name: 'render_help',
            description: [
                'Return SuperCollider help documentation rendered as markdown.',
                'PREFER this over reading raw .schelp / .html help files or web searches — it returns the canonical, parsed, properly-rendered doc, and for methods it walks the superclass chain to find inherited documentation that isn\'t in the subclass file.',
                'Pass `methodName` to get docs for just one method (e.g. "ar", "play"); pass `section` to get one section ("description" / "classmethods" / "instancemethods" / "examples" / a custom title); omit both for the full document.',
                'Use this whenever you need to remind yourself of a class\'s API, look up what arguments a method takes, or pull examples from the docs.',
            ].join(' '),
            parameters: z.object({
                name: z.string().describe('Class name (e.g. "SinOsc") or topic path (e.g. "Guides/Getting-Started")'),
                section: z.string().optional().describe('Optional: render only this section. One of "description", "classmethods", "instancemethods", "examples", or a custom section title.'),
                methodName: z.string().optional().describe('Optional: render only the documentation for this method (e.g. "ar", "new", "play"). Overrides section.'),
                filePath: z.string().optional().describe('Optional: absolute path to write the markdown file to. If omitted, returns the content directly.'),
            }),
            execute: async (args) => {
                const doc: TextDocumentIdentifier = { uri: 'untitled:mcp-eval' };
                const nameStr = JSON.stringify(args.name);

                // Build the rendering expression based on what's requested
                let renderExpr: string;
                if (args.methodName) {
                    // Find and render a specific method node, walking superclasses if needed
                    const methodStr = JSON.stringify(args.methodName);
                    renderExpr = `
                        var findMethodNode = { |aRoot|
                            var body = aRoot.children[1];
                            var found, foundSecId;
                            var sectionIds = [\\CLASSMETHODS, \\INSTANCEMETHODS];
                            var methodIds = [\\CMETHOD, \\IMETHOD, \\METHOD];
                            var searchNodes = { |nodes|
                                nodes.do { |node|
                                    if (methodIds.indexOfEqual(node.id).notNil) {
                                        var names = node.children[0].children.collect(_.text);
                                        if (names.indexOfEqual(${methodStr}).notNil) {
                                            found = node;
                                        };
                                    } {
                                        if (node.id == \\SUBSECTION) {
                                            searchNodes.(node.children);
                                        };
                                    };
                                };
                            };
                            sectionIds.do { |secId|
                                body.children.do { |section|
                                    if (section.id == secId) {
                                        searchNodes.(section.children);
                                        if (found.notNil) { foundSecId = secId };
                                    };
                                };
                            };
                            [found, foundSecId]
                        };
                        var result = findMethodNode.(root);
                        var methodNode = result[0], methodSecId = result[1];
                        var foundDoc = doc, foundRoot = root;

                        // Walk superclasses if not found in this class
                        if (methodNode.isNil and: { doc.isClassDoc }) {
                            var cls = doc.klass;
                            block { |break|
                                cls !? { cls.superclasses } !? _.do { |superclass|
                                    var superDocKey = "Classes/" ++ superclass.name;
                                    var superDoc = SCDoc.documents[superDocKey];
                                    if (superDoc.notNil) {
                                        var superRoot = SCDoc.parseFileFull(superDoc.fullPath);
                                        if (superRoot.notNil) {
                                            result = findMethodNode.(superRoot);
                                            methodNode = result[0];
                                            methodSecId = result[1];
                                            if (methodNode.notNil) {
                                                foundDoc = superDoc;
                                                foundRoot = superRoot;
                                                break.()
                                            };
                                        };
                                    };
                                };
                            };
                        };

                        if (methodNode.isNil) {
                            "Method '%' not found in help for '%' or any superclass".format(${methodStr}, ${nameStr})
                        } {
                            var stream;
                            // Initialize renderer classvars by rendering the parent section to a throwaway stream
                            SCDocMarkdownRenderer.renderSection(CollStream(""), foundDoc, foundRoot, methodSecId);
                            // Now render just the method node with state properly initialized
                            stream = CollStream("");
                            SCDocMarkdownRenderer.renderSubTree(stream, methodNode);
                            if (foundDoc != doc) {
                                stream.collection ++ "\\n\\n*Documented in: " ++ foundDoc.title ++ "*"
                            } {
                                stream.collection
                            }
                        }`;
                } else if (args.section) {
                    // Render a specific section
                    const sectionMap: Record<string, string> = {
                        'description': '\\DESCRIPTION',
                        'classmethods': '\\CLASSMETHODS',
                        'instancemethods': '\\INSTANCEMETHODS',
                        'examples': '\\EXAMPLES',
                    };
                    const sectionKey = args.section.toLowerCase();
                    const sectionId = sectionMap[sectionKey];

                    if (sectionId) {
                        renderExpr = `
                            var stream = CollStream("");
                            SCDocMarkdownRenderer.renderSection(stream, doc, root, ${sectionId});
                            stream.collection`;
                    } else {
                        // Custom section title — search by node.text
                        const titleStr = JSON.stringify(args.section);
                        renderExpr = `
                            var body = root.children[1];
                            var node, stream;

                            stream = CollStream("");
                            node = body.children.detect { |n|
                                (n.id == \\SECTION) and: { n.text == ${titleStr} }
                            };

                            if (node.isNil) {
                                "Section '%' not found in help for '%'".format(${titleStr}, ${nameStr})
                            } {
                                SCDocMarkdownRenderer.renderSubTree(stream, node);
                                stream.collection
                            }`;
                    }
                } else if (args.filePath) {
                    // Full doc to file
                    renderExpr = `
                        SCDocMarkdownRenderer.renderToFile(${JSON.stringify(args.filePath)}, doc, root);
                        ${JSON.stringify(args.filePath)}`;
                } else {
                    // Full doc to string
                    renderExpr = `
                        var stream = CollStream("");
                        SCDocMarkdownRenderer.renderOnStream(stream, doc, root);
                        stream.collection`;
                }

                const code = `(
                    var name = ${nameStr};
                    var docKey, doc, root;

                    try { SCDoc.indexAllDocuments } {};

                    docKey = "Classes/" ++ name;
                    doc = SCDoc.documents[docKey];
                    if (doc.isNil) {
                        doc = SCDoc.documents[name];
                        docKey = name;
                    };

                    if (doc.isNil) {
                        "No help document found for: %".format(name)
                    } {
                        root = SCDoc.parseFileFull(doc.fullPath);
                        if (root.isNil) {
                            "Failed to parse help document for: %".format(name)
                        } {
                            ${renderExpr}
                        }
                    }
                )`;
                // postLines: 0 — a rendered help document should not have
                // unrelated post-window chatter appended to it.
                const formatted = await this.runEval(doc, code, { postLines: 0 });
                // Post-process: convert method signature headings to code blocks
                // e.g. "### *ar(`freq`: 440, `phase`: 0)" → "```supercollider\n*ar(freq: 440, phase: 0)\n```"
                if (!formatted.isError) {
                    formatted.content = formatted.content.map(c => ({
                        ...c,
                        text: c.text.replace(
                            /^### ([*\-].+)$/gm,
                            (_match, sig) => {
                                const clean = sig.replace(/`/g, '');
                                return '```supercollider\n' + clean + '\n```';
                            }
                        ),
                    }));
                }
                return formatted;
            },
        });
    }

    async start(port: number) {
        await this.server.start({
            transportType: 'httpStream',
            httpStream: { port, host: '127.0.0.1' },
        });
    }

    async stop() {
        await this.server.stop();
        this.outputDisposable?.dispose();
        this.outputDisposable = null;
    }

    dispose() {
        this.outputDisposable?.dispose();
        this.outputDisposable = null;
        this.server?.stop().catch(() => { });
    }
}
