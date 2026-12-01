import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readProviderRecord } from './provider-formats';
import { ProviderSessionPlugin, RESPONSE_SETTLE_MS, processLaneOwnsMachine, processLaneOwnsFromDisk, storeNames } from './ProviderSessionPlugin';
import { TurnLedger, responseClaimKeys } from '../../turn-ledger';
import { claimAgentLane, readAgentLane, readAgentLaneRecord, moveAgentLaneToSessionFiles } from '../../agent-lane-claim';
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

  const laneClaim = (file: string) => ({
    record: () => readAgentLaneRecord(file),
    claim: () => claimAgentLane('session_files', file, now),
    // The agent's launcher program is the one that writes the `.sometool` store.
    isAgentStore: (names: readonly string[]) => names.includes('sometool'),
    moveHere: () => moveAgentLaneToSessionFiles(file, now),
  });
  const makeOn = async (claimFile: string, state = statePath): Promise<ProviderSessionPlugin> => {
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath: state, now, agentLane: laneClaim(claimFile), registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    return p;
  };
  const call = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: {} });
  const untimed = (id: string, calls = 1) => JSON.stringify({ role: 'assistant', tool_calls: Array.from({ length: calls }, (_, i) => ({ id: `${id}_${i}`, type: 'function', function: { name: 'sh', arguments: '{}' } })) });

  it('on an unclaimed agent machine the first lane to mint claims it, with no cut; RED: the process lane then never mints', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    const p = await makeOn(claimFile);
    const file = path.join(root, 'projects', 'p', 'claim.jsonl');
    fs.writeFileSync(file, assistant('msg_c1', clock + 1, [call('toolu_c1')]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(1);
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: null });
    expect(claimAgentLane('process', claimFile)).toBe(false);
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
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    const pes = p.drainPEs();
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
    fs.appendFileSync(a, untimed('call_moves', 4) + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: clock });
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(b, untimed('call_after', 2) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
  });

  it('RED: a response closed in the pass in which another lane moved the machine is not minted, until this lane has applied the cut', async () => {
    const cutAt = clock + 5;
    let reads = 0;
    // The claim reads 'process' when the pass begins and has moved by the time the response closes.
    const moving = { record: () => (++reads <= 2 ? { lane: 'process' as const, cutMs: null } : { lane: 'session_files' as const, cutMs: cutAt }), claim: () => false, isAgentStore: () => true, moveHere: () => null };
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, agentLane: moving, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'mid.jsonl');
    fs.writeFileSync(file, untimed('call_mid') + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    clock += 10; await p.rescan(); // the next pass applies the cut
    fs.appendFileSync(file, untimed('call_next', 2) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
  });

  it('a move another lane made is applied before this lane reads on; RED: an untimed record already in a store then never mints, one with its own time after the cut does', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const p = await makeOn(claimFile);
    const b = path.join(root, 'projects', 'p', 'late.jsonl');
    fs.writeFileSync(b, JSON.stringify({ type: 'user', timestamp: iso(clock), message: { role: 'user', content: 'x' } }) + '\n');
    clock += 10; await p.rescan();
    // The described lane moved the machine; this lane has not read since.
    clock += 10; const moved = moveAgentLaneToSessionFiles(claimFile, now);
    expect(moved).toEqual({ lane: 'session_files', cutMs: clock });
    fs.appendFileSync(b, untimed('call_held') + '\n');
    fs.appendFileSync(b, assistant('msg_timed', clock + 1, [call('toolu_t1'), call('toolu_t2')]) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([2]);
    fs.appendFileSync(b, untimed('call_new', 3) + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([3]);
  });

  const rawMessage = (id: string, calls: number) => JSON.stringify({ type: 'message', role: 'assistant', id, model: 'claude-opus-5-5', content: Array.from({ length: calls }, (_, i) => ({ type: 'tool_use', id: `${id}_t${i}`, name: 'Bash', input: {} })), usage: { input_tokens: 10, output_tokens: 2 } });

  it('RED: an untimed response read in the pass that moves the machine is before the cut, even when read in the cut\'s own millisecond', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const p = await makeOn(claimFile);
    const file = path.join(root, 'projects', 'p', 'raw.jsonl');
    fs.writeFileSync(file, rawMessage('msg_R0', 1) + '\n');
    clock += 10; await p.rescan(); // R0 open
    fs.appendFileSync(file, rawMessage('msg_R1', 2) + '\n');
    await p.rescan(); // R1 closes R0 (the move) and opens in the cut's own millisecond
    expect(readAgentLaneRecord(claimFile)).toEqual({ lane: 'session_files', cutMs: clock });
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(file, rawMessage('msg_R2', 3) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([3]);
  });

  it('RED: a response still open when another lane\'s cut is applied is before the cut, wherever its records fall', async () => {
    const cutAt = clock + 5;
    let moved = false;
    const lane = { record: () => (moved ? { lane: 'session_files' as const, cutMs: cutAt } : { lane: 'process' as const, cutMs: null }), claim: () => false, isAgentStore: () => true, moveHere: () => null };
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, agentLane: lane, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'open.jsonl');
    fs.writeFileSync(file, '');
    clock += 10; await p.rescan();
    fs.appendFileSync(file, rawMessage('msg_open', 2) + '\n');
    clock += 10; await p.rescan(); // read after the cut's time, still open
    moved = true;
    clock += 10; await p.rescan(); // the cut is applied with the response open
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(file, rawMessage('msg_later', 3) + '\n');
    clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
    expect(p.drainPEs().map(x => x.metadata?.tool_count)).toEqual([3]);
  });

  it('RED: a store replaced before this lane applies another lane\'s cut holds only history', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    // Not the agent's own store, so only another lane (the described one) moves the machine.
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, agentLane: { ...laneClaim(claimFile), isAgentStore: () => false }, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const b = path.join(root, 'projects', 'p', 'replaced.jsonl');
    fs.writeFileSync(b, untimed('call_old1') + '\n');
    clock += 10; await p.rescan(); // read under the process lane: not minted here
    fs.appendFileSync(b, untimed('call_old2', 4) + '\n');
    clock += 10; await p.rescan();
    // Another lane moves the machine; the harness then saves the store whole, as a new file.
    clock += 10; moveAgentLaneToSessionFiles(claimFile, now);
    const tmp = b + '.new';
    fs.writeFileSync(tmp, fs.readFileSync(b, 'utf8') + untimed('call_old3', 5) + '\n');
    fs.renameSync(tmp, b);
    clock += 10; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(b, untimed('call_new', 2) + '\n');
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
    fs.writeFileSync(unseen, untimed('call_unseen', 4) + '\n');
    fs.appendFileSync(a, untimed('call_moves') + '\n');
    clock += 10; await p.rescan(); // a's response moves the machine; unseen is not yet found
    expect(readAgentLane(claimFile)).toBe('session_files');
    clock += 10; await p.rescan(); await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(unseen, untimed('call_after', 2) + '\n');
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
  });

  it('the agent\'s own store kept under a shared directory (~/.config/<app>) moves the machine; RED: one named for another program there does not', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const config = path.join(dir, '.config');
    for (const app of ['othercli', 'sometool']) fs.mkdirSync(path.join(config, app, 'projects'), { recursive: true });
    const p = new ProviderSessionPlugin({ roots: () => [config], statePath, now, agentLane: laneClaim(claimFile), registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const other = path.join(config, 'othercli', 'projects', 's.jsonl');
    const own = path.join(config, 'sometool', 'projects', 's.jsonl');
    fs.writeFileSync(other, ''); fs.writeFileSync(own, '');
    clock += 10; await p.rescan();
    fs.appendFileSync(other, untimed('call_other', 2) + '\n');
    clock += 10; await p.rescan(); await p.rescan();
    expect(readAgentLane(claimFile)).toBe('process');
    fs.appendFileSync(own, untimed('call_own') + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLane(claimFile)).toBe('session_files');
  });

  it('a store another program writes (a CLI the agent runs as a command) never moves the machine; RED: the agent\'s own store does', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    expect(claimAgentLane('process', claimFile)).toBe(true);
    const other = path.join(dir, '.othercli'); fs.mkdirSync(path.join(other, 's'), { recursive: true });
    const p = new ProviderSessionPlugin({ roots: () => [root, other], statePath, now, agentLane: laneClaim(claimFile), registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const sub = path.join(other, 's', 'run.jsonl');
    fs.writeFileSync(sub, '');
    const own = path.join(root, 'projects', 'p', 'own.jsonl');
    fs.writeFileSync(own, '');
    clock += 10; await p.rescan();
    fs.appendFileSync(sub, untimed('call_sub', 2) + '\n');
    clock += 10; await p.rescan(); await p.rescan();
    expect(readAgentLane(claimFile)).toBe('process');
    expect(p.drainPEs()).toHaveLength(0);
    fs.appendFileSync(own, untimed('call_own') + '\n');
    clock += 10; await p.rescan();
    expect(readAgentLane(claimFile)).toBe('session_files');
  });

  it('RED: a response closed after the process lane took the machine mid-pass is not minted here', async () => {
    // The pass began with no claim held; the process lane claims during it, so this lane's claim is refused.
    const raced = { record: () => null, claim: () => false, isAgentStore: () => true, moveHere: () => null };
    const p = new ProviderSessionPlugin({ roots: () => [root], statePath, now, agentLane: raced, registry: new ProgramWitnessRegistry(path.join(dir, '.provian', 'program-witnesses.json')) });
    await p.init(fakeObserver());
    const file = path.join(root, 'projects', 'p', 'raced.jsonl');
    fs.writeFileSync(file, untimed('call_raced') + '\n');
    clock += 10; await p.rescan();
    expect(p.drainPEs()).toHaveLength(0);
  });

  it('RED: a claim that cannot be read stops this lane at the next tick, and a fixed claim resumes from then without replay', async () => {
    const claimFile = path.join(dir, '.provian', 'agent-lane.json');
    const p = await makeOn(claimFile);
    await p.rescan();
    fs.mkdirSync(path.dirname(claimFile), { recursive: true }); fs.writeFileSync(claimFile, 'not json');
    clock += 1_000; p.tick(null); await p.stop();
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).stoodDown).toBe(true);
    const file = path.join(root, 'projects', 'p', 'owned3.jsonl');
    fs.writeFileSync(file, assistant('msg_owned3', clock + 1, [call('toolu_owned3')]) + '\n');
    const q = await makeOn(claimFile); await q.start();
    clock += RESPONSE_SETTLE_MS; await q.rescan();
    expect(q.drainPEs()).toHaveLength(0);
    fs.unlinkSync(claimFile); clock = Date.now() + 10_000; await q.rescan();
    fs.appendFileSync(file, assistant('msg_after3', clock + 1, [call('toolu_after3')]) + '\n');
    clock += 10; await q.rescan(); clock += RESPONSE_SETTLE_MS; await q.rescan();
    const pes = q.drainPEs();
    expect(pes).toHaveLength(1);
    expect(JSON.stringify(pes)).not.toContain('owned3');
  });

  it('RED: a file the lane cannot open never stops the pass', async () => {
    const p = await make();
    const locked = path.join(root, 'projects', 'p', 'locked.jsonl');
    fs.writeFileSync(locked, assistant('msg_locked', clock + 1, [{ type: 'tool_use', id: 'toolu_locked', name: 'Bash', input: {} }]) + '\n');
    fs.chmodSync(locked, 0o000);
    const readable = path.join(root, 'projects', 'p', 'readable.jsonl');
    fs.writeFileSync(readable, assistant('msg_readable', clock + 2, [{ type: 'tool_use', id: 'toolu_readable', name: 'Bash', input: {} }]) + '\n');
    try {
      clock += 10; await p.rescan(); clock += RESPONSE_SETTLE_MS; await p.rescan();
      expect(p.drainPEs()).toHaveLength(1);
    } finally { fs.chmodSync(locked, 0o600); }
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
