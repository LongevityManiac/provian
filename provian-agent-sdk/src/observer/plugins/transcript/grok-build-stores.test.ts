/**
 * Grok Build's two session stores: its terminal tool's Agent Client Protocol `updates.jsonl`, and its
 * desktop app's SQLite conversation table (`state.vscdb`, `bubbleId:` rows). Each model response that
 * calls a tool mints once; every other record never does.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readProviderRecord, grokBuildResponseId } from './provider-formats';
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, recordTime, grokBuildDesktopStores } from './ProviderSessionPlugin';
import { sqliteAvailability } from './record-store';
import { ProgramWitnessRegistry } from '../../program-witness';
import { setOriginPrivacySecret } from '../../origin-privacy';
import { KNOWN_AI_TOOLS, processAiTool } from '../../ai-tools';
import type { RunningProcess } from '../../running-programs';
import type { PluginPE } from '../../types';

setOriginPrivacySecret('test-device-secret');

const SENTINEL = 'PRIVACY_SENTINEL_DO_NOT_EMIT';
const R1 = 'call-d7544bc3-f1a1-48fc-939e-68cbbc942220';
const R2 = 'call-5378fd1a-1daf-440f-9a2f-c937f6880a2a';
const SESSION = '01a25382-00dd-7460-b0b4-f10671bee421';

/** One terminal-tool update, timed to the microsecond (its whole-second `timestamp` beside it). */
function acp(atMs: number, update: Record<string, unknown>, streamStartMs = atMs): string {
  return JSON.stringify({
    timestamp: Math.floor(atMs / 1000), timestamp_us: atMs * 1000, method: 'session/update',
    params: { sessionId: SESSION, update, _meta: { eventId: `${SESSION}-1`, agentTimestampMs: atMs, streamStartMs } },
  });
}
const toolCall = (id: string, at: number, stream = at) => acp(at, {
  sessionUpdate: 'tool_call', toolCallId: id, title: 'run_terminal_command', rawInput: { command: SENTINEL, description: SENTINEL },
  _meta: { 'x.ai/tool': { version: 1, name: 'run_terminal_command', kind: 'execute', namespace: 'grok_build' } },
}, stream);
const toolDone = (id: string, at: number) => acp(at, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: { output_for_prompt: SENTINEL } });
const userMsg = (at: number) => acp(at, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: SENTINEL }, _meta: { modelId: 'grok-4.7' } });

/** The id the desktop app stores for a call: the call id, then its function-call id on a second line. */
const FC = 'fc_1db2831d-6d60-440c-be4e-271a8bbae8ac';
const desk = (id: string): string => { const n = id.split('-').pop(); return /^call-/.test(id) ? `${id}\n${FC}_${n}` : id; };
/** One desktop conversation step. */
const toolStep = (id: string, status: string, completedAtMs: number) => ({
  _v: 3, type: 2, bubbleId: `b-${id}`, createdAt: new Date(completedAtMs - 500).toISOString(), capabilityType: 15,
  toolFormerData: { tool: 15, toolCallId: desk(id), status, name: 'run_terminal_command_v2', params: JSON.stringify({ command: SENTINEL }), result: SENTINEL },
  startedAtMs: completedAtMs - 500, ...(status === 'completed' ? { completedAtMs } : {}),
});
const textStep = (at: number) => ({ _v: 3, type: 2, bubbleId: `t-${at}`, createdAt: new Date(at).toISOString(), text: SENTINEL, startedAtMs: at });
const userStep = (at: number) => ({ _v: 3, type: 1, bubbleId: `u-${at}`, createdAt: new Date(at).toISOString(), text: SENTINEL, modelInfo: { modelName: 'grok-4.7' } });

describe('Grok Build records', () => {
  it('a terminal-tool tool_call is one call of the response its call-<uuid> names; nothing else in updates.jsonl is', () => {
    const r = readProviderRecord(JSON.parse(toolCall(`${R1}-0`, 1_000)));
    expect(r.kind).toBe('response');
    if (r.kind !== 'response') return;
    expect([r.response.format, r.response.provider, r.response.responseId, r.response.item]).toEqual(['acp_tool_call', 'xai', R1, false]);
    expect(r.response.calls.map(c => [c.id, c.name])).toEqual([[`${R1}-0`, 'run_terminal_command']]);
    // RED: the call's later updates, the user's message and the agent's text are not responses.
    expect(readProviderRecord(JSON.parse(toolDone(`${R1}-0`, 1_001))).kind).toBe('other');
    expect(readProviderRecord(JSON.parse(userMsg(999)))).toMatchObject({ kind: 'other', model: 'grok-4.7' });
    expect(readProviderRecord(JSON.parse(acp(1_002, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: SENTINEL } }))).kind).toBe('other');
  });

  it('a desktop step is a response only once its tool step finished', () => {
    const done = readProviderRecord(toolStep(`${R2}-1`, 'completed', 5_000));
    expect(done.kind === 'response' && [done.response.format, done.response.responseId, done.response.calls[0].name]).toEqual(['grok_build_desktop', R2, 'run_terminal_command_v2']);
    // RED: a step still running, a text step and the user's step are not responses; text ends a call-by-call response.
    expect(readProviderRecord(toolStep(`${R2}-1`, 'running', 5_000)).kind).toBe('other');
    expect(readProviderRecord(textStep(5_001))).toMatchObject({ kind: 'other', boundary: true });
    expect(readProviderRecord(userStep(4_000))).toMatchObject({ kind: 'other', model: 'grok-4.7', boundary: false });
  });

  it('the response id is the shared call-<uuid>; another id scheme leaves the call to be grouped item by item', () => {
    expect(grokBuildResponseId(`${R1}-12`)).toBe(R1);
    // The desktop app's real id: the call id, then its function-call id on a second line.
    expect(grokBuildResponseId(`${R2}-0\n${FC}_0`)).toBe(R2);
    expect(grokBuildResponseId(`toolu_01ABC\n${FC}_3`)).toBe(FC);
    const real = readProviderRecord(toolStep(`${R2}-0`, 'completed', 5_000));
    expect(real.kind === 'response' && [real.response.responseId, real.response.calls[0].id, real.response.item]).toEqual([R2, `${R2}-0`, false]);
    expect(grokBuildResponseId('toolu_01ABC')).toBeNull();
    const other = readProviderRecord(toolStep('toolu_01ABC', 'completed', 5_000));
    expect(other.kind === 'response' && [other.response.provider, other.response.responseId, other.response.item]).toEqual(['anthropic', null, true]);
  });

  it('records are timed to the millisecond: the update\'s microseconds, a finished step\'s completion', () => {
    expect(recordTime(JSON.parse(toolCall(`${R1}-0`, 1_796_697_360_655)))).toBe(1_796_697_360_655);
    expect(recordTime(toolStep(`${R2}-0`, 'completed', 1_796_697_441_661))).toBe(1_796_697_441_661);
    // RED: a step with no completion time falls back to its creation time, never to "now".
    expect(recordTime(toolStep(`${R2}-0`, 'running', 1_796_697_441_661))).toBe(1_796_697_441_161);
  });

  it('Grok Build\'s processes are recognized only inside their own install layout', () => {
    expect(processAiTool({ realExe: '/Users/u/.grok/downloads/grok-1.0.106-macos-aarch64', argv: ['grok'] })).toBe('grok');
    expect(processAiTool({ realExe: '/Applications/Cursor.app/Contents/MacOS/Cursor', argv: ['Cursor'] })).toBe('grok-build');
    expect(processAiTool({ realExe: '/Applications/Grok Build.app/Contents/MacOS/Grok Build', argv: ['Grok Build'] })).toBe('grok-build');
    expect(processAiTool({ realExe: 'C:\\Users\\u\\AppData\\Local\\Programs\\cursor\\Cursor.exe', argv: ['Cursor.exe'] })).toBe('grok-build');
    // RED: the same names anywhere else, and the app's helpers, are no tool.
    expect(processAiTool({ realExe: '/tmp/grok-1.0.106-macos-aarch64', argv: ['grok'] })).toBeNull();
    expect(processAiTool({ realExe: '/usr/local/bin/Cursor', argv: ['Cursor'] })).toBeNull();
    expect(processAiTool({ realExe: '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)', argv: ['x'] })).toBeNull();
    // The desktop store's location belongs to the desktop app.
    expect(KNOWN_AI_TOOLS.find(t => t.tool === 'grok-build')?.stores).toContain('cursor');
    expect(grokBuildDesktopStores('/Users/u', 'darwin')[0]).toBe('/Users/u/Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  });
});

function fakeObserver(): never {
  return { observerDeviceWitness: () => null, log: () => undefined } as never;
}

describe('Grok Build terminal tool: updates.jsonl mints once per tool-calling response', () => {
  let dir: string, root: string, statePath: string, clock: number;
  const now = (): number => clock;
  const grokRunning = (on: () => boolean) => (): RunningProcess[] => on()
    ? [{ pid: 910_001, comm: 'grok', realExe: path.join(dir, '.grok', 'downloads', 'grok-1.0.106-macos-aarch64'), argv: ['grok'] }]
    : [];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-grokbuild-'));
    root = path.join(dir, '.grok');
    fs.mkdirSync(path.join(root, 'sessions', '%2Fwork', SESSION), { recursive: true });
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now();
  });
  const make = async (running: () => boolean): Promise<ProviderSessionPlugin> => {
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')), processes: grokRunning(running), tableStores: () => [] });
    await p.init(fakeObserver());
    return p;
  };
  const write = (lines: string[]) => fs.writeFileSync(path.join(root, 'sessions', '%2Fwork', SESSION, 'updates.jsonl'), lines.join('\n') + '\n');
  const settle = async (p: ProviderSessionPlugin): Promise<PluginPE[]> => { clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); return p.drainPEs(); };

  it('two calls of one response mint one PE; the next response mints its own; nothing mints twice', async () => {
    const p = await make(() => true);
    const t = clock + 1_000;
    write([
      userMsg(t),
      toolCall(`${R1}-0`, t + 10, t + 5), toolCall(`${R1}-1`, t + 11, t + 5),
      toolDone(`${R1}-0`, t + 20), toolDone(`${R1}-1`, t + 21),
      toolCall(`${R2}-0`, t + 40, t + 30), toolDone(`${R2}-0`, t + 50),
      acp(t + 60, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: SENTINEL } }),
    ]);
    clock = t + 100;
    const pes = await settle(p);
    expect(pes.map(x => [x.metadata?.capture_format, x.metadata?.provider, x.metadata?.tool_count])).toEqual([['acp_tool_call', 'xai', 2], ['acp_tool_call', 'xai', 1]]);
    expect(pes[0].metadata?.harness).toBe('grok');
    expect(pes[0].metadata?.model_usage).toBeTruthy();
    expect(JSON.stringify(pes)).not.toContain(SENTINEL);
    clock += RESPONSE_SETTLE_MS * 3; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('RED: with no Grok Build process running when the calls were written, nothing mints', async () => {
    const p = await make(() => false);
    const t = clock + 1_000;
    write([toolCall(`${R1}-0`, t + 10), toolDone(`${R1}-0`, t + 20)]);
    clock = t + 100;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a store holding only call updates (no tool_call) mints nothing', async () => {
    const p = await make(() => true);
    const t = clock + 1_000;
    write([toolDone(`${R1}-0`, t + 20), toolDone(`${R1}-1`, t + 21)]);
    clock = t + 100;
    expect(await settle(p)).toHaveLength(0);
  });
});

type Db = { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): unknown }; close(): void };
const sqlite = sqliteAvailability().available;

describe.skipIf(!sqlite)('Grok Build desktop app: its SQLite conversation rows mint once per tool-calling response', () => {
  let dir: string, appSupport: string, db: string, statePath: string, clock: number, running: boolean;
  const now = (): number => clock;
  const open = (): Db => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => Db };
    return new DatabaseSync(db);
  };
  const put = (key: string, value: unknown) => { const h = open(); try { h.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, JSON.stringify(value)); } finally { h.close(); } };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-grokdesk-'));
    appSupport = path.join(dir, 'Library', 'Application Support');
    db = path.join(appSupport, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    const h = open();
    h.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB); CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);');
    h.close();
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now(); running = true;
  });
  const make = async (tables: () => string[] = () => [db]): Promise<ProviderSessionPlugin> => {
    const procs = (): RunningProcess[] => running ? [{ pid: 920_001, comm: 'Cursor', realExe: '/Applications/Cursor.app/Contents/MacOS/Cursor', argv: ['Cursor'] }] : [];
    const p = new ProviderSessionPlugin({ roots: () => [appSupport], statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')), processes: procs, tableStores: tables });
    await p.init(fakeObserver());
    return p;
  };
  const settle = async (p: ProviderSessionPlugin): Promise<PluginPE[]> => { clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); return p.drainPEs(); };
  const C = 'composerData-1';

  it('reads only rows written after it first saw the table, one PE per response, a replaced last row included', async () => {
    put(`bubbleId:${C}:old`, toolStep(`${R1}-9`, 'completed', clock - 5_000)); // history: never read
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    put(`bubbleId:${C}:u1`, userStep(t));
    put(`bubbleId:${C}:s1`, toolStep(`${R1}-0`, 'running', t + 100));
    clock = t + 150; await p.rescan();
    // The same step replaced finished: the table's last row, so it keeps its row id.
    put(`bubbleId:${C}:s1`, toolStep(`${R1}-0`, 'completed', t + 200));
    put(`bubbleId:${C}:s2`, textStep(t + 300));
    clock = t + 400;
    let pes = await settle(p);
    expect(pes.map(x => [x.metadata?.capture_format, x.metadata?.harness, x.metadata?.tool_count, x.metadata?.tool_names])).toEqual([['grok_build_desktop', 'grok-build', 1, ['run_terminal_command_v2']]]);
    expect(JSON.stringify(pes)).not.toContain(SENTINEL);
    // A second response calling two tools: one PE. Rewriting a finished step changes nothing.
    put(`bubbleId:${C}:s3`, toolStep(`${R2}-0`, 'completed', clock + 100));
    put(`bubbleId:${C}:s4`, toolStep(`${R2}-1`, 'completed', clock + 120));
    put(`bubbleId:${C}:s1`, toolStep(`${R1}-0`, 'completed', t + 200));
    clock += 200;
    pes = await settle(p);
    expect(pes.map(x => x.metadata?.tool_count)).toEqual([2]);
    clock += RESPONSE_SETTLE_MS * 3; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('a turn of three tool-calling responses in a row (the real desktop shape: a new call-<uuid> per response, its step number counting across the turn) mints three', async () => {
    const R3 = 'call-a2f85461-a61c-4471-9ee5-9d00f9c6b4a7';
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    put(`bubbleId:${C}:u`, userStep(t));
    put(`bubbleId:${C}:th1`, { ...textStep(t + 50), thinking: { text: SENTINEL } });
    put(`bubbleId:${C}:x1`, textStep(t + 60));
    put(`bubbleId:${C}:k1`, toolStep(`${R1}-0`, 'completed', t + 100));
    put(`bubbleId:${C}:th2`, { ...textStep(t + 150), thinking: { text: SENTINEL } });
    put(`bubbleId:${C}:x2`, textStep(t + 160));
    put(`bubbleId:${C}:k2`, toolStep(`${R2}-1`, 'completed', t + 200));
    put(`bubbleId:${C}:th3`, { ...textStep(t + 250), thinking: { text: SENTINEL } });
    put(`bubbleId:${C}:k3`, toolStep(`${R3}-2`, 'completed', t + 300));
    put(`bubbleId:${C}:x3`, textStep(t + 350));
    clock = t + 400;
    const pes = await settle(p);
    expect(pes.map(x => [x.metadata?.harness, x.metadata?.tool_count])).toEqual([['grok-build', 1], ['grok-build', 1], ['grok-build', 1]]);
    expect(new Set(pes.map(x => x.metadata?.turn_id)).size).toBe(3);
  });

  it('a table first seen by an earlier release (its saved label "cursor") names its records grok-build', async () => {
    const first = await make();
    await first.rescan();
    await first.stop();
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { tables: Record<string, { label: string }> };
    for (const k of Object.keys(saved.tables)) saved.tables[k].label = 'cursor';
    fs.writeFileSync(statePath, JSON.stringify(saved));
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    put(`bubbleId:${C}:a`, toolStep(`${R1}-0`, 'completed', t + 100));
    put(`bubbleId:${C}:b`, textStep(t + 200));
    clock = t + 300;
    const pes = await settle(p);
    // RED (before): the saved store label named the record "cursor".
    expect(pes.map(x => [x.metadata?.harness, x.metadata?.program])).toEqual([['grok-build', 'grok-build']]);
  });

  it('two calls of one response finished more than the settle time apart mint once', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    put(`bubbleId:${C}:a`, toolStep(`${R1}-0`, 'completed', t + 100));
    clock = t + 200;
    let pes = await settle(p);
    expect(pes.map(x => x.metadata?.tool_count)).toEqual([1]);
    // The second call (waiting on the person, say) finishes long after the first was minted.
    clock += 5_000;
    put(`bubbleId:${C}:b`, toolStep(`${R1}-1`, 'completed', clock + 100));
    put(`bubbleId:${C}:c`, textStep(clock + 200));
    clock += 300;
    pes = await settle(p);
    expect(pes).toHaveLength(0);
  });

  it('a response still open when the daemon restarts is read again and mints once', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    put(`bubbleId:${C}:a`, toolStep(`${R1}-0`, 'completed', t + 100));
    clock = t + 200; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    await p.stop();
    const q = await make();
    clock += 10; await q.rescan();
    const pes = await settle(q);
    expect(pes.map(x => x.metadata?.tool_count)).toEqual([1]);
    clock += RESPONSE_SETTLE_MS * 3; await q.rescan(); await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
  });

  it('after the table\'s last rows are deleted, new rows (taking lower ids) are still read', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    for (let i = 0; i < 5; i++) put(`bubbleId:old-chat:${i}`, textStep(t + i));
    clock = t + 100; await p.rescan();
    const h = open(); try { h.exec("DELETE FROM cursorDiskKV WHERE key LIKE 'bubbleId:old-chat:%'"); } finally { h.close(); }
    clock += 1_000; await p.rescan();
    put(`bubbleId:${C}:a`, toolStep(`${R2}-0`, 'completed', clock + 100));
    clock += 200;
    const pes = await settle(p);
    expect(pes.map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: deleting the latest rows never reads back into what the table held when first seen', async () => {
    // The app is seen running before the lane first sees its table; a step finished in between is
    // history (live and sighted, yet before the first sight), and must never be read.
    let seeTable = false;
    const p = await make(() => seeTable ? [db] : []);
    await p.rescan();
    clock += 2_000; await p.rescan();
    put(`bubbleId:${C}:pre`, toolStep(`${R1}-0`, 'completed', clock - 500));
    seeTable = true; clock += 1_000; await p.rescan();
    const t = clock + 1_000;
    for (let i = 0; i < 3; i++) put(`bubbleId:old-chat:${i}`, textStep(t + i));
    clock = t + 100; await p.rescan();
    const h = open(); try { h.exec("DELETE FROM cursorDiskKV WHERE key LIKE 'bubbleId:old-chat:%'"); } finally { h.close(); }
    clock += 1_000;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a step finished before the lane first saw the table never mints, even when the app replaces its row later', async () => {
    let seeTable = false;
    const p = await make(() => seeTable ? [db] : []);
    await p.rescan();
    clock += 2_000; await p.rescan();
    put(`bubbleId:${C}:pre`, toolStep(`${R1}-0`, 'completed', clock - 500));
    seeTable = true; clock += 1_000; await p.rescan();
    // The app rewrites that step's row (a field changed): it comes back as the table's newest row.
    put(`bubbleId:${C}:pre`, { ...toolStep(`${R1}-0`, 'completed', clock - 1_500), userDecision: 'accepted' });
    clock += 1_000;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: steps written while the desktop app was not running never mint', async () => {
    const p = await make();
    await p.rescan();
    running = false;
    clock += 1_000; await p.rescan();
    put(`bubbleId:${C}:s1`, toolStep(`${R1}-0`, 'completed', clock + 100));
    clock += 200;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a finished step timed before the previous read (less the write lag) never mints', async () => {
    const p = await make();
    await p.rescan();
    clock += 1_000; await p.rescan();
    put(`bubbleId:${C}:s1`, toolStep(`${R1}-0`, 'completed', clock - 11 * 60_000));
    clock += 200;
    expect(await settle(p)).toHaveLength(0);
  });
});
