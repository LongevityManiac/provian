/**
 * The provider-session lane mints a session-file turn only when a known AI tool running on this
 * machine wrote it live — every turn of a short headless run included — and never a hand-made file,
 * wherever it sits.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, PROVIDER_SESSION_DISCOVERY_MS, PROVIDER_SESSION_POLL_MS } from './ProviderSessionPlugin';
import { ProgramWitnessRegistry } from '../../program-witness';
import { processAiTool, aiToolsForStore, isClaudeVersionCopy } from '../../ai-tools';
import { SIGHTING_MERGE_GAP_MS, type RunningProcess } from '../../running-programs';
import type { PluginPE } from '../../types';

const observer = { observerDeviceWitness: () => null, log: () => undefined } as never;

let dir: string;
let clock: number;
let table: RunningProcess[] | null;
let birth: number;
const now = (): number => clock;
const iso = (ms: number): string => new Date(ms).toISOString();
const assistant = (id: string, at: number, callId: string): string =>
  JSON.stringify({ type: 'assistant', timestamp: iso(at), message: { id, type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } });

const ZSH: RunningProcess = { pid: 10, comm: 'zsh', exe: '/bin/zsh', argv: ['-zsh'] };
const LAUNCHD: RunningProcess = { pid: 1, comm: 'launchd', exe: '/sbin/launchd', realExe: '/sbin/launchd', argv: ['/sbin/launchd'], startMs: 0 };
const SYSTEMD: RunningProcess = { pid: 2, comm: 'systemd', exe: '/usr/lib/systemd/systemd', realExe: '/usr/lib/systemd/systemd', argv: ['/sbin/init'], startMs: 0 };
const EXPLORER: RunningProcess = { pid: 3, comm: 'explorer.exe', exe: 'C:\\Windows\\explorer.exe', realExe: 'C:\\Windows\\explorer.exe', argv: ['C:\\Windows\\Explorer.EXE'], startMs: 0 };
const CLAUDE_BIN = '/home/u/.local/share/claude/versions/2.1.0';
const claude = (startMs: number, pid = 4242): RunningProcess => ({ pid, comm: 'claude', exe: CLAUDE_BIN, realExe: CLAUDE_BIN, argv: ['claude', '-p', 'fix the test'], startMs });
/** `exec -a claude sleep 999`: argv[0] and the short name say claude; the executable is sleep. */
const EXEC_A: RunningProcess = { pid: 5, comm: 'claude', exe: 'claude', realExe: '/bin/sleep', argv: ['claude', '999'], startMs: 0 };
/** A renamed copy of any binary: `cp /bin/sleep ~/bin/claude`. */
const RENAMED: RunningProcess = { pid: 6, comm: 'claude', exe: '/home/u/bin/claude', realExe: '/home/u/bin/claude', argv: ['/home/u/bin/claude', '999'], startMs: 0 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-live-'));
  clock = Date.now();
  table = [ZSH];
  birth = 0;
});

function plugin(roots: string[], statePath = path.join(dir, '.provian', 'state.json')): ProviderSessionPlugin {
  return new ProviderSessionPlugin({
    roots: () => roots, statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'pw.json')),
    processes: () => table, birthMs: () => birth,
  });
}
async function settle(p: ProviderSessionPlugin): Promise<PluginPE[]> {
  clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); return p.drainPEs();
}

describe('a known AI tool\'s identity, never a directory\'s name', () => {
  it('recognizes AI tools by the real executable in their own install layout, never launchd, systemd, explorer, argv[0] or a bare file name', () => {
    expect(processAiTool(claude(0))).toBe('claude');
    const pkg = (p: string) => p; // script paths given are already real
    expect(processAiTool({ realExe: '/usr/bin/node', argv: ['node', '--env-file', '.env', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'] }, undefined, pkg)).toBe('claude');
    expect(processAiTool({ realExe: 'C:\\Program Files\\nodejs\\node.exe', argv: ['node', 'C:\\Users\\Pat Doe\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', 'exec'] }, undefined, pkg)).toBe('codex');
    expect(processAiTool({ realExe: '/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex', argv: ['codex', 'exec', 'x'] })).toBe('codex');
    expect(processAiTool({ realExe: '/opt/homebrew/Caskroom/claude-code/2.1.0/claude', argv: ['claude'] })).toBe('claude');
    for (const p of [LAUNCHD, SYSTEMD, EXPLORER, ZSH]) expect(processAiTool(p)).toBeNull();
    // RED: the two spoofs — argv[0] (`exec -a claude sleep`) and a renamed copy of a binary.
    expect(processAiTool(EXEC_A)).toBeNull();
    expect(processAiTool(RENAMED)).toBeNull();
    // A process title or argv[0] with no executable path from the OS is unknown, never a tool.
    expect(processAiTool({ argv: ['claude'] })).toBeNull();
    // A runtime's option value inside a tool's package is not the tool, nor is a script elsewhere.
    expect(processAiTool({ realExe: '/usr/bin/node', argv: ['node', '-r', '/usr/lib/node_modules/@anthropic-ai/claude-code/x.js', '/tmp/fake.js'] }, undefined, pkg)).toBeNull();
    expect(processAiTool({ realExe: '/usr/bin/node', argv: ['claude'] }, undefined, pkg)).toBeNull();
    // An npm bin symlink resolves into the package.
    expect(processAiTool({ realExe: '/usr/bin/node', argv: ['node', '/usr/local/bin/claude'] }, undefined, (p) => p === '/usr/local/bin/claude' ? '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js' : p)).toBe('claude');
    expect(aiToolsForStore(['launchd'])).toEqual([]);
    expect(aiToolsForStore(['systemd'])).toEqual([]);
    expect(aiToolsForStore(['explorer'])).toEqual([]);
    expect(aiToolsForStore(['claude'])).toEqual(['claude']);
  });

  it('a record written while the daemon was slow mints when its tool ran throughout; RED: not when the tool started again meanwhile', async () => {
    const root = path.join(dir, '.claude');
    fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
    const file = path.join(root, 'projects', 'p', 'a.jsonl');
    const started = clock - 60_000;
    table = [claude(started)];
    const p = plugin([root]);
    await p.init(observer); await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    birth = clock;
    fs.writeFileSync(file, assistant('msg_0', clock + 1, 'toolu_0') + '\n');
    clock += PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    await settle(p);
    const mid = clock + 40_000;
    fs.appendFileSync(file, assistant('msg_1', mid, 'toolu_1') + '\n');
    clock += SIGHTING_MERGE_GAP_MS + 20_000;
    expect(await settle(p)).toHaveLength(1);
    fs.appendFileSync(file, assistant('msg_2', clock + 40_000, 'toolu_2') + '\n');
    table = [claude(clock + 50_000, 4343)];
    clock += SIGHTING_MERGE_GAP_MS + 20_000;
    p.captureHealth();
    expect(await settle(p)).toHaveLength(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_observed: 1 });
  });

  it('RED: records written into ~/.claude while only `exec -a claude sleep` and a renamed copy run mint nothing', async () => {
    const root = path.join(dir, '.claude');
    fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
    table = [ZSH, EXEC_A, RENAMED];
    const p = plugin([root]);
    await p.init(observer);
    await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    birth = clock;
    fs.writeFileSync(path.join(root, 'projects', 'p', 'a.jsonl'), assistant('msg_s1', clock + 1, 'toolu_s1') + '\n' + assistant('msg_s2', clock + 2, 'toolu_s2') + '\n');
    clock += PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    expect(await settle(p)).toHaveLength(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 2 });
  });

  it('RED: hand-written records in ~/.launchd, ~/.systemd and %USERPROFILE%\\.explorer mint nothing while those programs run', async () => {
    const roots = ['.launchd', '.systemd', '.explorer'].map((d) => path.join(dir, d));
    for (const r of roots) fs.mkdirSync(r, { recursive: true });
    table = [LAUNCHD, SYSTEMD, EXPLORER, ZSH];
    const p = plugin(roots);
    await p.init(observer);
    await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    birth = clock;
    for (const [i, r] of roots.entries()) {
      fs.writeFileSync(path.join(r, 'hand-written.jsonl'), [0, 1, 2].map((k) => assistant(`msg_${i}_${k}`, clock + 1 + k, `toolu_${i}_${k}`)).join('\n') + '\n');
    }
    clock += PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    expect(await settle(p)).toHaveLength(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ not_an_ai_tool_store: 9 });
  });

  it('RED: a hand-written file in ~/.claude mints nothing while no Claude Code process runs (launchd, systemd and explorer do); the same records written while Claude Code runs mint', async () => {
    const root = path.join(dir, '.claude');
    fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
    table = [LAUNCHD, SYSTEMD, EXPLORER, ZSH];
    const p = plugin([root]);
    await p.init(observer);
    await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    birth = clock;
    fs.writeFileSync(path.join(root, 'projects', 'p', 'a.jsonl'), assistant('msg_a', clock + 1, 'toolu_a') + '\n');
    clock += PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    expect(await settle(p)).toHaveLength(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    // Control: Claude Code running.
    table = [ZSH, claude(clock - 1_000)];
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    fs.appendFileSync(path.join(root, 'projects', 'p', 'a.jsonl'), assistant('msg_b', clock + 1, 'toolu_b') + '\n');
    expect(await settle(p)).toHaveLength(1);
  });
});

describe('short headless runs: every tool-calling response mints, once', () => {
  it('a 2-second `claude -p` seen in one sample, exited before the next, mints all its responses; a restart and a copy mint nothing more', async () => {
    const root = path.join(dir, '.claude');
    const proj = path.join(root, 'projects', 'p');
    fs.mkdirSync(proj, { recursive: true });
    const statePath = path.join(dir, '.provian', 'state.json');
    let p = plugin([root], statePath);
    await p.init(observer);
    await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan(); // a sample: not running
    const S = clock + PROVIDER_SESSION_POLL_MS - 500;
    clock = S + 500; // the next sample, half a second into the run
    table = [ZSH, claude(S)];
    await p.rescan();
    birth = S + 200;
    fs.writeFileSync(path.join(proj, 'run.jsonl'), [assistant('msg_1', S + 300, 'toolu_1'), assistant('msg_2', S + 900, 'toolu_2'), assistant('msg_3', S + 1_700, 'toolu_3')].join('\n') + '\n');
    table = [ZSH]; // exited at S + 2 s, before the next sample
    clock = S + 500 + PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    const pes = await settle(p);
    expect(pes.map((x) => x.metadata?.turn_id).length).toBe(3);
    expect(p.captureHealth().refusedNotLive).toEqual({});
    for (const pe of pes) p.onCommitted(pe, 'submitted');
    // A restart reads nothing again; a copy of the run in a new file is the same responses.
    await p.stop();
    p = plugin([root], statePath);
    await p.init(observer);
    await p.start();
    table = [ZSH, claude(clock - 100, 4343)];
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    birth = clock;
    fs.copyFileSync(path.join(proj, 'run.jsonl'), path.join(proj, 'copy.jsonl'));
    expect(await settle(p)).toHaveLength(0);
  });

  it('a 6-second headless run that writes its session file at exit mints every response (RED: by the file\'s birth alone, the first two were refused)', async () => {
    const root = path.join(dir, '.claude');
    const proj = path.join(root, 'projects', 'p');
    fs.mkdirSync(proj, { recursive: true });
    const p = plugin([root]);
    await p.init(observer);
    await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    const P0 = clock;
    const S = P0 + 1_000;
    table = [ZSH, claude(S)];
    clock = P0 + PROVIDER_SESSION_POLL_MS; await p.rescan(); // seen once
    birth = S + 6_000; // the file is written when the run ends
    fs.writeFileSync(path.join(proj, 'run.jsonl'), [assistant('msg_1', S + 500, 'toolu_1'), assistant('msg_2', S + 2_500, 'toolu_2'), assistant('msg_3', S + 4_500, 'toolu_3')].join('\n') + '\n');
    table = [ZSH];
    clock = P0 + 2 * PROVIDER_SESSION_POLL_MS + PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    expect(await settle(p)).toHaveLength(3);
    expect(p.captureHealth().refusedNotLive).toEqual({});
  });

  it('RED: a record timed before the tool process started (by the OS) is not live, though after the sample before it', async () => {
    const root = path.join(dir, '.claude');
    const proj = path.join(root, 'projects', 'p');
    fs.mkdirSync(proj, { recursive: true });
    const p = plugin([root]);
    await p.init(observer);
    await p.start();
    clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
    const P0 = clock;
    const S = P0 + 4_000;
    table = [ZSH, claude(S)];
    clock = P0 + PROVIDER_SESSION_POLL_MS; await p.rescan();
    birth = P0 + 100;
    fs.writeFileSync(path.join(proj, 'early.jsonl'), assistant('msg_early', P0 + 500, 'toolu_early') + '\n' + assistant('msg_live', S + 500, 'toolu_live') + '\n');
    clock += PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
    expect(await settle(p)).toHaveLength(1);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
  });
});

describe('Windows native Claude Code runs a copy of its version binary from .local\\bin\\claude.exe', () => {
  /** A user profile laid out as the native installer leaves it; `launcher` is what sits at .local/bin/claude.exe. */
  function profile(launcher: Buffer, sameTime = true): { exe: string } {
    const home = path.join(dir, 'Users', 'Pat Doe');
    const versions = path.join(home, '.local', 'share', 'claude', 'versions');
    fs.mkdirSync(versions, { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    const version = path.join(versions, '2.1.0');
    fs.writeFileSync(version, Buffer.alloc(4096, 7));
    const exe = path.join(home, '.local', 'bin', 'claude.exe');
    fs.writeFileSync(exe, launcher);
    const t = new Date('2026-11-30T12:00:00Z');
    fs.utimesSync(version, t, t);
    fs.utimesSync(exe, t, sameTime ? t : new Date('2026-12-01T12:00:00Z'));
    return { exe };
  }

  it('the copy counts only while a versions file has its exact size and time; RED: a renamed other binary there does not', () => {
    expect(isClaudeVersionCopy(profile(Buffer.alloc(4096, 7)).exe)).toBe(true);
    fs.rmSync(path.join(dir, 'Users'), { recursive: true, force: true });
    expect(isClaudeVersionCopy(profile(Buffer.from('#!/bin/sleep renamed')).exe)).toBe(false);
    fs.rmSync(path.join(dir, 'Users'), { recursive: true, force: true });
    expect(isClaudeVersionCopy(profile(Buffer.alloc(4096, 7), false).exe)).toBe(false);
    // Windows paths are read with Windows separators.
    const facts = new Map([['C:\\Users\\Pat\\.local\\bin\\claude.exe', { size: 9, mtimeMs: 5 }], ['C:\\Users\\Pat\\.local\\share\\claude\\versions\\2.1.0', { size: 9, mtimeMs: 5 }]]);
    const list = (p: string) => (p === 'C:\\Users\\Pat\\.local\\share\\claude\\versions' ? ['2.1.0'] : []);
    expect(isClaudeVersionCopy('C:\\Users\\Pat\\.local\\bin\\claude.exe', (p) => facts.get(p) ?? null, list)).toBe(true);
    // (Another profile: a verdict is kept per launcher path, size and time.)
    const kim = (p: string) => p.replace('\\Pat\\', '\\Kim\\');
    expect(isClaudeVersionCopy(kim('C:\\Users\\Pat\\.local\\bin\\claude.exe'), (p) => (p.endsWith('2.1.0') ? { size: 8, mtimeMs: 5 } : facts.get(p.replace('\\Kim\\', '\\Pat\\')) ?? null), (p) => list(p.replace('\\Kim\\', '\\Pat\\')))).toBe(false);
  });

  it('its turns mint; RED: with a renamed binary at that path they do not', async () => {
    const root = path.join(dir, '.claude');
    const proj = path.join(root, 'projects', 'p');
    fs.mkdirSync(proj, { recursive: true });
    for (const genuine of [true, false]) {
      fs.rmSync(path.join(dir, 'Users'), { recursive: true, force: true });
      const { exe } = profile(genuine ? Buffer.alloc(4096, 7) : Buffer.from('renamed sleep'));
      expect(processAiTool({ realExe: exe, argv: ['claude'] })).toBe(genuine ? 'claude' : null);
      const p = plugin([root], path.join(dir, '.provian', `state-${genuine}.json`));
      await p.init(observer);
      await p.start();
      table = [ZSH, { pid: 77, comm: 'claude.exe', exe, realExe: exe, argv: ['claude.exe', '-p', 'x'], startMs: clock - 1_000 }];
      clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
      birth = clock;
      fs.writeFileSync(path.join(proj, `w-${genuine}.jsonl`), assistant(`msg_w_${genuine}`, clock + 1, `toolu_w_${genuine}`) + '\n');
      clock += PROVIDER_SESSION_DISCOVERY_MS; await p.rescan();
      expect(await settle(p)).toHaveLength(genuine ? 1 : 0);
      await p.stop();
    }
  });
});
