/**
 * ai-tools — the AI tools whose session files the provider-session lane reads, and how a running
 * process is recognized as one of them.
 *
 * A session-file turn mints only when an AI tool running on this machine wrote it live. A store is
 * read for a mint only when its location belongs to one of these tools (`~/.claude` is Claude Code's,
 * `~/.codex` is Codex's), and a record in it is live only while a process OF THAT TOOL was running.
 *
 * A process is that tool only by the executable the OS says it runs (Linux `/proc/<pid>/exe`, macOS
 * proc_pidpath, Windows ExecutablePath), never by a name it gives itself (argv[0], its process title,
 * `exec -a`) and never by a bare file name: the executable must sit in the tool's own install layout
 * (its versions directory, its package manager's directory for it, its app bundle), or be a JavaScript
 * or Python runtime running a script whose real path is inside the tool's own package. A copy of
 * `sleep` named `claude`, or a process started as `exec -a claude`, is no tool. A directory named after
 * some other always-running program (`~/.launchd`, `~/.systemd`, `%USERPROFILE%\.explorer`) belongs
 * to no tool, so nothing hand-written there ever mints.
 *
 * What this cannot tell apart: the genuine tool binary running (or a file placed by the machine's own
 * user inside the tool's install layout) while that user hand-writes its session file. No unprivileged
 * observer can see which process wrote a file. A tool that overwrites its own command line (an npm
 * install that sets its process title) shows no script to check and is not recognized that way; its
 * native install is.
 *
 * A tool that is not listed here is witnessed the other ways: described for the transcript lane,
 * through the model proxy, through OTel, or (on an agent's own machine) the process lane.
 */
import * as fs from 'fs';
import path from 'path';
import { runtimeScriptIndex } from './program-witness';

export interface AiToolIdentity {
  /** The tool's id: the name its liveness is recorded under. */
  readonly tool: string;
  /** The store names its session files live under (`storeNames`: `~/.<name>`, `~/.config/<name>`, ...). */
  readonly stores: readonly string[];
  /** Its own executables' base names, lower case, without `.exe`. */
  readonly executables: readonly string[];
  /** Base-name prefixes of an executable kept under its version (`grok-1.0.106-macos-aarch64`), lower case. */
  readonly executablePrefixes?: readonly string[];
  /** Path fragments (lower case, `/` separators) of the directories its native executable is installed in. */
  readonly installDirs: readonly string[];
  /** Path fragments of its package directory: a runtime's script, or a native executable shipped inside it. */
  readonly packages: readonly string[];
}

const brew = (name: string): string[] => [`/cellar/${name}/`, `/caskroom/${name}/`];

export const KNOWN_AI_TOOLS: readonly AiToolIdentity[] = [
  { tool: 'claude', stores: ['claude'], executables: ['claude'],
    installDirs: ['/.local/share/claude/versions/', '/.claude/local/', '/application support/claude/claude-code/', '/appdata/roaming/claude/claude-code/', '/anthropic.claude-code-', ...brew('claude-code')],
    packages: ['/node_modules/@anthropic-ai/claude-code/'] },
  { tool: 'codex', stores: ['codex'], executables: ['codex'],
    installDirs: ['/codex.app/contents/', '/.cargo/bin/', '/openai.chatgpt-', ...brew('codex')],
    packages: ['/node_modules/@openai/codex/', '/node_modules/@openai/codex-'] },
  { tool: 'openclaw', stores: ['openclaw'], executables: ['openclaw', 'openclaw-gateway'], installDirs: brew('openclaw'), packages: ['/node_modules/openclaw/'] },
  { tool: 'gemini', stores: ['gemini'], executables: ['gemini'], installDirs: brew('gemini-cli'), packages: ['/node_modules/@google/gemini-cli/'] },
  { tool: 'qwen', stores: ['qwen'], executables: ['qwen'], installDirs: brew('qwen-code'), packages: ['/node_modules/@qwen-code/qwen-code/'] },
  // Grok Build's terminal tool: `~/.grok/bin/grok` links to the versioned binary it downloaded.
  { tool: 'grok', stores: ['grok'], executables: ['grok'], executablePrefixes: ['grok-'], installDirs: ['/.grok/bin/', '/.grok/downloads/', ...brew('grok')], packages: ['/node_modules/@vibe-kit/grok-cli/'] },
  { tool: 'opencode', stores: ['opencode'], executables: ['opencode'], installDirs: ['/.opencode/bin/', ...brew('opencode')], packages: ['/node_modules/opencode-ai/'] },
  { tool: 'copilot', stores: ['copilot'], executables: ['copilot'], installDirs: brew('copilot-cli'), packages: ['/node_modules/@github/copilot/'] },
  // Grok Build's desktop app (formerly Cursor, still installed as Cursor.app with its data under
  // `Cursor`), and the earlier cursor-agent terminal tool.
  { tool: 'grok-build', stores: ['cursor', 'grok-build'], executables: ['cursor', 'grok build', 'grok-build', 'cursor-agent'],
    installDirs: ['/cursor.app/contents/macos/', '/grok build.app/contents/macos/', '/appdata/local/programs/cursor/', '/appdata/local/programs/grok build/', '/usr/share/cursor/', '/opt/cursor/', '/.local/share/cursor-agent/versions/'],
    packages: ['/.local/share/cursor-agent/versions/'] },
  { tool: 'factory', stores: ['factory'], executables: ['droid'], installDirs: ['/.factory/bin/'], packages: [] },
  { tool: 'amp', stores: ['amp'], executables: ['amp'], installDirs: ['/.amp/bin/'], packages: ['/node_modules/@sourcegraph/amp/'] },
  { tool: 'goose', stores: ['goose'], executables: ['goose'], installDirs: brew('block-goose-cli'), packages: [] },
  { tool: 'crush', stores: ['crush'], executables: ['crush'], installDirs: brew('crush'), packages: [] },
  { tool: 'kimi', stores: ['kimi'], executables: ['kimi'], installDirs: ['/uv/tools/kimi-cli/'], packages: ['/site-packages/kimi_cli/'] },
  { tool: 'pi', stores: ['pi'], executables: [], installDirs: [], packages: ['/node_modules/@mariozechner/pi-coding-agent/'] },
];

/** The process fields the identity reads (a `RunningProcess`). Only `realExe` names the executable. */
export interface ToolProcess {
  readonly realExe?: string;
  readonly argv: readonly string[];
}

const RUNTIMES = /^(node|nodejs|bun|deno|python[0-9.]*w?)$/;
/** A native binary kept under its version number (`~/.local/share/claude/versions/2.1.0`). */
const VERSION_NAMED = /^\d+\.\d+\.\d+([-.+][0-9a-z.-]*)?$/;

/** A path as compared here: `/` separators, lower case, with a leading `/` (a Windows drive path too). */
function normPath(p: string): string {
  const n = p.replace(/\\/g, '/').toLowerCase();
  return n.startsWith('/') ? n : `/${n}`;
}

function baseName(p: string): string {
  return path.posix.basename(normPath(p)).replace(/\.exe$/, '');
}

/** The tools whose session files live in a store with these names (empty: no tool's). */
export function aiToolsForStore(storeNames: readonly string[], tools: readonly AiToolIdentity[] = KNOWN_AI_TOOLS): string[] {
  return tools.filter((t) => t.stores.some((s) => storeNames.includes(s))).map((t) => t.tool);
}

/** The script a runtime process runs (Node and Python by their option grammar; Bun and Deno after `run`). */
function runtimeScript(argv: readonly string[], runtime: string): string | null {
  if (runtime === 'bun' || runtime === 'deno') {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === 'run' || a.startsWith('-')) continue;
      return a;
    }
    return null;
  }
  const at = runtimeScriptIndex(argv, runtime);
  return at === undefined ? null : argv[at] ?? null;
}

const realpathCache = new Map<string, string>();
/** A script's real path (an npm bin is a symlink into its package); the path as given when it cannot be resolved. */
export function scriptRealPath(p: string): string {
  const hit = realpathCache.get(p);
  if (hit !== undefined) return hit;
  let out = p;
  try { out = fs.realpathSync(p); } catch { /* gone, or not on this filesystem */ }
  if (realpathCache.size > 2_000) realpathCache.clear();
  realpathCache.set(p, out);
  return out;
}

/** The file facts compared to recognize a copy (size and modification time; never the bytes). */
export interface FileFacts { readonly size: number; readonly mtimeMs: number }
export type StatFile = (p: string) => FileFacts | null;
export type ListDir = (p: string) => string[];
const realStat: StatFile = (p) => { try { const st = fs.statSync(p); return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null; } catch { return null; } };
const realList: ListDir = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
const copyCache = new Map<string, boolean>();

/** The Windows native installer's launcher path: `%USERPROFILE%\.local\bin\claude.exe`. */
const CLAUDE_WINDOWS_COPY = /[\\/]\.local[\\/]bin[\\/]claude\.exe$/i;

/**
 * Claude Code's native installer on Windows runs a COPY of its version binary from
 * `%USERPROFILE%\.local\bin\claude.exe` (the versions entry under `.local\share\claude\versions\` is
 * a file named by the version). That path counts only while a file in that sibling versions directory
 * has exactly its size and modification time — a renamed other binary there does not. Stat only, never
 * the bytes; the answer is kept per path, size and time.
 */
export function isClaudeVersionCopy(realExe: string, stat: StatFile = realStat, list: ListDir = realList): boolean {
  if (!CLAUDE_WINDOWS_COPY.test(realExe)) return false;
  const facts = stat(realExe);
  if (!facts) return false;
  const key = `${realExe}|${facts.size}|${facts.mtimeMs}`;
  const hit = copyCache.get(key);
  if (hit !== undefined) return hit;
  const win = /^[A-Za-z]:[\\/]|^[\\/]{2}/.test(realExe);
  const P = win ? path.win32 : path.posix;
  const versions = P.join(P.dirname(P.dirname(realExe)), 'share', 'claude', 'versions');
  const found = list(versions).some((name) => {
    const f = stat(P.join(versions, name));
    return f !== null && f.size === facts.size && f.mtimeMs === facts.mtimeMs;
  });
  if (copyCache.size > 200) copyCache.clear();
  copyCache.set(key, found);
  return found;
}

/** Which tool this process is, by the executable the OS says it runs (null: none of them, or unknown). */
export function processAiTool(
  p: ToolProcess,
  tools: readonly AiToolIdentity[] = KNOWN_AI_TOOLS,
  realpath: (p: string) => string = scriptRealPath,
  versionCopy: (realExe: string) => boolean = isClaudeVersionCopy,
): string | null {
  if (!p.realExe) return null;
  const exe = normPath(p.realExe);
  const base = baseName(p.realExe);
  if (CLAUDE_WINDOWS_COPY.test(p.realExe) && tools.some((t) => t.tool === 'claude') && versionCopy(p.realExe)) return 'claude';
  for (const t of tools) {
    const named = t.executables.includes(base) || VERSION_NAMED.test(base) || (t.executablePrefixes ?? []).some((pre) => base.startsWith(pre));
    if (named && [...t.installDirs, ...t.packages].some((d) => exe.includes(d))) return t.tool;
  }
  if (!RUNTIMES.test(base)) return null;
  const script = runtimeScript(p.argv, base);
  if (!script || !(path.isAbsolute(script) || path.win32.isAbsolute(script))) return null;
  const real = normPath(realpath(script));
  for (const t of tools) if (t.packages.some((pk) => real.includes(pk))) return t.tool;
  return null;
}

/**
 * For each tool, whether a process of it is running, and the earliest OS start time among those
 * processes (when the OS gives one).
 */
export function runningAiTools(
  procs: readonly (ToolProcess & { readonly pid: number; readonly startMs?: number })[],
  tools: readonly AiToolIdentity[] = KNOWN_AI_TOOLS,
  self: number = process.pid,
): { running: Map<string, boolean>; starts: Map<string, number> } {
  const running = new Map<string, boolean>(tools.map((t) => [t.tool, false]));
  const starts = new Map<string, number>();
  for (const p of procs) {
    if (p.pid === self) continue;
    const tool = processAiTool(p, tools);
    if (!tool) continue;
    running.set(tool, true);
    if (typeof p.startMs === 'number' && Number.isFinite(p.startMs)) {
      const prev = starts.get(tool);
      if (prev === undefined || p.startMs < prev) starts.set(tool, p.startMs);
    }
  }
  return { running, starts };
}
