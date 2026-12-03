import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { readProviderRecord } from './provider-formats';
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, PROVIDER_SESSION_DISCOVERY_MS, PROVIDER_SESSION_POLL_MS, PROVIDER_SESSION_MAX_RECORD_BYTES, processLaneOwnsMachine, processLaneOwnsFromDisk, storeNames, storeLabel } from './ProviderSessionPlugin';
import { TurnLedger, responseClaimKeys } from '../../turn-ledger';
import { claimAgentLane, readAgentLane, readAgentLaneRecord, moveAgentLaneToSessionFiles, AGENT_LANE_UNREADABLE_GRACE_MS } from '../../agent-lane-claim';
import { LIVE_WRITE_LAG_MS, SIGHTING_MERGE_GAP_MS, type ProcessLister, type RunningProcess } from '../../running-programs';
import { wireAgentLane } from '../../agent-lane-wiring';
import { setOriginPrivacySecret } from '../../origin-privacy';
import { commitLineage, turnLineageMarkers } from '../../turn-lineage';
import { chatCoveredByTurns } from '../llm-session/LLMSessionPlugin';
import { ProgramWitnessRegistry } from '../../program-witness';
import type { PluginPE } from '../../types';
import { KNOWN_AI_TOOLS, type AiToolIdentity } from '../../ai-tools';

/** The made-up tools these tests' stores belong to (`~/.sometool` is the `sometool` tool's, installed in `/opt/sometool/`), beside the known ones. */
const TEST_TOOLS: readonly AiToolIdentity[] = [
  ...KNOWN_AI_TOOLS,
  ...['sometool', 'foo', 'newapp', 'dot', 'someapp', 'othercli'].map((n) => ({ tool: n, stores: [n], executables: n === 'foo' ? [n, 'foo-gateway'] : [n], installDirs: [`/opt/${n}/`], packages: [] })),
];

const SENTINEL = 'PRIVACY_SENTINEL_DO_NOT_EMIT';
const FIXTURE = path.join(__dirname, '__fixtures__', 'claude-code-session.jsonl');

setOriginPrivacySecret('test-device-secret');

describe('readProviderRecord — provider formats, no description', () => {
  it('reads a Claude Code assistant line as an Anthropic Messages response (calls, model, tokens)', () => {
    const lines = fs.readFileSync(FIXTURE, 'utf8').trim().split('\n').map(l => JSON.parse(l) as unknown);
    const r = readProviderRecord(lines[1]);
    expect(r.kind).toBe('response');
    if (r.kind !== 'response') return;
    expect(r.response.format).toBe('anthropic_messages');
    expect(r.response.calls.map(c => c.id)).toEqual(['toolu_SYN_0001', 'toolu_SYN_0002']);
    expect(r.response.model).toBe('model-x');
    expect([r.response.inputTokens, r.response.outputTokens]).toEqual([1200, 150]);
    // RED: the user line beside it (a tool result) is not a response.
    expect(readProviderRecord(lines[0]).kind).toBe('other');
    expect(readProviderRecord(lines[2]).kind).toBe('other');
  });

  it('reads OpenAI Responses output items saved one per record, and the usage saved after them', () => {
    const call = { timestamp: '2026-11-30T10:00:00Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'call_A' } };
    const r = readProviderRecord(call);
    expect(r.kind === 'response' && r.response.item && r.response.format === 'openai_responses' && r.response.calls[0].id).toBe('call_A');
    const usage = readProviderRecord({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9000, output_tokens: 900 }, last_token_usage: { input_tokens: 3000, output_tokens: 300 } } } });
    // The last response's usage, never the running total.
    expect(usage).toEqual({ kind: 'usage', inputTokens: 3000, outputTokens: 300 });
    expect(readProviderRecord({ type: 'turn_context', payload: { model: 'gpt-5.1-codex', cwd: '/work/repo' } })).toEqual({ kind: 'other', model: 'gpt-5.1-codex', cwd: '/work/repo', host: null, boundary: false });
    // A tool's output item ends a response saved item by item; the host the store names is read.
    expect(readProviderRecord({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_A', output: SENTINEL } })).toMatchObject({ kind: 'other', boundary: true });
    expect(readProviderRecord({ type: 'session_meta', payload: { originator: 'Codex Desktop' } })).toMatchObject({ kind: 'other', host: 'codex-desktop', boundary: false });
  });

  it('RED: an OpenAI Responses message item is not mistaken for an Anthropic message', () => {
    const r = readProviderRecord({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: SENTINEL }] } });
    expect(r.kind).toBe('other');
    // Control: the same keys with Anthropic blocks ARE a response.
    const a = readProviderRecord({ message: { type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } });
    expect(a.kind).toBe('response');
  });

  it('reads OpenAI Chat completions, a bare assistant message with tool_calls, and Gemini', () => {
    const chat = readProviderRecord({ response: { id: 'chatcmpl-1', model: 'gpt-4.1', choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
    expect(chat.kind === 'response' && [chat.response.format, chat.response.model, chat.response.inputTokens, chat.response.outputTokens]).toEqual(['openai_chat', 'gpt-4.1', 10, 5]);
    const bare = readProviderRecord({ role: 'assistant', tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'write', arguments: '{}' } }] });
    expect(bare.kind === 'response' && bare.response.calls[0].id).toBe('call_2');
    const gem = readProviderRecord({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'search', args: {} } }] } }], modelVersion: 'gemini-2.5-pro', usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } });
    expect(gem.kind === 'response' && [gem.response.provider, gem.response.model, gem.response.calls.length]).toEqual(['gemini', 'gemini-2.5-pro', 1]);
  });
});

function fakeObserver(): never {
  return { observerDeviceWitness: () => null, log: () => undefined } as never;
}

/** A process table holding one process of each named program (the daemon is never one). */
const running = (...names: string[]) => (): RunningProcess[] => names.map((n, i) => ({ pid: 900_000 + i, comm: n, realExe: `/opt/${n}/bin/${n}`, argv: [n] }));

describe('ProviderSessionPlugin — any session store, once', () => {
  let dir: string, root: string, statePath: string, clock: number;
  const now = (): number => clock;
  const iso = (ms: number): string => new Date(ms).toISOString();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-sessions-'));
    root = path.join(dir, '.sometool'); fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now();
  });
  const registry = () => new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json'));
  const make = async (extra: Partial<ConstructorParameters<typeof ProviderSessionPlugin>[0]> = {}): Promise<ProviderSessionPlugin> => {
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath, now, registry: registry(), processes: running('sometool'), ...extra });
    await p.init(fakeObserver());
    return p;
  };
  const assistant = (id: string, at: number, blocks: unknown[], usage = { input_tokens: 100, output_tokens: 20 }): string =>
    JSON.stringify({ type: 'assistant', timestamp: iso(at), cwd: path.join(dir, 'repo'), message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: blocks, usage } });
  /** A bare assistant message with tool calls and its own time (or none). */
  const timed = (id: string, calls = 1, at: number | null = clock + 1) => JSON.stringify({ role: 'assistant', ...(at === null ? {} : { timestamp: iso(at) }), tool_calls: Array.from({ length: calls }, (_, i) => ({ id: `${id}_${i}`, type: 'function', function: { name: 'sh', arguments: '{}' } })) });
  const call = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: {} });
  const settle = async (p: ProviderSessionPlugin): Promise<PluginPE[]> => { clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan(); return p.drainPEs(); };

  it('mints one PE per tool-calling response written after the lane started, grouping a response saved block by block', async () => {
    const p = await make();
    const file = path.join(root, 'projects', 'p', 's.jsonl');
    const t = clock + 1000;
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', timestamp: iso(t), message: { role: 'user', content: SENTINEL } }),
      assistant('msg_1', t + 1, [{ type: 'text', text: SENTINEL }]),
      assistant('msg_1', t + 2, [{ type: 'tool_use', id: 'toolu_a', name: 'Edit', input: { file_path: path.join(dir, 'repo', 'a.ts'), old_string: SENTINEL } }]),
      assistant('msg_1', t + 3, [{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: SENTINEL } }], { input_tokens: 100, output_tokens: 45 }),
      JSON.stringify({ type: 'user', timestamp: iso(t + 4), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: SENTINEL }] } }),
      assistant('msg_2', t + 5, [{ type: 'text', text: SENTINEL }]),
    ].join('\n') + '\n');
    clock = t + 10;
    await p.rescan();
    let pes: PluginPE[] = p.drainPEs();
    expect(pes).toHaveLength(1); // msg_1 closed when msg_2 began; msg_2 has no calls
    expect(pes[0].actionType).toBe('agent_tool_orchestration');
    expect(pes[0].metadata).toMatchObject({ source: 'transcript', tool: 'provian:transcript', capture_format: 'anthropic_messages', tool_count: 2, harness: 'sometool',
      model_usage: { models: ['claude-opus-5-5'], input_tokens: 100, output_tokens: 45 } });
    expect(String(pes[0].metadata?.turn_id)).toMatch(/^tc:/);
    expect(JSON.stringify(pes)).not.toContain(SENTINEL);
    // A response still being written closes once the file is quiet.
    fs.appendFileSync(file, assistant('msg_3', t + 20, [{ type: 'tool_use', id: 'toolu_c', name: 'Read', input: {} }]) + '\n');
    clock = t + 30; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    clock = t + 30 + RESPONSE_SETTLE_MS; await p.rescan();
    pes = p.drainPEs();
    expect(pes.map(x => x.metadata?.tool_count)).toEqual([1]);
    // A rewrite never re-reads what was read; nothing mints again.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8'));
    fs.appendFileSync(file, '\n');
    clock += RESPONSE_SETTLE_MS * 2; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('RED: records already in a file before the lane started never mint', async () => {
    const file = path.join(root, 'projects', 'p', 'old.jsonl');
    fs.writeFileSync(file, assistant('msg_old', clock - 60_000, [call('toolu_old')]) + '\n');
    const past = (Date.now() - 3_600_000) / 1000; fs.utimesSync(file, past, past);
    clock = Date.now() + 1_000;
    const p = await make();
    clock += RESPONSE_SETTLE_MS * 2; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    // Control: a response appended after the lane started does mint.
    fs.appendFileSync(file, assistant('msg_new', clock + 1, [call('toolu_new')]) + '\n');
    expect(await settle(p)).toHaveLength(1);
  });

  it('a response the proxy already witnessed is not minted again (and is, when nothing claimed it)', async () => {
    const ledger = new TurnLedger(path.join(dir, '.provian', 'model-response-ledger.json'));
    expect(ledger.claim(responseClaimKeys('anthropic', 'msg_p', ['toolu_p']), { turn_id: 'x', at: clock, provider: 'anthropic', files: [], dirs: [] })).toBe(true);
    const p = await make();
    const file = path.join(root, 'projects', 'p', 'p.jsonl');
    fs.writeFileSync(file, assistant('msg_p', clock + 1, [call('toolu_p')]) + '\n' + assistant('msg_q', clock + 2, [call('toolu_q')]) + '\n');
    const pes = await settle(p);
    expect(pes).toHaveLength(1); // msg_q only
    expect(pes[0].description).toContain('1 tool call');
  });

  describe('written live, or never minted', () => {
    const fooRoot = () => path.join(dir, '.foo');
    const makeFoo = (processes: ProcessLister = running('foo'), extra: Partial<ConstructorParameters<typeof ProviderSessionPlugin>[0]> = {}) => make({ roots: () => [fooRoot()], processes, ...extra });
    /** A line typed onto a store: a provider-shaped tool call, no time of its own, appended by hand. */
    const echoed = () => `{"type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_${Math.random().toString(36).slice(2)}","name":"Bash","input":{}}]}`;

    it('RED: a line echoed onto a store mints nothing (no time of its own); a live append by the running program mints', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, assistant('msg_seed', clock + 1, [{ type: 'text', text: 'x' }]) + '\n');
      const p = await makeFoo();
      await p.rescan();
      for (let i = 0; i < 3; i++) fs.appendFileSync(file, echoed() + '\n');
      expect(await settle(p)).toHaveLength(0);
      expect(p.captureHealth().refusedNotLive).toEqual({ no_own_time: 3 });
      // Control: the same append carrying its own time, while a `foo` process runs, mints once.
      fs.appendFileSync(file, assistant('msg_live', clock + 1, [call('toolu_live')]) + '\n');
      expect(await settle(p)).toHaveLength(1);
    });

    it('RED: an append mints nothing when no process of the store\'s program was running as it was written; one the program wrote while running does', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, '');
      let table: RunningProcess[] | null = [{ pid: 1, comm: 'bar', realExe: '/opt/bar/bin/bar', argv: ['/usr/bin/bar'] }, { pid: process.pid, comm: 'foo', realExe: '/opt/foo/bin/foo', argv: ['foo'] }];
      const p = await makeFoo(() => table);
      await p.rescan();
      fs.appendFileSync(file, assistant('msg_a', clock + 1, [call('toolu_a')]) + '\n');
      expect(await settle(p)).toHaveLength(0); // `bar` is another program; the daemon itself never counts
      expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
      // Control: `foo-gateway` (a name that begins with the program's) runs; its append mints.
      table = [{ pid: 2, comm: 'foo-gateway', realExe: '/opt/foo/bin/foo-gateway', argv: ['/opt/foo/bin/foo-gateway'] }];
      clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
      fs.appendFileSync(file, assistant('msg_c', clock + 1, [call('toolu_c')]) + '\n');
      expect(await settle(p)).toHaveLength(1);
    });

    it('a short session that starts and ends between two discoveries mints: the program was seen running when its records were written', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      let up = true;
      const p = await makeFoo(() => [{ pid: 1, comm: 'zsh', realExe: '/opt/zsh/bin/zsh', argv: ['zsh'] }, ...(up ? [{ pid: 2, comm: 'foo', realExe: '/opt/foo/bin/foo', argv: ['foo'] }] : [])]);
      await p.start();
      // A new session file in a directory no store has been found in yet: found only at the next discovery.
      fs.mkdirSync(path.join(fooRoot(), 'fresh'));
      fs.writeFileSync(path.join(fooRoot(), 'fresh', 'run.jsonl'), assistant('msg_short', clock + 1, [call('toolu_short')]) + '\n');
      for (let i = 0; i < 12; i++) { clock += PROVIDER_SESSION_POLL_MS; await p.rescan(); }
      up = false; // the run ended long before the store is found
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      expect(await settle(p)).toHaveLength(1);
      // RED: a session written while the program was not running, found the same way, never mints.
      fs.writeFileSync(path.join(fooRoot(), 'fresh', 'late.jsonl'), assistant('msg_late', clock + 1, [call('toolu_late')]) + '\n');
      for (let i = 0; i < 3; i++) { clock += PROVIDER_SESSION_POLL_MS; await p.rescan(); }
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      expect(await settle(p)).toHaveLength(0);
      expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    });

    it('a new session file beside a recognized store is found on the next pass, not at the next discovery', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      fs.writeFileSync(path.join(fooRoot(), 'one.jsonl'), assistant('msg_one', clock + 1, [call('toolu_one')]) + '\n');
      const p = await makeFoo();
      expect(await settle(p)).toHaveLength(1);
      fs.writeFileSync(path.join(fooRoot(), 'two.jsonl'), assistant('msg_two', clock + 1, [call('toolu_two')]) + '\n');
      expect(await settle(p)).toHaveLength(1); // well inside the discovery interval
    });

    for (const shared of ['.config', '.dot']) {
      it(`the first session of a program under ${shared} mints when written live: the program's name is watched before any store of it is found; RED: not while it is not running`, async () => {
        const top = path.join(dir, shared);
        fs.mkdirSync(top, { recursive: true });
        const prog = shared === '.config' ? 'newapp' : 'dot';
        let up = true;
        let birth = 0;
        const p = await make({ roots: () => [top], birthMs: () => birth,
          processes: () => [{ pid: 1, comm: 'zsh', realExe: '/opt/zsh/bin/zsh', argv: ['zsh'] }, ...(up ? [{ pid: 2, comm: prog, realExe: `/opt/${prog}/bin/${prog}`, argv: [prog] }] : [])] });
        await p.start();
        const t0 = clock;
        clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
        const sub = shared === '.config' ? path.join(top, 'newapp', 's') : path.join(top, 's');
        fs.mkdirSync(sub, { recursive: true });
        birth = clock;
        fs.writeFileSync(path.join(sub, 'a.jsonl'), assistant('msg_first', clock + 1, [call('toolu_first')]) + '\n');
        // The passes after the write see the program; the store itself is found only at the next discovery.
        for (let i = 0; i < 3; i++) { clock += PROVIDER_SESSION_POLL_MS; await p.rescan(); }
        expect(p.drainPEs()).toHaveLength(0);
        clock = t0 + PROVIDER_SESSION_DISCOVERY_MS + PROVIDER_SESSION_POLL_MS; await p.rescan();
        const pes = await settle(p);
        expect(pes).toHaveLength(1);
        expect(pes[0].metadata?.harness).toBe(prog);
        expect(p.captureHealth().refusedNotLive).toEqual({});
        // RED: the same program's next session, written while no process of it runs, never mints.
        up = false;
        clock += PROVIDER_SESSION_POLL_MS; await p.rescan();
        const sub2 = shared === '.config' ? path.join(top, 'newapp', 't') : path.join(top, 't');
        fs.mkdirSync(sub2, { recursive: true });
        birth = clock;
        fs.writeFileSync(path.join(sub2, 'b.jsonl'), assistant('msg_second', clock + 1, [call('toolu_second')]) + '\n');
        const t1 = clock;
        for (let i = 0; i < 3; i++) { clock += PROVIDER_SESSION_POLL_MS; await p.rescan(); }
        clock = t1 + PROVIDER_SESSION_DISCOVERY_MS + PROVIDER_SESSION_POLL_MS; await p.rescan();
        expect(await settle(p)).toHaveLength(0);
        expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
      });
    }

    it('RED: a record written while the daemon was not running never mints, though its program was running at the last read before and the first read after; one written in a gap no longer than the merge gap does', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, '');
      const p = await makeFoo();
      await p.start();
      await p.rescan();
      await p.stop();
      // Daemon down two hours; `foo` runs at the read before and at the read after.
      const down = clock;
      clock += 2 * 3_600_000;
      fs.appendFileSync(file, assistant('msg_gap', down + 3_600_000, [call('toolu_gap')]) + '\n');
      const q = await makeFoo();
      await q.start();
      expect(await settle(q)).toHaveLength(0);
      expect(q.captureHealth().refusedNotLive).toEqual({ program_not_observed: 1 });
      await q.stop();
      // Control: down for less than the merge gap, a record written meanwhile mints.
      const short = clock;
      clock += SIGHTING_MERGE_GAP_MS / 2;
      fs.appendFileSync(file, assistant('msg_short_gap', short + SIGHTING_MERGE_GAP_MS / 4, [call('toolu_short_gap')]) + '\n');
      const r = await makeFoo();
      await r.start();
      expect(await settle(r)).toHaveLength(1);
      expect(r.captureHealth().refusedNotLive).toEqual({});
    });

    it('RED: a process table that cannot be read never refuses a response for good: it waits, and mints once the table reads', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, '');
      let table: RunningProcess[] | null = [{ pid: 2, comm: 'foo', realExe: '/opt/foo/bin/foo', argv: ['foo'] }];
      const p = await makeFoo(() => table);
      await p.rescan();
      table = null;
      fs.appendFileSync(file, assistant('msg_b', clock + 1, [call('toolu_b')]) + '\n');
      expect(await settle(p)).toHaveLength(0);
      let health = p.captureHealth();
      expect(health.refusedNotLive).toEqual({});
      expect(health.waitingForProcessTable).toBe(1);
      expect(health.processTableUnreadable).toBeGreaterThan(0);
      // Held across a restart too: the cursor stays before it.
      await p.stop();
      const q = await makeFoo(() => table);
      await q.start();
      clock += RESPONSE_SETTLE_MS; await q.rescan();
      expect(q.drainPEs()).toHaveLength(0);
      table = [{ pid: 2, comm: 'foo', realExe: '/opt/foo/bin/foo', argv: ['foo'] }];
      clock += PROVIDER_SESSION_POLL_MS; await q.rescan();
      expect(q.drainPEs()).toHaveLength(1);
      health = q.captureHealth();
      expect(health.refusedNotLive).toEqual({});
      expect(health.waitingForProcessTable).toBe(0);
    });

    it('RED: a backdated or postdated append mints nothing; one timed since the store last changed does', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, '');
      clock = Date.now() - 5 * 60_000; // the lane started five minutes ago, and has watched `foo` run since
      const p = await makeFoo();
      while (clock < Date.now()) { await p.rescan(); clock += 30_000; }
      clock = Date.now();
      await p.rescan();
      fs.appendFileSync(file, assistant('msg_old', Date.now() - LIVE_WRITE_LAG_MS - 60_000, [call('toolu_old')]) + '\n');
      expect(await settle(p)).toHaveLength(0);
      fs.appendFileSync(file, assistant('msg_future', clock + 60_000, [call('toolu_future')]) + '\n');
      expect(await settle(p)).toHaveLength(0);
      expect(p.captureHealth().refusedNotLive).toEqual({ backdated: 1, postdated: 1 });
      // A response begun a few minutes before the store's last change (a program writes it when done) is live.
      fs.appendFileSync(file, assistant('msg_lag', Date.now() - 3 * 60_000, [call('toolu_lag')]) + '\n');
      expect(await settle(p)).toHaveLength(1);
    });

    it('RED: a real session copied into a new file mints nothing; a session written live into a new file does', async () => {
      const store = path.join(dir, '.claude', 'projects', '-work-repo');
      fs.mkdirSync(store, { recursive: true });
      const p = await make({ roots: () => [path.join(dir, '.claude')], processes: () => [{ pid: 7, comm: 'claude', realExe: '/Users/u/Library/Application Support/Claude/claude-code/2.1.330/x/claude.app/Contents/MacOS/claude', exe: '/Users/u/Library/Application Support/Claude/claude-code/2.1.330/x/claude.app/Contents/MacOS/claude', argv: ['/Users/u/Library/Application', 'Support/Claude/claude-code/2.1.330/x/claude.app/Contents/MacOS/claude'] }] });
      await p.rescan();
      // `cp` gives the copy a new birth time; its records keep their old ones.
      fs.writeFileSync(path.join(store, 'copied.jsonl'), fs.readFileSync(FIXTURE));
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      expect(await settle(p)).toHaveLength(0);
      expect(p.captureHealth().refusedNotLive).toEqual({ before_file_birth: 2 }); // the fixture's two tool-calling responses
      // Control: a new session file the program writes as it works mints.
      fs.writeFileSync(path.join(store, 'live.jsonl'), assistant('msg_cc', clock + 1, [call('toolu_cc')]) + '\n');
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      expect(await settle(p)).toHaveLength(1);
    });

    it('RED: where the filesystem gives no birth time, a file first found holding records older than the previous discovery mints nothing', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const p = await makeFoo(running('foo'), { birthMs: () => 0 });
      await p.rescan(); // the first discovery
      const firstDiscovery = clock;
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      fs.writeFileSync(path.join(fooRoot(), 'copied.jsonl'), assistant('msg_cp', firstDiscovery - 60_000, [call('toolu_cp')]) + '\n');
      fs.writeFileSync(path.join(fooRoot(), 'new.jsonl'), assistant('msg_new', firstDiscovery + 1_000, [call('toolu_new')]) + '\n');
      const pes = await settle(p);
      expect(pes).toHaveLength(1);
      expect(JSON.stringify(pes)).not.toContain('toolu_cp');
      expect(p.captureHealth().refusedNotLive).toEqual({ before_first_sight: 1 });
    });

    it('RED: an edited line never mints, even with a new tool-call id and a fresh time; an append after it does', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, assistant('msg_e1', clock + 1, [call('toolu_e1')]) + '\n' + assistant('msg_e2', clock + 2, [call('toolu_e2')]) + '\n');
      const p = await makeFoo();
      expect(await settle(p)).toHaveLength(2);
      // Edited in place (same inode): the first line gets a new id and a time of now, longer than before.
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines[0] = assistant('msg_e1_edited_and_much_longer_than_before', clock + 5, [call('toolu_e1_edited_and_longer')]);
      fs.writeFileSync(file, lines.join('\n'));
      expect(await settle(p)).toHaveLength(0);
      // Replaced through a new file (a new inode), same edit: still nothing.
      fs.writeFileSync(file + '.tmp', lines.join('\n').replace('toolu_e1_edited', 'toolu_e1_edited_again')); fs.renameSync(file + '.tmp', file);
      expect(await settle(p)).toHaveLength(0);
      // Control: a new live record appended after the edits mints.
      fs.appendFileSync(file, assistant('msg_e3', clock + 1, [call('toolu_e3')]) + '\n');
      const pes = await settle(p);
      expect(pes).toHaveLength(1);
      expect(JSON.stringify(pes)).not.toContain('edited');
    });

    it('a response open across a restart keeps the verdict made when it was first read', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, '');
      let p = await makeFoo();
      await p.rescan();
      fs.appendFileSync(file, assistant('msg_r', clock + 1, [call('toolu_r1')]) + '\n');
      clock += 10; await p.rescan(); // open, live
      await p.stop();
      // Restarted while no process of the program runs any more: the open response was live when read.
      p = await makeFoo(running());
      await p.start();
      clock += RESPONSE_SETTLE_MS; await p.rescan();
      const first = p.drainPEs();
      expect(first).toHaveLength(1);
      for (const pe of first) p.onCommitted(pe, 'submitted');
      // RED: an open response that was NOT live when read stays refused across the restart.
      fs.appendFileSync(file, assistant('msg_s', clock + 1, [call('toolu_s1')]) + '\n');
      clock += 10; await p.rescan();
      await p.stop();
      p = await makeFoo();
      await p.start();
      clock += RESPONSE_SETTLE_MS; await p.rescan();
      expect(p.drainPEs()).toHaveLength(0);
      expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    });

    it('a store an earlier version read (no recorded modification time) keeps minting live appends after an upgrade; RED: a backdated one does not', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'a.jsonl');
      fs.writeFileSync(file, assistant('msg_before', clock - 1_000, [call('toolu_before')]) + '\n');
      // The state an earlier version saved: a cursor at the end, nothing else.
      const st = fs.statSync(file);
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ watermark: clock - 60_000, pending: {}, files: { [createHash('sha256').update(file).digest('hex')]: { cursor: st.size, dev: st.dev, ino: st.ino, tail: '', label: 'foo' } } }));
      fs.appendFileSync(file, assistant('msg_old', Date.now() - LIVE_WRITE_LAG_MS - 60_000, [call('toolu_old')]) + '\n' + assistant('msg_up', clock + 1, [call('toolu_up')]) + '\n');
      const p = await makeFoo();
      const pes = await settle(p);
      expect(pes).toHaveLength(1);
      expect(p.captureHealth().refusedNotLive).toEqual({ backdated: 1 });
    });

    it('a Codex rollout mints one PE per model response, each with its own usage; RED: never one PE for a whole turn of responses', async () => {
      const store = path.join(dir, '.codex', 'sessions', '2026', '12', '01');
      fs.mkdirSync(store, { recursive: true });
      const p = await make({ roots: () => [path.join(dir, '.codex')], processes: () => [{ pid: 9, comm: 'codex', realExe: '/usr/local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex', exe: '/usr/local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex', argv: ['codex'] }] });
      await p.rescan();
      const line = (at: number, type: string, payload: unknown) => JSON.stringify({ timestamp: iso(at), type, payload }) + '\n';
      const t = clock + 100;
      let out = line(t, 'session_meta', { id: 's', originator: 'codex_cli_rs', cwd: '/work/repo' }) + line(t, 'turn_context', { model: 'gpt-5.1-codex', cwd: '/work/repo' })
        + line(t, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: SENTINEL }] });
      // Four model responses: one call; reasoning then one call; two parallel calls; one call.
      const responses: string[][] = [['c1'], ['c2'], ['c3a', 'c3b'], ['c4']];
      responses.forEach((calls, i) => {
        const at = t + 10 + i * 10;
        if (i === 1) out += line(at, 'response_item', { type: 'reasoning', id: `rs${i}`, summary: [] });
        for (const c of calls) out += line(at, 'response_item', { type: 'custom_tool_call', id: `ctc_${c}`, call_id: c, name: 'exec', input: SENTINEL, status: 'completed' });
        out += line(at + 1, 'token_usage_record', { response_id: `resp_${i}`, usage: { input_tokens: 1000 + i, output_tokens: 10 + i } });
        for (const c of calls) out += line(at + 2, 'response_item', { type: 'custom_tool_call_output', call_id: c, output: SENTINEL });
        out += line(at + 3, 'event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 1000 + i, output_tokens: 10 + i } } });
      });
      fs.writeFileSync(path.join(store, 'rollout-2026-12-01T00-00-00-x.jsonl'), out);
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      const pes = await settle(p);
      expect(pes.map(x => x.metadata?.tool_count)).toEqual([1, 1, 2, 1]);
      expect(pes.map(x => (x.metadata?.model_usage as { input_tokens: number }).input_tokens)).toEqual([1000, 1001, 1002, 1003]);
      expect(pes.every(x => x.metadata?.capture_format === 'openai_responses' && x.metadata?.harness === 'codex')).toBe(true);
      expect(JSON.stringify(pes)).not.toContain(SENTINEL);
    });

    it('OpenAI Responses items saved one per record with no usage between them: a tool\'s output ends a response; RED: never one PE for both', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'r.jsonl');
      const item = (at: number, payload: unknown) => JSON.stringify({ timestamp: iso(at), type: 'response_item', payload }) + '\n';
      fs.writeFileSync(file, item(clock + 1, { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_r1' })
        + item(clock + 2, { type: 'function_call_output', call_id: 'call_r1', output: SENTINEL })
        + item(clock + 3, { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_r2' })
        + item(clock + 3, { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_r3' })
        + item(clock + 4, { type: 'function_call_output', call_id: 'call_r2', output: SENTINEL })
        + item(clock + 5, { type: 'reasoning', id: 'rs_1', summary: [] })
        + item(clock + 6, { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_r4' }));
      const p = await makeFoo();
      expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([1, 2, 1]);
    });

    it('a response with no id at all (no response or call id) is the same response in a copy or under another name; RED: a different one mints', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const gem = (at: number, name: string) => JSON.stringify({ timestamp: iso(at), candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args: {} } }] } }], modelVersion: 'gemini-2.5-pro' }) + '\n';
      const file = path.join(fooRoot(), 'g.jsonl');
      fs.writeFileSync(file, gem(clock + 1, 'search'));
      const p = await makeFoo();
      expect(await settle(p)).toHaveLength(1);
      fs.copyFileSync(file, path.join(fooRoot(), 'g-copy.jsonl')); // copied at once: its record is still within the clock skew of its birth
      fs.renameSync(file, path.join(fooRoot(), 'g-renamed.jsonl'));
      clock += PROVIDER_SESSION_DISCOVERY_MS;
      expect(await settle(p)).toHaveLength(0);
      expect(p.captureHealth().skippedClaimed).toBe(2);
      fs.appendFileSync(path.join(fooRoot(), 'g-renamed.jsonl'), gem(clock + 1, 'fetch'));
      expect(await settle(p)).toHaveLength(1);
    });

    it('RED: one line larger than any record is skipped to its end without being held, and the records after it still mint', async () => {
      fs.mkdirSync(fooRoot(), { recursive: true });
      const file = path.join(fooRoot(), 'big.jsonl');
      fs.writeFileSync(file, '');
      const p = await makeFoo();
      await p.rescan();
      fs.appendFileSync(file, '{"pad":"' + 'x'.repeat(PROVIDER_SESSION_MAX_RECORD_BYTES + 5 * 1024 * 1024) + '"}\n' + assistant('msg_after', clock + 1, [call('toolu_after')]) + '\n');
      const pes = await settle(p);
      expect(pes).toHaveLength(1);
      expect(p.captureHealth().oversizedSkipped).toBe(1);
    });
  });

  it('RED: history a file held at first sight never mints, even when the file is later rewritten', async () => {
    const file = path.join(root, 'projects', 'p', 'rw.jsonl');
    fs.writeFileSync(file, assistant('msg_old1', clock - 60_000, [call('toolu_old1')]) + '\n' + assistant('msg_old2', clock - 50_000, [call('toolu_old2')]) + '\n');
    const past = (Date.now() - 3_600_000) / 1000; fs.utimesSync(file, past, past);
    clock = Date.now() + 1_000;
    const p = await make();
    clock += 10; await p.rescan(); // first sight: read from its end
    // Rewritten through a temporary file (a new inode), with one new response appended.
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, fs.readFileSync(file, 'utf8') + assistant('msg_new_rw', clock + 1, [call('toolu_new_rw')]) + '\n'); fs.renameSync(tmp, file);
    const pes = await settle(p);
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('old');
  });

  const laneClaim = (file: string) => ({
    record: () => readAgentLaneRecord(file),
    claim: () => claimAgentLane('session_files', file, now),
    // The agent's launcher program is the one that writes the `.sometool` store.
    isAgentStore: (names: readonly string[]) => names.includes('sometool'),
    moveHere: () => moveAgentLaneToSessionFiles(file, now),
  });
  const makeOn = async (claimFile: string, state = statePath): Promise<ProviderSessionPlugin> => {
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath: state, now, agentLane: laneClaim(claimFile), registry: registry(), processes: running('sometool') });
    await p.init(fakeObserver());
    return p;
  };

  it('on an unclaimed agent machine the agent\'s own store claims it, with no cut; RED: the process lane then never mints', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    const p = await makeOn(claimFile);
    const file = path.join(root, 'projects', 'p', 'claim.jsonl');
    fs.writeFileSync(file, assistant('msg_c1', clock + 1, [call('toolu_c1')]) + '\n');
    expect(await settle(p)).toHaveLength(1);
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: null });
    expect(claimAgentLane('process', claimFile)).toBe(false);
  });

  it('RED: on an unclaimed agent machine a store that is not the agent\'s own never claims it, and mints nothing', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    const other = path.join(dir, '.othercli'); fs.mkdirSync(path.join(other, 's'), { recursive: true });
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root, other], statePath, now, agentLane: laneClaim(claimFile), registry: registry(), processes: running('sometool', 'othercli') });
    await p.init(fakeObserver());
    fs.writeFileSync(path.join(other, 's', 'run.jsonl'), timed('call_sub', 2) + '\n');
    expect(await settle(p)).toHaveLength(0);
    expect(readAgentLaneRecord(claimFile)).toBeNull();
    // Control: the agent's own store takes the machine and mints.
    fs.writeFileSync(path.join(root, 'projects', 'p', 'own.jsonl'), timed('call_own') + '\n');
    clock += PROVIDER_SESSION_DISCOVERY_MS;
    expect(await settle(p)).toHaveLength(1);
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: null });
  });

  it('on an agent machine with no launcher recorded (no process lane), a live recognized store claims it; RED: with a launcher recorded, only the agent\'s own store does', async () => {
    for (const launcher of [false, true]) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-nolauncher-'));
      const claimFile = path.join(d, 'agent-lane.json');
      const launcherFile = path.join(d, 'process-launcher.json');
      if (launcher) fs.writeFileSync(launcherFile, JSON.stringify({ schema: 'provian.process-launcher.v2', fingerprint: 'a'.repeat(64), mode: 'direct', template: [] }));
      // The process lane knows no launcher name, so no store is the agent's "own".
      const wiring = wireAgentLane({ claimFile, launcherFile, registry: { programs: () => [] }, platform: 'linux', now, launcherNames: () => [] });
      expect(wiring.sessionLane.hasLauncher?.()).toBe(launcher);
      const state = path.join(d, 'state.json');
      const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath: state, now, agentLane: wiring.sessionLane, registry: registry(), processes: running('sometool') });
      await p.init(fakeObserver());
      fs.writeFileSync(path.join(root, 'projects', 'p', `s-${launcher}.jsonl`), assistant(`msg_nl_${launcher}`, clock + 1, [call(`toolu_nl_${launcher}`)]) + '\n');
      expect(await settle(p)).toHaveLength(launcher ? 0 : 1);
      expect(readAgentLaneRecord(claimFile)).toEqual(launcher ? null : { lane: 'session_files', cutMs: null });
    }
  });

  it('a machine the process lane holds moves to its session files at the first response recognized there; RED: that response, and one begun before the cut, never mint here, and the process lane mints nothing after', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const p = await makeOn(claimFile);
    const file = path.join(root, 'projects', 'p', 'move.jsonl');
    fs.writeFileSync(file, assistant('msg_m1', clock + 1, [call('toolu_m1')]) + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLane(claimFile)).toBe('process'); // still open: nothing recognized yet
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0); // the response at the cut is not minted
    const rec = readAgentLaneRecord(claimFile);
    expect(rec).toEqual({ lane: 'session_files', cutMs: clock });
    const cut = clock;
    expect(claimAgentLane('process', claimFile)).toBe(false); // the process lane mints nothing from here
    // One response began before the cut and finished after it; the next began after it.
    fs.appendFileSync(file, [
      assistant('msg_span', cut - 5, [call('toolu_s1')]),
      assistant('msg_span', cut + 2, [call('toolu_s2')]),
      assistant('msg_tie', cut, [call('toolu_tie1'), call('toolu_tie2'), call('toolu_tie3'), call('toolu_tie4')]), // in the cut's own millisecond
      assistant('msg_m2', cut + 3, [call('toolu_m2a'), call('toolu_m2b'), call('toolu_m2c')]),
    ].join('\n') + '\n');
    const pes = await settle(p);
    expect(pes.map(x => x.metadata?.tool_count)).toEqual([3]);
    // Restarted: nothing from before the cut is read again, and nothing mints twice.
    for (const pe of pes) p.onCommitted(pe, 'submitted');
    await p.stop();
    const q = await makeOn(claimFile); await q.start();
    clock += RESPONSE_SETTLE_MS; await q.rescan(); await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
  });

  it('the response that moves the machine is not minted, in whichever store it is; RED: a response in another store after the cut is', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const a = path.join(root, 'projects', 'p', 'a.jsonl');
    const b = path.join(root, 'projects', 'p', 'b.jsonl');
    for (const f of [a, b]) fs.writeFileSync(f, JSON.stringify({ type: 'user', timestamp: iso(clock), message: { role: 'user', content: 'x' } }) + '\n');
    const p = await makeOn(claimFile);
    clock += 10; await p.rescan(); // both stores known
    fs.appendFileSync(a, timed('call_moves', 4) + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: clock });
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(b, timed('call_after', 2, clock + 1) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
  });

  it('RED: a response closed in the pass in which another lane moved the machine is not minted, until this lane has applied the cut', async () => {
    const cutAt = clock + 5;
    let reads = 0;
    // The claim reads 'process' when the pass begins and has moved by the time the response closes.
    const moving = { record: () => (++reads <= 2 ? { lane: 'process' as const, cutMs: null } : { lane: 'session_files' as const, cutMs: cutAt }), claim: () => false, isAgentStore: () => true, moveHere: () => null };
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath, now, agentLane: moving, registry: registry(), processes: running('sometool') });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'mid.jsonl');
    fs.writeFileSync(file, timed('call_mid', 1, cutAt + 1) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    clock += 10; await p.rescan(); // the next pass applies the cut
    fs.appendFileSync(file, timed('call_next', 2, clock + 1) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
  });

  it('a move another lane made is applied before this lane reads on; RED: a record timed before the cut then never mints, one timed after it does', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const p = await makeOn(claimFile);
    const b = path.join(root, 'projects', 'p', 'late.jsonl');
    fs.writeFileSync(b, JSON.stringify({ type: 'user', timestamp: iso(clock), message: { role: 'user', content: 'x' } }) + '\n');
    clock += 10; await p.rescan();
    // The described lane moved the machine; this lane has not read since.
    clock += 10; const moved = moveAgentLaneToSessionFiles(claimFile, now);
    expect(moved).toEqual({ lane: 'session_files', cutMs: clock });
    fs.appendFileSync(b, timed('call_held', 1, clock - 3) + '\n');
    fs.appendFileSync(b, assistant('msg_timed', clock + 1, [call('toolu_t1'), call('toolu_t2')]) + '\n');
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([2]);
    fs.appendFileSync(b, timed('call_new', 3, clock + 1) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([3]);
  });

  const rawMessage = (id: string, calls: number, at: number) => JSON.stringify({ type: 'message', role: 'assistant', id, timestamp: iso(at), model: 'claude-opus-5-5', content: Array.from({ length: calls }, (_, i) => ({ type: 'tool_use', id: `${id}_t${i}`, name: 'Bash', input: {} })), usage: { input_tokens: 10, output_tokens: 2 } });

  it('RED: a response timed in the cut\'s own millisecond, read in the pass that moves the machine, is before the cut', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const p = await makeOn(claimFile);
    const file = path.join(root, 'projects', 'p', 'raw.jsonl');
    clock += 10;
    fs.writeFileSync(file, rawMessage('msg_R0', 1, clock) + '\n');
    await p.rescan(); // R0 open
    fs.appendFileSync(file, rawMessage('msg_R1', 2, clock) + '\n');
    await p.rescan(); // R1 closes R0 (the move) and opens in the cut's own millisecond
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: clock });
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(file, rawMessage('msg_R2', 3, clock + 1) + '\n');
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([3]);
  });

  it('RED: a response still open when another lane\'s cut is applied is before the cut, wherever its records fall', async () => {
    const cutAt = clock + 5;
    let moved = false;
    const lane = { record: () => (moved ? { lane: 'session_files' as const, cutMs: cutAt } : { lane: 'process' as const, cutMs: null }), claim: () => false, isAgentStore: () => true, moveHere: () => null };
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath, now, agentLane: lane, registry: registry(), processes: running('sometool') });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'open.jsonl');
    fs.writeFileSync(file, '');
    clock += 10; await p.rescan();
    fs.appendFileSync(file, rawMessage('msg_open', 2, cutAt + 1) + '\n');
    clock += 10; await p.rescan(); // read after the cut's time, still open
    moved = true;
    clock += 10; await p.rescan(); // the cut is applied with the response open
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(file, rawMessage('msg_later', 3, clock + 1) + '\n');
    expect((await settle(p)).map(x => x.metadata?.tool_count)).toEqual([3]);
  });

  it('RED: a store replaced before this lane applies another lane\'s cut holds only history', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    // Not the agent's own store, so only another lane (the described one) moves the machine.
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath, now, agentLane: { ...laneClaim(claimFile), isAgentStore: () => false }, registry: registry(), processes: running('sometool') });
    await p.init(fakeObserver());
    const b = path.join(root, 'projects', 'p', 'replaced.jsonl');
    fs.writeFileSync(b, timed('call_old1') + '\n');
    clock += 10; await p.rescan(); // read under the process lane: not minted here
    fs.appendFileSync(b, timed('call_old2', 4, clock) + '\n');
    clock += 10; await p.rescan();
    // Another lane moves the machine; the harness then saves the store whole, as a new file.
    clock += 10; moveAgentLaneToSessionFiles(claimFile, now);
    const tmp = b + '.new';
    fs.writeFileSync(tmp, fs.readFileSync(b, 'utf8') + timed('call_old3', 5, clock - 1) + '\n');
    fs.renameSync(tmp, b);
    clock += 10; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(b, timed('call_new', 2, clock + 1) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
  });

  it('RED: a store this lane had not yet found when the cut was made holds only history', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const p = await makeOn(claimFile);
    const a = path.join(root, 'projects', 'p', 'a.jsonl');
    fs.writeFileSync(a, JSON.stringify({ type: 'user', timestamp: iso(clock), message: { role: 'user', content: 'x' } }) + '\n');
    clock += 10; await p.rescan(); // discovery: only a
    const unseen = path.join(root, 'projects', 'p', 'unseen.jsonl');
    fs.writeFileSync(unseen, timed('call_unseen', 4, clock) + '\n');
    fs.appendFileSync(a, timed('call_moves', 1, clock) + '\n');
    clock += 10; await p.rescan(); // a's response moves the machine; unseen is not yet found
    expect(readAgentLane(claimFile)).toBe('session_files');
    clock += 10; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(unseen, timed('call_after', 2, clock + 1) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
  });

  it('a store is named by the directory its program keeps, inside a shared one where it lives there; RED: never by a directory below the program\'s own', () => {
    const home = '/home/agent';
    const roots = [path.join(home, '.config'), path.join(home, '.local'), path.join(home, '.claude'), path.join(home, 'Library', 'Application Support')];
    expect(storeNames(path.join(home, '.config', 'claude', 'projects', 'x.jsonl'), roots)).toEqual(['claude']);
    expect(storeNames(path.join(home, '.local', 'share', 'hermes', 's.jsonl'), roots)).toEqual(['hermes']);
    expect(storeNames(path.join(home, '.local', 'bin', 'x', 's.jsonl'), roots)).toEqual([]);
    expect(storeNames(path.join(home, 'Library', 'Application Support', 'Tool', 'logs', 's.jsonl'), roots)).toEqual(['tool']);
    // A working-directory folder (Claude Code names one per working directory) is never the program's name.
    expect(storeNames(path.join(home, '.claude', 'projects', '-openclaw', 'x.jsonl'), roots)).toEqual(['claude']);
    expect(storeNames(path.join(home, '.claude', 'projects', '-agent', 'x.jsonl'), roots)).toEqual(['claude']);
    // The PE label is the program's own name inside a shared directory, not the shared directory's.
    expect(storeLabel(path.join(home, '.config', 'claude', 'projects', 'x.jsonl'), roots)).toBe('claude');
  });

  it('the agent\'s own store kept under a shared directory (~/.config/<app>) moves the machine; RED: one named for another program there does not', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const config = path.join(dir, '.config');
    for (const app of ['othercli', 'sometool']) fs.mkdirSync(path.join(config, app, 'projects'), { recursive: true });
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [config], statePath, now, agentLane: laneClaim(claimFile), registry: registry(), processes: running('sometool', 'othercli') });
    await p.init(fakeObserver());
    const other = path.join(config, 'othercli', 'projects', 's.jsonl');
    const own = path.join(config, 'sometool', 'projects', 's.jsonl');
    fs.writeFileSync(other, ''); fs.writeFileSync(own, '');
    clock += 10; await p.rescan();
    fs.appendFileSync(other, timed('call_other', 2) + '\n');
    clock += 10; await p.rescan(); await p.rescan();
    expect(readAgentLane(claimFile)).toBe('process');
    fs.appendFileSync(own, timed('call_own') + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLane(claimFile)).toBe('session_files');
  });

  it('a store another program writes (a CLI the agent runs as a command) never moves the machine; RED: the agent\'s own store does', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const other = path.join(dir, '.othercli'); fs.mkdirSync(path.join(other, 's'), { recursive: true });
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root, other], statePath, now, agentLane: laneClaim(claimFile), registry: registry(), processes: running('sometool', 'othercli') });
    await p.init(fakeObserver());
    const sub = path.join(other, 's', 'run.jsonl');
    fs.writeFileSync(sub, '');
    const own = path.join(root, 'projects', 'p', 'own.jsonl');
    fs.writeFileSync(own, '');
    clock += 10; await p.rescan();
    fs.appendFileSync(sub, timed('call_sub', 2) + '\n');
    clock += 10; await p.rescan(); await p.rescan();
    expect(readAgentLane(claimFile)).toBe('process');
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(own, timed('call_own') + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLane(claimFile)).toBe('session_files');
  });

  it('RED: a response closed after the process lane took the machine mid-pass is not minted here', async () => {
    // The pass began with no claim held; the process lane claims during it, so this lane's claim is refused.
    const raced = { record: () => null, claim: () => false, isAgentStore: () => true, moveHere: () => null };
    const p = new ProviderSessionPlugin({ aiTools: TEST_TOOLS, roots: () => [root], statePath, now, agentLane: raced, registry: registry(), processes: running('sometool') });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'raced.jsonl');
    fs.writeFileSync(file, timed('call_raced') + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('a claim unreadable for a moment only pauses the lane: what was written meanwhile mints once it reads again', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    const p = await makeOn(claimFile);
    const file = path.join(root, 'projects', 'p', 'blip.jsonl');
    fs.writeFileSync(file, '');
    await p.rescan();
    fs.writeFileSync(claimFile, 'not json');
    fs.appendFileSync(file, assistant('msg_blip', clock + 1, [call('toolu_blip')]) + '\n');
    clock += 1_000; p.tick(null); await p.rescan();
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0); // nothing mints while it cannot be read
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).stoodDown).toBeUndefined();
    fs.unlinkSync(claimFile);
    expect(await settle(p)).toHaveLength(1);
  });

  it('RED: a claim unreadable past the grace stands the lane down, and a fixed claim resumes from then without replay', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    const p = await makeOn(claimFile);
    await p.rescan();
    fs.mkdirSync(path.dirname(claimFile), { recursive: true }); fs.writeFileSync(claimFile, 'not json');
    clock += 1_000; p.tick(null); await p.rescan();
    clock += AGENT_LANE_UNREADABLE_GRACE_MS; await p.rescan(); await p.stop();
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).stoodDown).toBe(true);
    const file = path.join(root, 'projects', 'p', 'owned3.jsonl');
    fs.writeFileSync(file, assistant('msg_owned3', clock + 1, [call('toolu_owned3')]) + '\n');
    const q = await makeOn(claimFile); await q.start();
    clock += RESPONSE_SETTLE_MS; await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
    fs.unlinkSync(claimFile); clock += 10_000; await q.rescan();
    fs.appendFileSync(file, assistant('msg_after3', clock + 1, [call('toolu_after3')]) + '\n');
    clock += PROVIDER_SESSION_DISCOVERY_MS;
    const pes = await settle(q);
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('owned3');
  });

  it('RED: a file the lane cannot open never stops the pass', async () => {
    const p = await make();
    const locked = path.join(root, 'projects', 'p', 'locked.jsonl');
    fs.writeFileSync(locked, assistant('msg_locked', clock + 1, [call('toolu_locked')]) + '\n');
    fs.chmodSync(locked, 0o000);
    const readable = path.join(root, 'projects', 'p', 'readable.jsonl');
    fs.writeFileSync(readable, assistant('msg_readable', clock + 2, [call('toolu_readable')]) + '\n');
    try {
      expect(await settle(p)).toHaveLength(1);
    } finally { fs.chmodSync(locked, 0o600); }
  });

  it('RED: what was read before a rewrite never mints again, even once its claims have aged out of the ledger', async () => {
    let ledger = new TurnLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pv-l1-')), 'l.json'));
    const p = await make({ ledger: () => ledger });
    const file = path.join(root, 'projects', 'p', 'aged.jsonl');
    fs.writeFileSync(file, assistant('msg_read', clock + 1, [call('toolu_read')]) + '\n');
    expect(await settle(p)).toHaveLength(1); // new work, minted once
    ledger = new TurnLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pv-l2-')), 'l.json')); // claims aged out
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, fs.readFileSync(file, 'utf8') + assistant('msg_later', clock + 1, [call('toolu_later')]) + '\n'); fs.renameSync(tmp, file);
    const pes = await settle(p);
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('toolu_read');
    // History appended again with its own (old) time never mints, whatever the ledger remembers.
    fs.appendFileSync(file, assistant('msg_read', Date.now() - 41 * 24 * 60 * 60 * 1000, [call('toolu_read')]) + '\n');
    expect(await settle(p)).toHaveLength(0);
  });

  it('reads the process lane\'s own files the way it does; RED: a direct-mode launcher or a program on another lane does not own the machine', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-owns-'));
    const launcherFile = path.join(d, 'process-launcher.json');
    const record = (mode: 'template' | 'direct') => fs.writeFileSync(launcherFile, JSON.stringify({ schema: 'provian.process-launcher.v2', fingerprint: 'a'.repeat(64), mode, template: mode === 'template' ? ['b'.repeat(64)] : [] }));
    const none = { programs: () => [] }, one = { programs: () => [{}] }, broken = { programs: (): unknown[] => { throw new Error('invalid program witness registry'); } };
    expect(processLaneOwnsFromDisk({ launcherFile, registry: none, platform: 'linux' })).toBe(false); // no record
    record('template');
    expect(processLaneOwnsFromDisk({ launcherFile, registry: none, platform: 'linux' })).toBe(true);
    // An unreadable registry is no other lane to the process lane too, so exactly one lane mints.
    expect(processLaneOwnsFromDisk({ launcherFile, registry: broken, platform: 'linux' })).toBe(true);
    expect(processLaneOwnsFromDisk({ launcherFile, registry: one, platform: 'linux' })).toBe(false);
    record('direct');
    expect(processLaneOwnsFromDisk({ launcherFile, registry: none, platform: 'linux' })).toBe(false);
  });

  it('the process lane owns an agent\'s machine only with a template launcher, a platform it reads and no other lane set up', () => {
    expect(processLaneOwnsMachine({ launcherMode: 'template', platform: 'linux', programsOnOtherLanes: 0 })).toBe(true);
    expect(processLaneOwnsMachine({ launcherMode: 'template', platform: 'darwin', programsOnOtherLanes: 0 })).toBe(true);
    // RED: a direct-mode launcher, no launcher, a platform it cannot read, or a program on another lane
    // (the process lane is inert then): it mints nothing, so the session files keep minting.
    expect(processLaneOwnsMachine({ launcherMode: 'direct', platform: 'linux', programsOnOtherLanes: 0 })).toBe(false);
    expect(processLaneOwnsMachine({ launcherMode: null, platform: 'linux', programsOnOtherLanes: 0 })).toBe(false);
    expect(processLaneOwnsMachine({ launcherMode: 'template', platform: 'win32', programsOnOtherLanes: 0 })).toBe(false);
    expect(processLaneOwnsMachine({ launcherMode: 'template', platform: 'linux', programsOnOtherLanes: 1 })).toBe(false);
  });

  it('a file read from its end mints new timed records appended live; RED: the bytes that predate the lane never do', async () => {
    const file = path.join(root, 'projects', 'p', 'tip.jsonl');
    fs.writeFileSync(file, assistant('msg_hist2', Date.now() - 1_000, [call('toolu_hist2')]) + '\n');
    const past = (Date.now() - 3_600_000) / 1000; fs.utimesSync(file, past, past);
    clock = Date.now() + 1_000;
    const p = await make();
    clock += 10; await p.rescan(); // first sight: unchanged since before the lane, so read from its end
    fs.appendFileSync(file, assistant('msg_new2', clock + 1, [call('toolu_new2')]) + '\n');
    const pes = await settle(p);
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('hist2');
  });

  it('RED: the store of a program set up on the OTel lane is left to that lane', async () => {
    const reg = path.join(dir, '.provian', 'program-witnesses.json');
    fs.mkdirSync(path.dirname(reg), { recursive: true });
    fs.writeFileSync(reg, JSON.stringify([{ program: 'sometool-cli', processNames: ['sometool'], lane: 'otel', setupAtMs: clock - 1, baseline: {} }]));
    const p = await make();
    const file = path.join(root, 'projects', 'p', 'o.jsonl');
    fs.writeFileSync(file, assistant('msg_o', clock + 1, [call('toolu_o')]) + '\n');
    expect(await settle(p)).toHaveLength(0);
    // Control: with the program gone from the OTel lane, the store's next response mints here.
    fs.writeFileSync(reg, '[]');
    fs.appendFileSync(file, assistant('msg_o2', clock + 1, [call('toolu_o2')]) + '\n');
    expect(await settle(p)).toHaveLength(1);
  });

  it('RED: the store of a program on the OTel lane kept under a shared directory (~/.config/<app>) is left to that lane too', async () => {
    const reg = path.join(dir, '.provian', 'program-witnesses.json');
    fs.mkdirSync(path.dirname(reg), { recursive: true });
    fs.writeFileSync(reg, JSON.stringify([{ program: 'someapp', processNames: ['someapp'], lane: 'otel', setupAtMs: clock - 1, baseline: {} }]));
    const config = path.join(dir, '.config');
    for (const sub of [path.join(config, 'someapp', 's'), path.join(dir, '.local', 'share', 'someapp'), path.join(dir, '.local', 'state', 'someapp')]) fs.mkdirSync(sub, { recursive: true });
    const p = await make({ roots: () => [config, path.join(dir, '.local')], processes: running('someapp') });
    fs.writeFileSync(path.join(config, 'someapp', 's', 'o.jsonl'), assistant('msg_cfg', clock + 1, [call('toolu_cfg')]) + '\n');
    fs.writeFileSync(path.join(dir, '.local', 'share', 'someapp', 'o.jsonl'), assistant('msg_share', clock + 1, [call('toolu_share')]) + '\n');
    fs.writeFileSync(path.join(dir, '.local', 'state', 'someapp', 'o.jsonl'), assistant('msg_state', clock + 1, [call('toolu_state')]) + '\n');
    expect(await settle(p)).toHaveLength(0);
    // Control: off the OTel lane, the next response in each store mints here.
    fs.writeFileSync(reg, '[]');
    fs.appendFileSync(path.join(config, 'someapp', 's', 'o.jsonl'), assistant('msg_cfg2', clock + 1, [call('toolu_cfg2')]) + '\n');
    expect(await settle(p)).toHaveLength(1);
  });
});

describe('the turn ledger', () => {
  const turn = (id: string) => ({ turn_id: id, at: Date.now(), provider: null, files: [], dirs: [] });
  it('a claim a lane made and never persisted is granted again to the same turn; RED: never to another turn, nor once settled', () => {
    const l = new TurnLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pv-ledger-')), 'l.json'));
    expect(l.claim(['c:1', 'c:2'], turn('tc:x'))).toBe(true);
    // The lane stopped before persisting its PE: the same response read again is its own unfinished work.
    expect(l.claim(['c:1', 'c:2'], turn('tc:x'))).toBe(true);
    expect(l.claim(['c:2'], turn('tc:y'))).toBe(false);
    l.settle('tc:x');
    expect(l.claim(['c:1', 'c:2'], turn('tc:x'))).toBe(false);
    // Reloaded from disk, the same answers.
    const again = new TurnLedger((l as unknown as { file: string }).file);
    expect(again.claim(['c:1'], turn('tc:x'))).toBe(false);
    expect(again.claim(['c:3'], turn('tc:z'))).toBe(true);
    expect(again.turns().filter(t => t.turn_id === 'tc:x')).toHaveLength(1);
  });
});

describe('commit lineage and the desktop-chat rule', () => {
  it('a commit lists the turns that touched its files or ran in its repository; RED: an unrelated turn is not listed', () => {
    const repo = '/work/repo';
    const touching = { turn_id: 'tc:a', at: 2000, provider: 'anthropic', ...turnLineageMarkers([{ input: { file_path: '/work/repo/src/a.ts' } }], null) };
    const inRepo = { turn_id: 'tc:b', at: 2500, provider: 'openai', ...turnLineageMarkers([], '/work/repo/sub') };
    const elsewhere = { turn_id: 'tc:c', at: 2600, provider: 'openai', ...turnLineageMarkers([{ input: { file_path: '/other/x.ts' } }], '/other') };
    const before = { turn_id: 'tc:d', at: 500, provider: 'anthropic', ...turnLineageMarkers([{ input: { file_path: '/work/repo/src/a.ts' } }], null) };
    const ids = commitLineage([before, touching, inRepo, elsewhere], { repoRoot: repo, changedFiles: ['src/a.ts'], sinceMs: 1000, atMs: 3000 });
    expect(ids.sort()).toEqual(['tc:a', 'tc:b']);
    expect(commitLineage([elsewhere], { repoRoot: repo, changedFiles: ['src/a.ts'], sinceMs: 1000, atMs: 3000 })).toEqual([]);
  });

  it('a desktop-app chat is covered only by the same app\'s own tool turns in its time; RED: a CLI\'s turns, another provider\'s, a browser tab\'s chat, another time', () => {
    const app = [{ provider: 'anthropic', at: 1500, host: 'claude-desktop' }];
    expect(chatCoveredByTurns('claude', 1000, 2000, app, true)).toBe(true);
    expect(chatCoveredByTurns('chatgpt', 1000, 2000, [{ provider: 'openai', at: 1500, host: 'codex-desktop' }], true)).toBe(true);
    // A Claude Code CLI in a terminal (or a turn with no host) is other work: the chat still mints.
    expect(chatCoveredByTurns('claude', 1000, 2000, [{ provider: 'anthropic', at: 1500, host: 'cli' }], true)).toBe(false);
    expect(chatCoveredByTurns('claude', 1000, 2000, [{ provider: 'anthropic', at: 1500 }], true)).toBe(false);
    expect(chatCoveredByTurns('chatgpt', 1000, 2000, app, true)).toBe(false);
    expect(chatCoveredByTurns('claude', 1000, 2000, app, false)).toBe(false);
    expect(chatCoveredByTurns('claude', 3_000_000, 4_000_000, app, true)).toBe(false);
  });
});
