import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readProviderRecord } from './provider-formats';
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, PROVIDER_SESSION_DISCOVERY_MS, processLaneOwnsMachine, processLaneOwnsFromDisk } from './ProviderSessionPlugin';
import { TurnLedger, responseClaimKeys } from '../../turn-ledger';
import { setOriginPrivacySecret } from '../../origin-privacy';
import { commitLineage, turnLineageMarkers } from '../../turn-lineage';
import { chatCoveredByTurns } from '../llm-session/LLMSessionPlugin';
import { ProgramWitnessRegistry } from '../../program-witness';
import type { PluginPE } from '../../types';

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
    expect(readProviderRecord({ type: 'turn_context', payload: { model: 'gpt-5.1-codex', cwd: '/work/repo' } })).toEqual({ kind: 'other', model: 'gpt-5.1-codex', cwd: '/work/repo' });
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

describe('ProviderSessionPlugin — any session store, once', () => {
  let dir: string, root: string, statePath: string, clock: number;
  const now = (): number => clock;
  const iso = (ms: number): string => new Date(ms).toISOString();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-sessions-'));
    root = path.join(dir, '.sometool'); fs.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
    statePath = path.join(dir, '.provian', 'provider-session-state.json');
    clock = Date.now() - 5_000;
  });
  const make = async (): Promise<ProviderSessionPlugin> => {
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    return p;
  };
  const assistant = (id: string, at: number, blocks: unknown[], usage = { input_tokens: 100, output_tokens: 20 }): string =>
    JSON.stringify({ type: 'assistant', timestamp: iso(at), cwd: path.join(dir, 'repo'), message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: blocks, usage } });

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
    // A rewrite re-reads the file; the ledger keeps every response from minting again.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8'));
    fs.appendFileSync(file, '\n');
    clock += RESPONSE_SETTLE_MS * 2; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('RED: records already in a file before the lane started never mint', async () => {
    const file = path.join(root, 'projects', 'p', 'old.jsonl');
    fs.writeFileSync(file, assistant('msg_old', clock - 60_000, [{ type: 'tool_use', id: 'toolu_old', name: 'Bash', input: {} }]) + '\n');
    const past = (Date.now() - 3_600_000) / 1000; fs.utimesSync(file, past, past);
    clock = Date.now();
    const p = await make();
    clock += RESPONSE_SETTLE_MS * 2; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    // Control: a response appended after the lane started does mint.
    fs.appendFileSync(file, assistant('msg_new', clock + 1, [{ type: 'tool_use', id: 'toolu_new', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(1);
  });

  it('a response the proxy already witnessed is not minted again (and is, when nothing claimed it)', async () => {
    const ledger = new TurnLedger(path.join(dir, '.provian', 'model-response-ledger.json'));
    expect(ledger.claim(responseClaimKeys('anthropic', 'msg_p', ['toolu_p']), { turn_id: 'x', at: clock, provider: 'anthropic', files: [], dirs: [] })).toBe(true);
    const p = await make();
    const file = path.join(root, 'projects', 'p', 'p.jsonl');
    fs.writeFileSync(file, assistant('msg_p', clock + 1, [{ type: 'tool_use', id: 'toolu_p', name: 'Bash', input: {} }]) + '\n'
      + assistant('msg_q', clock + 2, [{ type: 'tool_use', id: 'toolu_q', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1); // msg_q only
    expect(pes[0].description).toContain('1 tool call');
  });

  it('RED: a file that existed before the lane started mints only records carrying their own time after it', async () => {
    const file = path.join(root, 'projects', 'p', 'raw.jsonl');
    const raw = (id: string, call: string): string => JSON.stringify({ id, type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] });
    fs.writeFileSync(file, raw('msg_hist', 'toolu_hist') + '\n');
    const born = Date.now(); while (Date.now() < born + 5) { /* the lane starts just after the file was born */ }
    clock = Date.now();
    const p = await make();
    // History with no time of its own, plus another untimed record written after the start: neither mints.
    fs.appendFileSync(file, raw('msg_untimed', 'toolu_untimed') + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    // Control: a record carrying its own time after the start does mint.
    fs.appendFileSync(file, assistant('msg_timed', clock + 1, [{ type: 'tool_use', id: 'toolu_timed', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('toolu_hist');
  });

  it('stands down where the process lane is the agent\'s lane, and resumes without replaying what it skipped', async () => {
    let down = true;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'sd.jsonl');
    fs.writeFileSync(file, assistant('msg_sd', clock + 1, [{ type: 'tool_use', id: 'toolu_sd', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    down = false; clock += 1_000; await p.rescan();
    fs.appendFileSync(file, assistant('msg_after', clock + 1, [{ type: 'tool_use', id: 'toolu_after', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    // RED: only the response written after it resumed; the one written while it stood down is not replayed.
    expect(p.drainPEs()).toHaveLength(1);
  });

  it('RED: history a file held at first sight never mints, even when the file is later rewritten', async () => {
    const file = path.join(root, 'projects', 'p', 'rw.jsonl');
    const raw = (id: string, call: string): string => JSON.stringify({ id, type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] });
    fs.writeFileSync(file, raw('msg_old1', 'toolu_old1') + '\n' + raw('msg_old2', 'toolu_old2') + '\n');
    const past = (Date.now() - 3_600_000) / 1000; fs.utimesSync(file, past, past);
    const born = Date.now(); while (Date.now() < born + 5) { /* the lane starts after the file */ }
    clock = Date.now();
    const p = await make();
    clock += 10; await p.rescan(); // first sight: read from its end
    // Rewritten through a temporary file (a new inode), with one new response appended.
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, fs.readFileSync(file, 'utf8') + raw('msg_new_rw', 'toolu_new_rw') + '\n'); fs.renameSync(tmp, file);
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('old');
  });

  it('RED: the response that hands the agent to the process lane is minted as the lane stands down, and a restart replays nothing', async () => {
    let down = false;
    const opts = { roots: () => [root], statePath, now, standDown: () => down, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) };
    const p = new ProviderSessionPlugin(opts); await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'setup.jsonl');
    fs.writeFileSync(file, assistant('msg_setup', clock + 1, [{ type: 'tool_use', id: 'toolu_setup', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); // read, still open (inside its settle window)
    down = true; clock += 1_000; await p.rescan();
    const setup = p.drainPEs();
    expect(setup).toHaveLength(1); // closed as read when the lane stood down
    for (const pe of setup) p.onCommitted(pe, 'submitted');
    // While the process lane owns the machine, a restart reads nothing.
    fs.appendFileSync(file, assistant('msg_owned', clock + 1, [{ type: 'tool_use', id: 'toolu_owned', name: 'Bash', input: {} }]) + '\n');
    const q = new ProviderSessionPlugin(opts); await q.init(fakeObserver()); await q.start();
    clock += 10; await q.rescan(); clock += RESPONSE_SETTLE_MS; await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
    // Let go: only what is written from then on.
    down = false; clock += 1_000; await q.rescan();
    fs.appendFileSync(file, assistant('msg_back', clock + 1, [{ type: 'tool_use', id: 'toolu_back', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await q.rescan(); clock += RESPONSE_SETTLE_MS; await q.rescan();
    const back = q.drainPEs();
    expect(back).toHaveLength(1);
    expect(JSON.stringify(back)).not.toContain('owned');
  });

  it('RED: a file the lane cannot open never keeps it from standing down', async () => {
    let down = false;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const locked = path.join(root, 'projects', 'p', 'locked.jsonl');
    fs.writeFileSync(locked, assistant('msg_locked', clock + 1, [{ type: 'tool_use', id: 'toolu_locked', name: 'Bash', input: {} }]) + '\n');
    fs.chmodSync(locked, 0o000);
    const readable = path.join(root, 'projects', 'p', 'readable.jsonl');
    fs.writeFileSync(readable, assistant('msg_readable', clock + 2, [{ type: 'tool_use', id: 'toolu_readable', name: 'Bash', input: {} }]) + '\n');
    try {
      clock += 10; await p.rescan(); // the readable response is open (inside its settle window)
      down = true; clock += 1_000; await p.rescan();
      // The stand-down pass finished past the locked file: it closed the readable response and stood down.
      expect(p.drainPEs().map(pe => pe.metadata?.tool_count)).toEqual([1]);
      expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).stoodDown).toBe(true);
    } finally { fs.chmodSync(locked, 0o600); }
  });

  it('RED: the stand-down pass leaves a response that ended after the process lane took the agent to that lane', async () => {
    let down = false; let since: number | null = null;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, standDownSinceMs: () => since, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'ceil.jsonl');
    fs.writeFileSync(file, assistant('msg_r1', clock + 1, [{ type: 'tool_use', id: 'toolu_r1', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan();
    fs.appendFileSync(file, assistant('msg_r2', clock + 100, [{ type: 'tool_use', id: 'toolu_r2', name: 'Bash', input: {} }]) + '\n');
    since = clock + 50; down = true; clock += 1_000; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    expect(pes[0].occurredAtMs).toBeLessThan(since);
  });

  it('a store first found at the takeover: a timed response before it is minted; RED: an untimed one is left to the process lane', async () => {
    let down = false;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, standDownSinceMs: () => clock + 2_000, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    await p.rescan();
    const timed = path.join(root, 'projects', 'p', 'new-timed.jsonl');
    fs.writeFileSync(timed, assistant('msg_setup_t', clock + 1, [{ type: 'tool_use', id: 'toolu_setup_t', name: 'Bash', input: {} }]) + '\n');
    const untimed = path.join(root, 'projects', 'p', 'new-untimed.jsonl');
    fs.writeFileSync(untimed, JSON.stringify({ id: 'msg_setup_u', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'toolu_setup_u', name: 'Bash', input: {} }] }) + '\n');
    down = true; clock += 3_000; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    expect(pes[0].description).toContain('1 tool call');
    expect(pes[0].occurredAtMs).toBeLessThan(clock);
  });

  it('RED: a pass already running when the takeover is seen leaves the process lane a response written after it', async () => {
    let down = false;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, standDownSinceMs: () => Date.now() + 60_000, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'inflight.jsonl');
    fs.writeFileSync(file, JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_pre', type: 'function', function: { name: 'sh', arguments: '{}' } }] }) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs()).toHaveLength(1); // a whole id-less response is complete as read
    clock += PROVIDER_SESSION_DISCOVERY_MS; // the next pass walks the stores first (it reads after the walk)
    const running = p.rescan();           // a normal pass starts
    down = true; p.tick(null);            // the takeover is seen during it
    fs.appendFileSync(file, JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'call_post', type: 'function', function: { name: 'sh', arguments: '{}' } }] }) + '\n');
    await running; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('RED: in a known store, an untimed response is the process lane\'s when it starts past the size noted at the takeover', async () => {
    let down = false;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, standDownSinceMs: () => clock - 1, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'snap.jsonl');
    const raw = (id: string, call: string): string => JSON.stringify({ id, type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] });
    fs.writeFileSync(file, raw('msg_pre', 'toolu_pre') + '\n');
    clock += 10; await p.rescan(); // known store; msg_pre open
    down = true; p.tick(null); await p.stop(); // the takeover is seen: sizes noted, stand-down pass runs
    expect(p.drainPEs().map(pe => pe.description)).toHaveLength(1);
    // Control: a store whose untimed response was appended after the sizes were noted keeps it out.
    // (The takeover time is far ahead, so only the noted size can keep a later response out.)
    const q = new ProviderSessionPlugin({ roots: () => [root], statePath: statePath + '.q', now, standDown: () => down, standDownSinceMs: () => Date.now() + 60_000, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    down = false; await q.init(fakeObserver());
    const file2 = path.join(root, 'projects', 'p', 'snap2.jsonl');
    fs.writeFileSync(file2, raw('msg_pre2', 'toolu_pre2') + '\n');
    clock += 10; await q.rescan(); clock += RESPONSE_SETTLE_MS; await q.rescan();
    expect(q.drainPEs()).toHaveLength(1); // minted while reading
    clock += 10;
    const running = q.rescan();           // a normal pass is under way
    down = true; q.tick(null);            // the takeover is seen during it: sizes noted, no new pass yet
    fs.appendFileSync(file2, raw('msg_post', 'toolu_post') + '\n'); // written after the takeover
    await running; await q.rescan();      // the stand-down pass reads it
    expect(q.drainPEs()).toHaveLength(0);
  });

  it('RED: a lane change is acted on at the next tick, not the next 5 s poll', async () => {
    let down = false;
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, standDown: () => down, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    await p.rescan();
    down = true; clock += 1_000; // well inside the poll interval
    p.tick(null);
    await p.stop(); // waits for the pass the tick started (if any), starts none
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).stoodDown).toBe(true);
  });

  it('RED: control handed back while the daemon was stopped resumes from then, never replaying what the process lane owned', async () => {
    let down = false;
    const opts = { roots: () => [root], statePath, now, standDown: () => down, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) };
    const p = new ProviderSessionPlugin(opts); await p.init(fakeObserver());
    await p.rescan();
    down = true; clock += 1_000; await p.rescan(); // stood down mid-run
    const owned = path.join(root, 'projects', 'p', 'owned.jsonl');
    fs.writeFileSync(owned, assistant('msg_owned2', clock + 1, [{ type: 'tool_use', id: 'toolu_owned2', name: 'Bash', input: {} }]) + '\n');
    await p.stop();
    // Restarted after the process lane let go: the store written while it owned the agent is not replayed.
    down = false; clock = Date.now() + 10_000;
    const q = new ProviderSessionPlugin(opts); await q.init(fakeObserver()); await q.start();
    clock += 10; await q.rescan(); clock += RESPONSE_SETTLE_MS; await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
    fs.appendFileSync(owned, assistant('msg_after2', clock + 1, [{ type: 'tool_use', id: 'toolu_after2', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await q.rescan(); clock += RESPONSE_SETTLE_MS; await q.rescan();
    expect(q.drainPEs()).toHaveLength(1);
  });

  it('RED: what was read before a rewrite counts only by its own time, even once its claims have aged out', async () => {
    let ledger = new TurnLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pv-l1-')), 'l.json'));
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, ledger: () => ledger, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'aged.jsonl');
    const raw = (id: string, call: string): string => JSON.stringify({ id, type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] });
    fs.writeFileSync(file, raw('msg_read', 'toolu_read') + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(1); // new work, minted once
    ledger = new TurnLedger(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pv-l2-')), 'l.json')); // claims aged out
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, fs.readFileSync(file, 'utf8') + raw('msg_later', 'toolu_later') + '\n'); fs.renameSync(tmp, file);
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('toolu_read');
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

  it('a file read from its end mints new untimed records; RED: only the bytes that predate the lane need their own time', async () => {
    const file = path.join(root, 'projects', 'p', 'tip.jsonl');
    const raw = (id: string, call: string): string => JSON.stringify({ id, type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] });
    fs.writeFileSync(file, raw('msg_hist2', 'toolu_hist2') + '\n');
    const past = (Date.now() - 3_600_000) / 1000; fs.utimesSync(file, past, past);
    const born = Date.now(); while (Date.now() < born + 5) { /* the lane starts after the file */ }
    clock = Date.now();
    const p = await make();
    clock += 10; await p.rescan(); // first sight: unchanged since before the lane, so read from its end
    fs.appendFileSync(file, raw('msg_new_untimed', 'toolu_new_untimed') + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('hist2');
  });

  it('RED: the store of a program set up on the OTel lane is left to that lane', async () => {
    const reg = path.join(dir, '.provian', 'program-witnesses.json');
    fs.mkdirSync(path.dirname(reg), { recursive: true });
    fs.writeFileSync(reg, JSON.stringify([{ program: 'sometool-cli', processNames: ['sometool'], lane: 'otel', setupAtMs: clock - 1, baseline: {} }]));
    const p = await make();
    const file = path.join(root, 'projects', 'p', 'o.jsonl');
    fs.writeFileSync(file, assistant('msg_o', clock + 1, [{ type: 'tool_use', id: 'toolu_o', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    // Control: with the program gone from the OTel lane, the store's next response mints here.
    fs.writeFileSync(reg, '[]');
    fs.appendFileSync(file, assistant('msg_o2', clock + 1, [{ type: 'tool_use', id: 'toolu_o2', name: 'Bash', input: {} }]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(1);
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

  it('a desktop chat whose time the same provider\'s tool turns were minted for is covered; RED: another provider\'s turns are not', () => {
    const turns = [{ provider: 'anthropic', at: 1500 }];
    expect(chatCoveredByTurns('claude', 1000, 2000, turns)).toBe(true);
    expect(chatCoveredByTurns('chatgpt', 1000, 2000, turns)).toBe(false);
    expect(chatCoveredByTurns('claude', 3_000_000, 4_000_000, turns)).toBe(false);
  });
});
