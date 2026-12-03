/**
 * ai-tools — the AI tools whose session files the provider-session lane reads, and how a running
 * process is recognized as one of them.
 *
 * A session-file turn mints only when an AI tool running on this machine wrote it live. A store is
 * read for a mint only when its location belongs to one of these tools (`~/.claude` is Claude Code's,
 * `~/.codex` is Codex's), and a record in it is live only while a process OF THAT TOOL was running.
 * A process is that tool by its real identity: its executable's own name (as the OS gives it, or as
 * the program was started) is one of the tool's executables, or a runtime (Node, Bun, Deno, Python)
 * runs a script inside the tool's own package. A directory named after some other always-running
 * program (`~/.launchd`, `~/.systemd`, `%USERPROFILE%\.explorer`) belongs to no tool, so nothing
 * hand-written there ever mints.
 *
 * A tool that is not listed here is witnessed the other ways: described for the transcript lane,
 * through the model proxy, through OTel, or (on an agent's own machine) the process lane.
 */
import path from 'path';
import { runtimeScriptIndex } from './program-witness';

export interface AiToolIdentity {
  /** The tool's id: the name its liveness is recorded under. */
  readonly tool: string;
  /** The store names its session files live under (`storeNames`: `~/.<name>`, `~/.config/<name>`, ...). */
  readonly stores: readonly string[];
  /** Its own executables' base names, lower case, without `.exe`. */
  readonly executables: readonly string[];
  /** Path fragments (lower case, `/` separators) of its package, for a runtime running its script. */
  readonly packages: readonly string[];
}

export const KNOWN_AI_TOOLS: readonly AiToolIdentity[] = [
  { tool: 'claude', stores: ['claude'], executables: ['claude'], packages: ['/node_modules/@anthropic-ai/claude-code/'] },
  { tool: 'codex', stores: ['codex'], executables: ['codex'], packages: ['/node_modules/@openai/codex/'] },
  { tool: 'openclaw', stores: ['openclaw'], executables: ['openclaw', 'openclaw-gateway'], packages: ['/node_modules/openclaw/'] },
  { tool: 'gemini', stores: ['gemini'], executables: ['gemini'], packages: ['/node_modules/@google/gemini-cli/'] },
  { tool: 'qwen', stores: ['qwen'], executables: ['qwen'], packages: ['/node_modules/@qwen-code/qwen-code/'] },
  { tool: 'grok', stores: ['grok'], executables: ['grok'], packages: ['/node_modules/@vibe-kit/grok-cli/'] },
  { tool: 'opencode', stores: ['opencode'], executables: ['opencode'], packages: ['/node_modules/opencode-ai/'] },
  { tool: 'copilot', stores: ['copilot'], executables: ['copilot'], packages: ['/node_modules/@github/copilot/'] },
  { tool: 'cursor', stores: ['cursor'], executables: ['cursor-agent'], packages: [] },
  { tool: 'factory', stores: ['factory'], executables: ['droid'], packages: [] },
  { tool: 'amp', stores: ['amp'], executables: ['amp'], packages: ['/node_modules/@sourcegraph/amp/'] },
  { tool: 'goose', stores: ['goose'], executables: ['goose'], packages: [] },
  { tool: 'crush', stores: ['crush'], executables: ['crush'], packages: [] },
  { tool: 'kimi', stores: ['kimi'], executables: ['kimi'], packages: ['/kimi_cli/'] },
  { tool: 'pi', stores: ['pi'], executables: [], packages: ['/node_modules/@mariozechner/pi-coding-agent/'] },
];

/** The process fields the identity reads (a `RunningProcess`). */
export interface ToolProcess {
  readonly comm?: string;
  readonly exe?: string;
  readonly argv: readonly string[];
}

const RUNTIMES = /^(node|nodejs|bun|deno|python[0-9.]*w?)$/;

function baseName(s: string): string {
  return path.win32.basename(s).toLowerCase().replace(/\.exe$/, '');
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

/** Which tool this process is, by its executable or its runtime's script (null: none of them). */
export function processAiTool(p: ToolProcess, tools: readonly AiToolIdentity[] = KNOWN_AI_TOOLS): string | null {
  const names = new Set<string>();
  for (const n of [p.comm, p.exe, p.argv[0]]) if (n) names.add(baseName(n));
  for (const t of tools) if (t.executables.some((e) => names.has(e))) return t.tool;
  const runtime = [...names].find((n) => RUNTIMES.test(n));
  if (!runtime) return null;
  const script = runtimeScript(p.argv, runtime);
  if (!script) return null;
  const norm = '/' + script.replace(/\\/g, '/').toLowerCase();
  for (const t of tools) if (t.packages.some((pk) => norm.includes(pk))) return t.tool;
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
