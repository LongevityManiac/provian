/**
 * A listed AI tool whose work is written but not witnessed is reported, whether or not anyone is
 * watching: its session records hold no tool-calling response the reader recognizes, or its
 * responses are refused because the tool was never seen running. Either clears on the next
 * witnessed response.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, UNREAD_RECORDS_MIN, UNREAD_MIN_MS, NOT_RUNNING_RESPONSES_MIN, NOT_RUNNING_MIN_MS } from './ProviderSessionPlugin';
import { ProgramWitnessRegistry } from '../../program-witness';
import { setOriginPrivacySecret } from '../../origin-privacy';
import { buildCaptureHealthReport } from '../../capture-health';
import type { RunningProcess } from '../../running-programs';

setOriginPrivacySecret('test-device-secret');

const SESSION = '01a25382-00dd-7460-b0b4-f10671bee421';
const R = (n: number) => `call-${String(n).padStart(8, '0')}-f1a1-48fc-939e-68cbbc942220`;

/** One terminal-tool update in the shape Grok Build writes today. */
function acp(atMs: number, update: Record<string, unknown>, method = 'session/update'): string {
  return JSON.stringify({ timestamp: Math.floor(atMs / 1000), timestamp_us: atMs * 1000, method, params: { sessionId: SESSION, update, _meta: { streamStartMs: atMs } } });
}
const toolCall = (id: string, at: number) => acp(at, {
  sessionUpdate: 'tool_call', toolCallId: id, title: 'run_terminal_command', rawInput: { command: 'date' },
  _meta: { 'x.ai/tool': { version: 1, name: 'run_terminal_command', kind: 'execute' } },
});
/** The same update after a vendor change the reader does not know (its method renamed; it still names the call). */
const changedToolCall = (id: string, at: number) => JSON.stringify({ ts: at, event: 'agent.tool', payload: { toolCallId: id, tool: 'run_terminal_command', args: { command: 'date' } } });
/** A record the reader skips that names no call (a phase change), and one carrying earlier calls as history. */
const phase = (at: number) => JSON.stringify({ ts: at, type: 'phase_changed', phase: 'idle' });
const requestHistory = (id: string, at: number) => JSON.stringify({ type: 'api-request-blob', ts: at, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id }] }] });

describe('listed AI tools whose work is written but not witnessed', () => {
  let dir: string, root: string, file: string, statePath: string, clock: number, running: boolean;
  const now = (): number => clock;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-toolwitness-'));
    root = path.join(dir, '.grok');
    fs.mkdirSync(path.join(root, 'sessions', '%2Fwork', SESSION), { recursive: true });
    file = path.join(root, 'sessions', '%2Fwork', SESSION, 'updates.jsonl');
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now(); running = true;
  });
  const make = async (agentLane?: unknown): Promise<ProviderSessionPlugin> => {
    const procs = (): RunningProcess[] => running
      ? [{ pid: 910_001, comm: 'grok', realExe: path.join(dir, '.grok', 'downloads', 'grok-1.0.106-macos-aarch64'), argv: ['grok'] }] : [];
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')), processes: procs, tableStores: () => [], ...(agentLane ? { agentLane: agentLane as never } : {}) });
    await p.init({ observerDeviceWitness: () => null, log: () => undefined } as never);
    return p;
  };
  const append = (lines: string[]) => fs.appendFileSync(file, lines.join('\n') + '\n');
  const pass = async (p: ProviderSessionPlugin) => { clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); };

  it('records the reader does not recognize, enough of them for long enough, report the tool as unread; a witnessed response clears it', async () => {
    const p = await make();
    const half = UNREAD_RECORDS_MIN / 2;
    append(Array.from({ length: half }, (_, i) => changedToolCall(R(i), clock + 100 + i)));
    clock += 200; await pass(p);
    expect(p.unwitnessedTools()).toEqual([]);
    // RED boundary: as many records again, but not yet for long enough.
    append(Array.from({ length: half }, (_, i) => changedToolCall(R(100 + i), clock + 100 + i)));
    clock += 200; await pass(p);
    expect(p.unwitnessedTools()).toEqual([]);
    const since = JSON.parse(fs.readFileSync(statePath, 'utf8')).toolWitness.grok.unreadSince as number;
    clock = since + UNREAD_MIN_MS + 1_000;
    append([changedToolCall(R(500), clock)]); await pass(p);
    expect(p.unwitnessedTools()).toEqual([{ tool: 'grok', reason: 'records_unread', since_ms: since }]);
    // The tool's work is witnessed again: the fault clears.
    append([toolCall(`${R(900)}-0`, clock + 100)]);
    clock += 200; await pass(p);
    expect(p.drainPEs()).toHaveLength(1);
    expect(p.unwitnessedTools()).toEqual([]);
  });

  it('RED: a burst of unread records followed by an idle tool never reports: the records must keep arriving', async () => {
    const p = await make();
    append(Array.from({ length: UNREAD_RECORDS_MIN * 2 }, (_, i) => changedToolCall(R(i), clock + 100 + i)));
    clock += 200; await pass(p);
    for (let k = 0; k < 6; k++) { clock += UNREAD_MIN_MS; await pass(p); }
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).toolWitness.grok.unread).toBe(UNREAD_RECORDS_MIN * 2);
    expect(p.unwitnessedTools()).toEqual([]);
  });

  it('RED: records that name no call, and request records carrying earlier calls as history, never count', async () => {
    const p = await make();
    for (let k = 0; k < 4; k++) {
      append([...Array.from({ length: UNREAD_RECORDS_MIN }, (_, i) => phase(clock + 100 + i)), ...Array.from({ length: UNREAD_RECORDS_MIN }, (_, i) => requestHistory(R(k * 100 + i), clock + 200 + i))]);
      clock += UNREAD_MIN_MS; await pass(p);
    }
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).toolWitness.grok.unread).toBe(0);
    expect(p.unwitnessedTools()).toEqual([]);
  });

  const tripUnread = async (p: ProviderSessionPlugin): Promise<void> => {
    append(Array.from({ length: UNREAD_RECORDS_MIN }, (_, i) => changedToolCall(R(i), clock + 100 + i)));
    clock += 200; await pass(p);
    clock += UNREAD_MIN_MS + 1_000;
    append([changedToolCall(R(500), clock)]); await pass(p);
    expect(p.unwitnessedTools().map(u => u.reason)).toEqual(['records_unread']);
  };

  it('a lane that stands down forgets what it counted against each tool', async () => {
    let unreadable = false;
    const p = await make({ record: () => (unreadable ? 'unreadable' : null), claim: () => false, isAgentStore: () => false, moveHere: () => null });
    await tripUnread(p);
    unreadable = true;
    await p.rescan(); clock += 24 * 60 * 60_000; await p.rescan();
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).stoodDown).toBe(true);
    expect(p.unwitnessedTools()).toEqual([]);
    // Readable again: it starts afresh, nothing carried over.
    unreadable = false; await p.rescan();
    expect(p.unwitnessedTools()).toEqual([]);
  });

  it('a tool set up on another lane is no longer judged here', async () => {
    const p = await make();
    await tripUnread(p);
    fs.writeFileSync(path.join(dir, '.provian', 'program-witnesses.json'), JSON.stringify([{ program: 'grok', processNames: ['grok'], lane: 'otel', setupAtMs: clock - 1, baseline: {} }]));
    await p.rescan();
    expect(p.unwitnessedTools()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).toolWitness?.grok).toBeUndefined();
  });

  it('a store moved to another lane is forgotten for a table store too (Grok Build desktop)', async () => {
    const appSupport = path.join(dir, 'Library', 'Application Support');
    const db = path.join(appSupport, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const counted = { 'grok-build': { unread: 0, notRunning: NOT_RUNNING_RESPONSES_MIN, notRunningSince: clock - NOT_RUNNING_MIN_MS - 1, lastReadAt: clock } };
    fs.writeFileSync(statePath, JSON.stringify({ watermark: clock - 1, files: {}, pending: {}, toolWitness: counted }));
    const reg = path.join(dir, '.provian', 'program-witnesses.json');
    const p = new ProviderSessionPlugin({ roots: () => [appSupport], statePath, now, registry: new ProgramWitnessRegistry(reg), processes: () => [], tableStores: () => [db] });
    await p.init({ observerDeviceWitness: () => null, log: () => undefined } as never);
    // RED control: still on this lane, the count stands.
    await p.rescan();
    expect(p.unwitnessedTools()).toEqual([{ tool: 'grok-build', reason: 'not_seen_running', since_ms: counted['grok-build'].notRunningSince }]);
    fs.writeFileSync(reg, JSON.stringify([{ program: 'grok-build', processNames: ['cursor'], lane: 'model_proxy', setupAtMs: clock - 1, baseline: {} }]));
    await p.rescan();
    expect(p.unwitnessedTools()).toEqual([]);
  });

  const progress = (id: string, at: number) => acp(at, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'still running' } }] });
  const longCommand = async (progressOf: string): Promise<ProviderSessionPlugin> => {
    const p = await make();
    const id = `${R(700)}-0`;
    append([toolCall(id, clock + 100)]);
    clock += 200; await pass(p);
    for (let k = 0; k < 6; k++) {
      append(Array.from({ length: UNREAD_RECORDS_MIN / 2 }, (_, i) => progress(progressOf === 'own' ? id : `${R(800)}-0`, clock + 100 + i)));
      clock += 200; await pass(p); clock += UNREAD_MIN_MS / 3;
    }
    return p;
  };
  it('a healthy command that streams progress for longer than the window is never unread: its updates refer to a call already read', async () => {
    const p = await longCommand('own');
    expect(p.drainPEs()).toHaveLength(1);
    expect(p.unwitnessedTools()).toEqual([]);
  }, 30_000);
  it('RED: the same progress about a call no response was read for is unread', async () => {
    const p = await longCommand('unknown');
    expect(p.unwitnessedTools().map(u => [u.tool, u.reason])).toEqual([['grok', 'records_unread']]);
  }, 30_000);

  it('RED: the same number of recognized records, with tool-calling responses among them, is never unread', async () => {
    const p = await make();
    for (let k = 0; k < 4; k++) {
      append([toolCall(`${R(k)}-0`, clock + 100), ...Array.from({ length: UNREAD_RECORDS_MIN / 2 }, (_, i) => acp(clock + 101 + i, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } }))]);
      clock += UNREAD_MIN_MS / 2; await pass(p);
    }
    expect(p.unwitnessedTools()).toEqual([]);
  });

  it('responses refused because the tool was never seen running report it as not seen running; one witnessed response clears it', async () => {
    running = false;
    const p = await make();
    const start = clock;
    // The first is timed before the lane ever looked for the tool (not observed): that never counts.
    for (let k = 0; k <= NOT_RUNNING_RESPONSES_MIN; k++) {
      append([toolCall(`${R(k)}-0`, clock + 100)]);
      clock += NOT_RUNNING_MIN_MS / 2; await pass(p);
      if (k === NOT_RUNNING_RESPONSES_MIN - 1) expect(p.unwitnessedTools()).toEqual([]);
    }
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_observed: 1, program_not_running: NOT_RUNNING_RESPONSES_MIN });
    expect(p.drainPEs()).toHaveLength(0);
    const got = p.unwitnessedTools();
    expect(got.map(u => [u.tool, u.reason])).toEqual([['grok', 'not_seen_running']]);
    expect(got[0].since_ms).toBeGreaterThan(start);
    running = true;
    await p.rescan();
    append([toolCall(`${R(50)}-0`, clock + 100)]);
    clock += 200; await pass(p);
    expect(p.drainPEs()).toHaveLength(1);
    expect(p.unwitnessedTools()).toEqual([]);
  });

  it('the health report carries listed tools by name and reason only, refusing anything else', () => {
    const report = buildCaptureHealthReport({
      harnesses: [], cursorTotal: 0, lastVerdictAtMs: null, lastVerdict: 'idle', lastCaptureAtMs: null, sqliteReadable: true, nowMs: 1_000_000,
      unwitnessedTools: [
        { tool: 'grok', reason: 'records_unread', since_ms: 900_000 },
        { tool: 'Bad Name', reason: 'records_unread', since_ms: 900_000 },
        { tool: 'codex', reason: 'other' as never, since_ms: 900_000 },
        { tool: 'claude', reason: 'not_seen_running', since_ms: -1 },
      ],
    });
    expect(report.unwitnessed_tools).toEqual([{ tool: 'grok', reason: 'records_unread', since_ms: 900_000 }]);
  });
});

describe('Claude Code: a call block the reader no longer knows, inside a message it still reads', () => {
  let dir: string, file: string, statePath: string, clock: number;
  const now = (): number => clock;
  const iso = (ms: number) => new Date(ms).toISOString();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-toolwitness-claude-'));
    fs.mkdirSync(path.join(dir, '.claude', 'projects', 'p'), { recursive: true });
    file = path.join(dir, '.claude', 'projects', 'p', 's.jsonl');
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now();
  });
  const make = async (): Promise<ProviderSessionPlugin> => {
    const procs = (): RunningProcess[] => [{ pid: 910_002, comm: 'claude', realExe: path.join(dir, '.local', 'share', 'claude', 'versions', '2.1.330'), argv: ['claude'] }];
    const p = new ProviderSessionPlugin({ roots: () => [path.join(dir, '.claude')], statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')), processes: procs, tableStores: () => [] });
    await p.init({ observerDeviceWitness: () => null, log: () => undefined } as never);
    return p;
  };
  /** An assistant message as Claude Code writes it, its call block typed `block`. */
  const assistant = (id: string, at: number, block: string) => JSON.stringify({ type: 'assistant', timestamp: iso(at), cwd: path.join(dir, 'repo'), message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: block, id: `toolu_${id}`, name: 'Bash', input: {} }], usage: { input_tokens: 10, output_tokens: 5 } } });
  const pass = async (p: ProviderSessionPlugin) => { clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); };
  const run = async (block: string) => {
    const p = await make();
    await p.rescan();
    for (let k = 0; k < 4; k++) {
      fs.appendFileSync(file, Array.from({ length: UNREAD_RECORDS_MIN / 2 }, (_, i) => assistant(`m${k}_${i}`, clock + 100 + i, block)).join('\n') + '\n');
      await pass(p); clock += UNREAD_MIN_MS / 2;
    }
    return p;
  };
  it('a renamed call block (the message still read, no call found in it) reports Claude Code as unread', async () => {
    const p = await run('tool_call');
    expect(p.drainPEs()).toHaveLength(0);
    expect(p.unwitnessedTools().map(u => [u.tool, u.reason])).toEqual([['claude', 'records_unread']]);
  }, 30_000);
  it('RED: the same messages with the call block it knows mint, and are never unread', async () => {
    const p = await run('tool_use');
    expect(p.drainPEs().length).toBeGreaterThan(0);
    expect(p.unwitnessedTools()).toEqual([]);
  }, 30_000);
});
