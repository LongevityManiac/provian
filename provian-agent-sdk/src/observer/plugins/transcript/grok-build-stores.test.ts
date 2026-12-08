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
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, recordTime, grokBuildDesktopStores, AGENT_HOST_PASS_GAP_MS } from './ProviderSessionPlugin';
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

type Db = { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] }; close(): void };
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

describe.skipIf(!sqlite)('Grok Build desktop agent host: one SQLite file per chat, each tool-calling message mints once', () => {
  let dir: string, appSupport: string, hostDir: string, table: string, statePath: string, clock: number, running: boolean;
  const now = (): number => clock;
  const openDb = (file: string): Db => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => Db };
    return new DatabaseSync(file);
  };
  const schema = 'CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB); CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);';
  /** A chat file as the agent host writes it: its manifest (creation time) and listing (last write). */
  const chat = (id: string, createdAtMs: number, origin = 'host-native') => {
    const file = path.join(hostDir, id, 'session.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const h = openDb(file);
    try {
      h.exec(schema);
      h.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('agentHost:sessionManifest', JSON.stringify({ manifestVersion: 2, sessionId: id, origin, createdAtMs }));
    } finally { h.close(); }
    let n = 0;
    return {
      file,
      /** Append one message: its blob, then the prompt row naming it, then the session's last-write time. */
      add(message: unknown, updatedAtMs: number | null) {
        const text = JSON.stringify(message);
        const digest = require('crypto').createHash('sha256').update(text).digest() as Buffer;
        const g = openDb(file);
        try {
          g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('agentKv:blob:' + digest.toString('hex'), Buffer.from(text));
          g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentHost:prompt:${String(n++).padStart(12, '0')}`, digest);
          if (updatedAtMs !== null) g.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('agentHost:listingProjection', JSON.stringify({ title: SENTINEL, updatedAtMs }));
        } finally { g.close(); }
      },
      /** The app writes the row numbered `at` again (a replaced row: a new rowid), naming `message`. */
      rewrite(at: number, message: unknown, updatedAtMs: number) {
        const text = JSON.stringify(message);
        const digest = require('crypto').createHash('sha256').update(text).digest() as Buffer;
        const g = openDb(file);
        try {
          g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('agentKv:blob:' + digest.toString('hex'), Buffer.from(text));
          g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentHost:prompt:${String(at).padStart(12, '0')}`, digest);
          g.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('agentHost:listingProjection', JSON.stringify({ title: SENTINEL, updatedAtMs }));
        } finally { g.close(); }
      },
      /** The app inserts `count` messages before message `at`: those from `at` on move up by `count`. */
      insertBefore(at: number, messages: unknown[], updatedAtMs: number) {
        const g = openDb(file);
        try {
          const rows = g.prepare("SELECT key AS k, value AS v FROM cursorDiskKV WHERE key LIKE 'agentHost:prompt:%' AND CAST(substr(key, 18) AS INTEGER) >= ? ORDER BY key DESC").all(at) as Array<{ k: string; v: Uint8Array }>;
          for (const r of rows) {
            const m = Number(r.k.slice(17));
            g.prepare('DELETE FROM cursorDiskKV WHERE key = ?').run(r.k);
            g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentHost:prompt:${String(m + messages.length).padStart(12, '0')}`, r.v);
          }
          messages.forEach((message, i) => {
            const text = JSON.stringify(message);
            const digest = require('crypto').createHash('sha256').update(text).digest() as Buffer;
            g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('agentKv:blob:' + digest.toString('hex'), Buffer.from(text));
            g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentHost:prompt:${String(at + i).padStart(12, '0')}`, digest);
          });
          g.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('agentHost:listingProjection', JSON.stringify({ title: SENTINEL, updatedAtMs }));
        } finally { g.close(); }
        n += messages.length;
      },
      /** The app cuts the chat back to its first `keep` messages (an edited earlier prompt): the next is numbered `keep`. */
      truncate(keep: number) {
        const g = openDb(file);
        try { g.prepare("DELETE FROM cursorDiskKV WHERE key LIKE 'agentHost:prompt:%' AND CAST(substr(key, 18) AS INTEGER) >= ?").run(keep); } finally { g.close(); }
        n = keep;
      },
    };
  };
  const user = () => ({ role: 'user', content: [{ type: 'text', text: SENTINEL }], id: 'u', providerOptions: { cursor: {} } });
  /** An assistant message calling `calls` (each a `call-<uuid>-<n>` id) with the app's model and id scheme. */
  const assistant = (calls: string[], model = 'grok-4.7-high-fast') => ({
    role: 'assistant', id: `msg-${calls[0] ?? 'final'}`,
    content: [
      { type: 'reasoning', text: '', signature: SENTINEL, providerOptions: { cursor: { modelName: model } } },
      { type: 'text', text: SENTINEL },
      ...calls.map(c => ({ type: 'tool-call', toolCallId: desk(c), toolName: 'Read', args: { path: SENTINEL } })),
    ],
    providerOptions: { cursor: { modelProviderMessageId: 'msg' } },
  });
  const result = (call: string) => ({ role: 'tool', id: desk(call), content: [{ type: 'tool-result', toolCallId: desk(call), toolName: 'Read', result: SENTINEL }], providerOptions: { cursor: { highLevelToolCallResult: { isError: false } } } });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-grokhost-'));
    appSupport = path.join(dir, 'Library', 'Application Support');
    hostDir = path.join(dir, '.grok', 'agent-host-daemon', 'sessions');
    fs.mkdirSync(hostDir, { recursive: true });
    table = path.join(appSupport, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    fs.mkdirSync(path.dirname(table), { recursive: true });
    const h = openDb(table); h.exec(schema); h.close();
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now(); running = true;
  });
  const make = async (): Promise<ProviderSessionPlugin> => {
    const procs = (): RunningProcess[] => running ? [{ pid: 920_001, comm: 'Cursor', realExe: '/Applications/Cursor.app/Contents/MacOS/Cursor', argv: ['Cursor'] }] : [];
    const p = new ProviderSessionPlugin({ roots: () => [appSupport], statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')), processes: procs, tableStores: () => [table], agentHostDir: hostDir });
    await p.init(fakeObserver());
    return p;
  };
  const settle = async (p: ProviderSessionPlugin): Promise<PluginPE[]> => { clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); return p.drainPEs(); };
  const R3 = 'call-a2f85461-a61c-4471-9ee5-9d00f9c6b4a7';

  it('reads an agent host assistant message as one response of all its calls; any other message is not one', () => {
    const r = readProviderRecord(assistant([`${R1}-0`, `${R1}-1`]));
    expect(r.kind).toBe('response');
    if (r.kind !== 'response') return;
    expect([r.response.format, r.response.responseId, r.response.model, r.response.item]).toEqual(['grok_build_desktop', R1, 'grok-4.7-high-fast', false]);
    expect(r.response.calls.map(c => c.id)).toEqual([`${R1}-0`, `${R1}-1`]);
    // RED: the person's message, a tool's result and the final answer (no call) are not responses.
    expect(readProviderRecord(user()).kind).toBe('other');
    expect(readProviderRecord(result(`${R1}-0`)).kind).toBe('other');
    expect(readProviderRecord(assistant([])).kind).toBe('other');
    // RED: the same message shape from another program (no app options, no app id scheme) is not read as this app's.
    const foreign = { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_abc123', toolName: 'Read', args: {} }] };
    const f = readProviderRecord(foreign);
    expect(f.kind === 'response' && f.response.format === 'grok_build_desktop').toBe(false);
    // RED: a provider's own message object (an Anthropic message saved whole) is still read as that provider's.
    const anthropic = readProviderRecord({ type: 'message', role: 'assistant', model: 'claude-x', content: [{ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: {} }] });
    expect(anthropic.kind === 'response' ? [anthropic.response.format, anthropic.response.calls.length] : anthropic.kind).toEqual(['anthropic_messages', 1]);
  });

  it('a chat created after the lane first saw the folder: each tool-calling message mints once, named grok-build, nothing private sent', async () => {
    const p = await make();
    await p.rescan(); // first sight of the folder
    const t = clock + 1_000;
    const c = chat('68005579-3816-4fc3-b89d-8e5a1e287a0e', t);
    c.add(user(), t + 10);
    c.add(assistant([`${R1}-0`]), t + 100);
    c.add(result(`${R1}-0`), t + 150);
    c.add(assistant([`${R2}-1`]), t + 200);
    c.add(result(`${R2}-1`), t + 250);
    c.add(assistant([]), t + 300);
    clock = t + 400;
    const pes = await settle(p);
    expect(pes.map(x => [x.metadata?.capture_format, x.metadata?.harness, x.metadata?.program, x.metadata?.tool_count, x.metadata?.tool_names]))
      .toEqual([['grok_build_desktop', 'grok-build', 'grok-build', 1, ['Read']], ['grok_build_desktop', 'grok-build', 'grok-build', 1, ['Read']]]);
    expect(new Set(pes.map(x => x.metadata?.turn_id)).size).toBe(2);
    expect(JSON.stringify(pes)).not.toContain(SENTINEL);
    // Read again (nothing new): nothing more.
    clock += RESPONSE_SETTLE_MS * 3; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('RED: a chat already there when the lane first saw the folder is history; only what is added to it since mints', async () => {
    const old = chat('6abe2293-7368-4812-8aee-241b430d35db', clock - 60_000);
    old.add(user(), clock - 50_000);
    old.add(assistant([`${R1}-0`]), clock - 40_000);
    old.add(result(`${R1}-0`), clock - 30_000);
    const p = await make();
    await p.rescan();
    clock += 1_000;
    // Imported history whose session time is recent (the app rewrote it) still does not mint.
    old.add(assistant([]), clock);
    expect(await settle(p)).toHaveLength(0);
    clock += 1_000;
    old.add(assistant([`${R3}-2`]), clock);
    old.add(result(`${R3}-2`), clock + 10);
    clock += 100;
    const pes = await settle(p);
    expect(pes.map(x => x.metadata?.tool_names)).toEqual([['Read']]);
  });

  it('RED: a chat with no last-write time of its own mints nothing', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('fac1ee29-29d7-435a-b4ff-88dec227dc7c', t);
    c.add(assistant([`${R1}-0`]), null);
    c.add(result(`${R1}-0`), null);
    clock = t + 200;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a chat copied in after first sight, its last-write time old, mints nothing', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('dd15b258-04e0-41c0-a07d-5ec9ca95e244', t);
    c.add(assistant([`${R1}-0`]), t - 3_600_000);
    c.add(result(`${R1}-0`), t - 3_600_000);
    clock = t + 200;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: with the desktop app not running, nothing mints', async () => {
    running = false;
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('0d5c8a7e-0000-4000-8000-000000000001', t);
    c.add(assistant([`${R1}-0`]), t + 100);
    c.add(result(`${R1}-0`), t + 150);
    clock = t + 200;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a response already minted from the old conversation table mints nothing again from a chat file', async () => {
    const put = (key: string, value: unknown) => { const h = openDb(table); try { h.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, JSON.stringify(value)); } finally { h.close(); } };
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    put('bubbleId:composer:a', toolStep(`${R1}-0`, 'completed', t + 100));
    put('bubbleId:composer:b', textStep(t + 200));
    clock = t + 300;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
    // The app moves that chat to its agent host: the same response, now a message in a chat file.
    const c = chat('dd15b258-04e0-41c0-a07d-5ec9ca95e244', clock + 100);
    c.add(assistant([`${R1}-0`]), clock + 200);
    c.add(result(`${R1}-0`), clock + 250);
    clock += 400;
    expect(await settle(p)).toHaveLength(0);
  });

  it('a response still open when the daemon restarts is read again and mints once', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('8e8f0000-0000-4000-8000-000000000002', t);
    c.add(user(), t + 10);
    c.add(assistant([`${R1}-0`]), t + 100);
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

  it('RED: a chat written before the lane first saw the folder is history even when its last-write time is recent (an import written now)', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('3b7d0000-0000-4000-8000-000000000003', clock - 5_000);
    c.add(assistant([`${R1}-0`]), t);
    c.add(result(`${R1}-0`), t + 10);
    clock = t + 100;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a chat the agent host imported (its origin not its own) is history, though created after first sight', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('4c8e0000-0000-4000-8000-000000000004', t, 'migrated-from-renderer-cas');
    c.add(assistant([`${R1}-0`]), t + 100);
    c.add(result(`${R1}-0`), t + 150);
    clock = t + 200;
    expect(await settle(p)).toHaveLength(0);
  });

  it(`RED: while the lane is not reading (a pass gap over ${AGENT_HOST_PASS_GAP_MS / 60_000} min), what is written is skipped; what follows mints`, async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('5d9f0000-0000-4000-8000-000000000005', t);
    c.add(user(), t + 10);
    clock = t + 50; await p.rescan(); // the chat is read as it starts
    // The daemon stops; the chat goes on; the daemon starts again long after.
    c.add(assistant([`${R1}-0`]), t + 1_000);
    c.add(result(`${R1}-0`), t + 1_100);
    clock = t + AGENT_HOST_PASS_GAP_MS + 60_000;
    await p.rescan();
    // A new response after it: only that one mints, though the earlier one now carries the same session time.
    c.add(assistant([`${R2}-1`]), clock + 100);
    c.add(result(`${R2}-1`), clock + 150);
    clock += 200;
    const pes = await settle(p);
    expect(pes.map(x => x.metadata?.turn_id)).toHaveLength(1);
  });

  it('RED: a chat created while the lane was not reading is history, though written to again before the lane reads it', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + AGENT_HOST_PASS_GAP_MS + 60_000;
    const c = chat('6ea00000-0000-4000-8000-000000000006', t - 30_000);
    c.add(assistant([`${R1}-0`]), t - 20_000);
    c.add(result(`${R1}-0`), t - 19_000);
    // Written to again just before the lane's first pass back: every message now carries this time.
    c.add(assistant([`${R2}-1`]), t);
    c.add(result(`${R2}-1`), t + 10);
    clock = t + 100;
    await p.rescan();
    // From here the lane reads it live: the next response mints, and only it.
    c.add(assistant([`${R3}-2`]), clock + 100);
    c.add(result(`${R3}-2`), clock + 150);
    clock += 200;
    const pes = await settle(p);
    expect(pes.map(x => x.metadata?.turn_id)).toHaveLength(1);
  });
  it('RED: what was written while the lane was not reading is never read, though the app later deletes rows or writes them again', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('7fb10000-0000-4000-8000-000000000007', t);
    c.add(user(), t + 10);
    clock = t + 50; await p.rescan(); // read live as it starts
    // Not reading: a response is written.
    c.add(assistant([`${R1}-0`]), t + 1_000);
    c.add(result(`${R1}-0`), t + 1_100);
    clock = t + AGENT_HOST_PASS_GAP_MS + 60_000;
    await p.rescan();
    // Reading again: the app deletes the last row, then writes the skipped response's row again (a new
    // row, the chat's time now): neither the deletion nor the rewrite brings the skipped response back.
    c.truncate(2);
    c.rewrite(1, assistant([`${R1}-0`]), clock + 50);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // After a restart (nothing remembered in memory) still nothing.
    await p.stop();
    const q = await make();
    clock += 10; c.rewrite(1, assistant([`${R1}-0`]), clock);
    expect(await settle(q)).toHaveLength(0);
    // A number the app hands out again after cutting the chat back, past what this lane read, is one it
    // never read: not read now either (a miss, never a mint of what was skipped). One past it mints.
    c.truncate(2);
    c.add(assistant([`${R1}-0`]), clock + 50);
    clock += 100;
    expect(await settle(q)).toHaveLength(0);
    c.add(assistant([`${R2}-1`]), clock + 50);
    c.add(result(`${R2}-1`), clock + 60);
    clock += 100;
    expect((await settle(q)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: a history message the app writes again (its row replaced, the chat time now) is not read', async () => {
    const old = chat('80c20000-0000-4000-8000-000000000008', clock - 60_000);
    old.add(user(), clock - 50_000);
    old.add(assistant([`${R1}-0`]), clock - 40_000);
    old.add(result(`${R1}-0`), clock - 30_000);
    const p = await make();
    await p.rescan();
    clock += 1_000;
    old.rewrite(1, assistant([`${R1}-0`]), clock);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // Written again with other content at that history number: still not read (never read here before).
    old.rewrite(1, assistant([`${R2}-1`]), clock);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: an earlier prompt edited live: what the app writes at numbers already read is not read (a miss, never a mint of moved work); past them it mints', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('91d30000-0000-4000-8000-000000000009', t);
    c.add(user(), t + 10);
    c.add(assistant([`${R1}-0`]), t + 100);
    c.add(result(`${R1}-0`), t + 150);
    clock = t + 200;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
    // RED: the same message written again (its row replaced) mints nothing.
    c.rewrite(1, assistant([`${R1}-0`]), clock + 10);
    clock += 50;
    expect(await settle(p)).toHaveLength(0);
    // RED: the minted response written again with other content (re-encoded) mints nothing again.
    c.rewrite(1, { ...assistant([`${R1}-0`]), id: 'msg-reencoded' }, clock + 10);
    clock += 50;
    expect(await settle(p)).toHaveLength(0);
    // The person edits their prompt: the app cuts the chat back and the model answers again, live, at
    // numbers already read. Not read: the same move could carry older, unwitnessed work there.
    c.truncate(1);
    c.add(assistant([`${R2}-1`]), clock + 10);
    c.add(result(`${R2}-1`), clock + 20);
    clock += 50;
    expect(await settle(p)).toHaveLength(0);
    // Past the numbers already read, the chat is read live again.
    c.add(assistant([`${R3}-2`]), clock + 10);
    clock += 50;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: while another lane witnesses Grok Build, nothing here mints; back on this lane, only what follows mints', async () => {
    const reg = path.join(dir, '.provian', 'program-witnesses.json');
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('a2e40000-0000-4000-8000-00000000000a', t);
    c.add(user(), t + 10);
    clock = t + 50; await p.rescan();
    fs.writeFileSync(reg, JSON.stringify([{ program: 'grok-build', processNames: ['grok-build'], lane: 'otel', setupAtMs: clock - 1, baseline: {} }]));
    c.add(assistant([`${R1}-0`]), clock + 10);
    c.add(result(`${R1}-0`), clock + 20);
    // A chat created while the other lane holds it is also its.
    const d = chat('b3f50000-0000-4000-8000-00000000000b', clock + 30);
    d.add(assistant([`${R3}-2`]), clock + 40);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // Back on this lane, the chats' recent times do not bring what the other lane witnessed back.
    fs.rmSync(reg);
    c.add(assistant([]), clock + 10);
    d.add(result(`${R3}-2`), clock + 10);
    clock += 50;
    expect(await settle(p)).toHaveLength(0);
    c.add(assistant([`${R2}-1`]), clock + 10);
    c.add(result(`${R2}-1`), clock + 20);
    clock += 50;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('a response read live and still open when the daemon stops, restarted after a gap: read again and minted once; what the gap wrote is not', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('c4060000-0000-4000-8000-00000000000c', t);
    c.add(user(), t + 10);
    c.add(assistant([`${R1}-0`]), t + 100);
    clock = t + 200; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    await p.stop();
    c.add(result(`${R1}-0`), t + 1_000);
    c.add(assistant([`${R2}-1`]), t + 2_000);
    clock = t + AGENT_HOST_PASS_GAP_MS + 60_000;
    const q = await make();
    const pes = await settle(q);
    expect(pes.map(x => x.metadata?.tool_names)).toEqual([['Read']]);
    expect(pes.map(x => String(x.metadata?.turn_id ?? ''))).toHaveLength(1);
    clock += RESPONSE_SETTLE_MS * 3; await q.rescan(); await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
  });

  it('RED: a chat the lane lost track of is history unless created since its previous pass, though created after first sight', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('d5170000-0000-4000-8000-00000000000d', t);
    clock = t + 50; await p.rescan(); // seen, empty
    // The lane keeps reading for longer than the write lag after the chat was created.
    for (let i = 0; i < 12; i++) { clock += 60_000; await p.rescan(); }
    await p.stop();
    // Its place is lost (the state's tables gone) while the lane keeps reading.
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { tables?: Record<string, unknown> };
    st.tables = {}; fs.writeFileSync(statePath, JSON.stringify(st));
    // Written to before the lane finds it again: its recent time does not make what is there live.
    clock += 30_000;
    c.add(assistant([`${R1}-0`]), clock);
    c.add(result(`${R1}-0`), clock + 10);
    const q = await make();
    clock += 100;
    expect(await settle(q)).toHaveLength(0);
    // From there it is read live.
    c.add(assistant([`${R2}-1`]), clock + 10);
    c.add(result(`${R2}-1`), clock + 20);
    clock += 100;
    expect((await settle(q)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });
  it('RED: a held message the app wrote again with other content before a restart is not read again as the one read', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('e6280000-0000-4000-8000-00000000000e', t);
    c.add(user(), t + 10);
    c.add(assistant([`${R1}-0`]), t + 100);
    clock = t + 200; await p.rescan();
    await p.stop();
    // Stopped: the app puts another response at that number. It was never read live.
    c.rewrite(1, assistant([`${R2}-1`]), t + 300);
    clock = t + 30_000;
    const q = await make();
    expect(await settle(q)).toHaveLength(0);
  });

  it('RED: a response this run read and refused is not minted when the app writes its message again later', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('f7390000-0000-4000-8000-00000000000f', t);
    c.add(user(), t + 10);
    clock = t + 50; await p.rescan();
    running = false; // the app is not seen running while this response is written and read: refused
    clock += 60_000; await p.rescan();
    c.add(assistant([`${R1}-0`]), clock + 10);
    c.add(result(`${R1}-0`), clock + 20);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    running = true;
    clock += 1_000; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    c.rewrite(1, { ...assistant([`${R1}-0`]), id: 'msg-reencoded' }, clock + 10);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: a held response refused for its time keeps that verdict when read again after a restart', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('08410000-0000-4000-8000-000000000010', t);
    c.add(user(), t + 10);
    // Its chat time is ahead of the clock (postdated) when read.
    c.add(assistant([`${R1}-0`]), t + 4_000);
    clock = t + 200; await p.rescan();
    await p.stop();
    // Restarted at once, after that time has passed: still refused.
    clock = t + 6_000;
    const q = await make();
    expect(await settle(q)).toHaveLength(0);
  });

  it('a held response read again after a restart is judged at the time it was read, not the chat\'s later time', async () => {
    const p = await make();
    await p.rescan();
    const t = clock + 1_000;
    const c = chat('19520000-0000-4000-8000-000000000011', t);
    c.add(user(), t + 10);
    c.add(assistant([`${R1}-0`]), t + 100);
    clock = t + 200; await p.rescan();
    await p.stop();
    // Stopped: the app writes once more, then quits.
    c.add(user(), t + 60_000);
    running = false;
    clock = t + 90_000;
    const q = await make();
    expect((await settle(q)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: older work the app moves onto a number already read is not read (history, or written in a pass gap)', async () => {
    // History: a chat there at first sight holds a response; a live message read after it; the app then
    // writes that number again naming the history response.
    const old = chat('2a630000-0000-4000-8000-000000000012', clock - 60_000);
    old.add(user(), clock - 50_000);
    old.add(assistant([`${R1}-0`]), clock - 40_000);
    const p = await make();
    await p.rescan();
    clock += 1_000;
    old.add(user(), clock);
    clock += 50; await p.rescan();
    old.rewrite(2, assistant([`${R1}-0`]), clock + 10);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // Gap: a response written while the lane was not reading (the process up), then shifted down onto a
    // number the lane read.
    const t = clock + 1_000;
    const c = chat('3b740000-0000-4000-8000-000000000013', t);
    c.add(user(), t + 10);
    c.add(user(), t + 20);
    clock = t + 50; await p.rescan();
    c.add(assistant([`${R2}-1`]), t + 1_000);
    clock = t + AGENT_HOST_PASS_GAP_MS + 60_000; await p.rescan();
    c.truncate(1);
    c.add(assistant([`${R2}-1`]), clock + 10);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
  });

  it('RED: older work the app moves up past what was read (messages inserted before it) is not read', async () => {
    // History: a chat there at first sight; the app inserts two messages at its start.
    const old = chat('4c850000-0000-4000-8000-000000000014', clock - 60_000);
    old.add(user(), clock - 50_000);
    old.add(assistant([`${R1}-0`]), clock - 40_000);
    old.add(result(`${R1}-0`), clock - 30_000);
    const p = await make();
    await p.rescan();
    clock += 1_000;
    old.insertBefore(0, [user(), user()], clock);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // Gap: a response written while the lane was not reading, then moved up by an insert before it.
    const t = clock + 1_000;
    const c = chat('5d960000-0000-4000-8000-000000000015', t);
    c.add(user(), t + 10);
    clock = t + 50; await p.rescan();
    c.add(assistant([`${R2}-1`]), t + 1_000);
    c.add(result(`${R2}-1`), t + 1_010);
    clock = t + AGENT_HOST_PASS_GAP_MS + 60_000; await p.rescan();
    c.insertBefore(1, [user(), user()], clock + 10);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // Appends after it are read live again.
    c.add(assistant([`${R3}-2`]), clock + 10);
    clock += 100;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: a history message copied whole (re-appended, or into a duplicated chat) is not read; new work beside it mints', async () => {
    const old = chat('6ea70000-0000-4000-8000-000000000016', clock - 60_000);
    old.add(user(), clock - 50_000);
    old.add(assistant([`${R1}-0`]), clock - 40_000);
    old.add(result(`${R1}-0`), clock - 30_000);
    const p = await make();
    await p.rescan();
    clock += 1_000;
    // The app appends the history response's message again, unchanged.
    old.add(assistant([`${R1}-0`]), clock);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // The app duplicates the chat: a new chat of its own, holding the same messages.
    const t = clock + 1_000;
    const dup = chat('7fb80000-0000-4000-8000-000000000017', t);
    dup.add(user(), t + 10);
    dup.add(assistant([`${R1}-0`]), t + 20);
    dup.add(result(`${R1}-0`), t + 30);
    clock = t + 100;
    expect(await settle(p)).toHaveLength(0);
    // The original deleted: the copies, passed over, stay passed over.
    fs.rmSync(path.dirname(old.file), { recursive: true });
    dup.add(user(), clock + 10);
    clock += 100;
    expect(await settle(p)).toHaveLength(0);
    // New work in the duplicate mints.
    dup.add(assistant([`${R2}-1`]), clock + 10);
    clock += 100;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: with a chat file that cannot be read, no new message is read anywhere (a copy could not be told apart)', async () => {
    const p = await make();
    await p.rescan();
    const bad = path.join(hostDir, '80c90000-0000-4000-8000-000000000018', 'session.sqlite');
    fs.mkdirSync(path.dirname(bad), { recursive: true });
    fs.writeFileSync(bad, 'not a database');
    const t = clock + 1_000;
    const c = chat('91da0000-0000-4000-8000-000000000019', t);
    c.add(assistant([`${R1}-0`]), t + 10);
    clock = t + 100;
    expect(await settle(p)).toHaveLength(0);
    // Readable again (the app replaced it): what was passed over stays passed over; the next new work mints.
    fs.rmSync(path.dirname(bad), { recursive: true });
    c.add(assistant([`${R2}-1`]), clock + 10);
    clock += 100;
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  it('RED: a chat copied whole and its original deleted before the lane reads again is still a copy, across a restart too', async () => {
    const old = chat('a2eb0000-0000-4000-8000-00000000001a', clock - 60_000);
    old.add(user(), clock - 50_000);
    old.add(assistant([`${R1}-0`]), clock - 40_000);
    old.add(result(`${R1}-0`), clock - 30_000);
    const p = await make();
    await p.rescan();
    // Within one pass interval: copied into a new chat, the original removed.
    let t = clock + 1_000;
    const dup = chat('b3fc0000-0000-4000-8000-00000000001b', t);
    dup.add(user(), t + 10);
    dup.add(assistant([`${R1}-0`]), t + 20);
    dup.add(result(`${R1}-0`), t + 30);
    fs.rmSync(path.dirname(old.file), { recursive: true });
    clock = t + 100;
    expect(await settle(p)).toHaveLength(0);
    // The same after a restart: what was seen is kept on disk.
    const again = chat('c40d0000-0000-4000-8000-00000000001c', clock - 60_000);
    again.add(assistant([`${R2}-1`]), clock - 40_000);
    clock += 1_000; await p.rescan(); // indexed (history)
    await p.stop();
    t = clock + 1_000;
    const dup2 = chat('d51e0000-0000-4000-8000-00000000001d', t);
    dup2.add(assistant([`${R2}-1`]), t + 20);
    fs.rmSync(path.dirname(again.file), { recursive: true });
    clock = t + 100;
    const q = await make();
    expect(await settle(q)).toHaveLength(0);
    // New work in the copy mints.
    dup2.add(assistant([`${R3}-2`]), clock + 10);
    clock += 100;
    expect((await settle(q)).map(x => x.metadata?.tool_count)).toEqual([1]);
  });

  describe('with what the lane had seen lost (a crash before it was saved), its place in each chat still holds', () => {
    const loseSeen = () => {
      const d = path.join(dir, '.provian');
      const files = fs.readdirSync(d).filter(f => /^agent-host-seen\.\d+\.bin$/.test(f));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) fs.rmSync(path.join(d, f));
    };

    it('RED: a response read and refused before the restart is not read again', async () => {
      const p = await make();
      await p.rescan();
      const t = clock + 1_000;
      const c = chat('e62f0000-0000-4000-8000-00000000001e', t);
      c.add(user(), t + 10);
      clock = t + 50; await p.rescan();
      running = false;
      clock += 60_000; await p.rescan();
      c.add(assistant([`${R1}-0`]), clock + 10);
      c.add(result(`${R1}-0`), clock + 20);
      clock += 100;
      expect(await settle(p)).toHaveLength(0);
      running = true; clock += 1_000; await p.rescan();
      await p.stop(); loseSeen();
      const q = await make();
      clock += 1_000;
      expect(await settle(q)).toHaveLength(0);
    });

    it('RED: what a pass gap skipped is not read after the restart', async () => {
      const p = await make();
      await p.rescan();
      const t = clock + 1_000;
      const c = chat('f7400000-0000-4000-8000-00000000001f', t);
      c.add(user(), t + 10);
      clock = t + 50; await p.rescan();
      c.add(assistant([`${R1}-0`]), t + 1_000);
      c.add(result(`${R1}-0`), t + 1_010);
      clock = t + AGENT_HOST_PASS_GAP_MS + 60_000; await p.rescan();
      await p.stop(); loseSeen();
      const q = await make();
      clock += 1_000;
      expect(await settle(q)).toHaveLength(0);
    });

    it('RED: history moved up by an insert is not read after the restart', async () => {
      const old = chat('08510000-0000-4000-8000-000000000020', clock - 60_000);
      old.add(user(), clock - 50_000);
      old.add(assistant([`${R1}-0`]), clock - 40_000);
      old.add(result(`${R1}-0`), clock - 30_000);
      const p = await make();
      await p.rescan();
      clock += 1_000;
      old.insertBefore(0, [user(), user()], clock);
      clock += 100; await p.rescan();
      await p.stop(); loseSeen();
      const q = await make();
      clock += 1_000;
      expect(await settle(q)).toHaveLength(0);
    });

    it('RED: a copy passed over is not read after the restart', async () => {
      const old = chat('19620000-0000-4000-8000-000000000021', clock - 60_000);
      old.add(user(), clock - 50_000);
      old.add(assistant([`${R1}-0`]), clock - 40_000);
      old.add(result(`${R1}-0`), clock - 30_000);
      const p = await make();
      await p.rescan();
      clock += 1_000;
      old.add(assistant([`${R1}-0`]), clock);
      clock += 100; await p.rescan();
      await p.stop(); loseSeen();
      const q = await make();
      clock += 1_000;
      expect(await settle(q)).toHaveLength(0);
    });

    it('RED: a new chat copying another chat now on disk is a copy', async () => {
      const old = chat('2a730000-0000-4000-8000-000000000022', clock - 60_000);
      old.add(user(), clock - 50_000);
      old.add(assistant([`${R1}-0`]), clock - 40_000);
      const p = await make();
      await p.rescan();
      clock += 1_000; await p.rescan();
      await p.stop(); loseSeen();
      const t = clock + 1_000;
      const dup = chat('3b840000-0000-4000-8000-000000000023', t);
      dup.add(assistant([`${R1}-0`]), t + 10);
      clock = t + 100;
      const q = await make();
      expect(await settle(q)).toHaveLength(0);
    });
  });
});

