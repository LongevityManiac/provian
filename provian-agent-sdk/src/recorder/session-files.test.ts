/**
 * What session files hold that is not plainly one new thing: copies of another session, usage said twice,
 * responses saved in parts, and names that are not names. Read as the observer reads them, restarts included.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProviderSessionPlugin, PROVIDER_SESSION_DISCOVERY_MS, RESPONSE_SETTLE_MS } from '../observer/plugins/transcript/ProviderSessionPlugin';
import type { SessionDescription } from '../observer/program-witness';
import { ActivityLedger } from './activity-ledger';
import { recorderMeasures, recorderStatus } from './index';
import { LABEL_MAX, modelLabel, toolLabel } from './labels';
import { ProjectStore } from './projects';
import { SessionActivity, type ActionRow } from './session-activity';

let home: string, dir: string, clock: number, actions: ActionRow[];
const births = new Map<string, number>();
const now = () => clock;
const iso = (at: number) => new Date(at).toISOString();

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-recorder-files-')));
  dir = path.join(home, '.provian', 'recorder');
  fs.mkdirSync(dir, { recursive: true });
  clock = Date.parse('2026-12-10T12:00:00Z'); actions = []; births.clear();
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function reader(otherLanes = false) {
  const activity = new SessionActivity({ ledger: new ActivityLedger(dir, now), projects: new ProjectStore(dir, now), enabled: () => true, wantsActions: () => true, onActions: (r) => actions.push(...r), now });
  return new ProviderSessionPlugin({ home, now, recordOnly: true, otherLanes, activity, statePath: path.join(dir, otherLanes ? 'other-lanes-state.json' : 'session-state.json'), birthMs: (st) => births.get(String(st.ino)) ?? 1, tableStores: () => [] });
}
const add = (file: string, ...rows: unknown[]) => {
  const at = path.join(home, file), fresh = !fs.existsSync(at);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.appendFileSync(at, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  if (fresh) births.set(String(fs.statSync(at).ino), clock);
  fs.utimesSync(at, clock / 1000, clock / 1000);
};
/** A discovery, then long enough for a response to be complete. */
async function read(p: ProviderSessionPlugin) { for (const ms of [PROVIDER_SESSION_DISCOVERY_MS, RESPONSE_SETTLE_MS, RESPONSE_SETTLE_MS]) { clock += ms; await p.rescan(); } expect(p.drainPEs()).toEqual([]); }
async function restart(p: ProviderSessionPlugin, otherLanes = false) { await p.stop(); const next = reader(otherLanes); await next.start(); return next; }
const figures = () => recorderMeasures({ fromMs: 0, toMs: clock }, { dir, now });
const ledgerText = () => fs.readdirSync(path.join(dir, 'activity')).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, 'activity', f), 'utf8')).join('');

const line = (type: string, payload: unknown, at = clock) => ({ timestamp: iso(at), type, payload });
const meta = (id: string, over: object = {}) => line('session_meta', { id, session_id: id, originator: 'codex_cli_rs', cwd: home, source: 'cli', ...over });
const total = (n: number, at = clock) => line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 100 * n, output_tokens: 10 * n }, last_token_usage: { input_tokens: 100, output_tokens: 10 } } }, at);
const byId = (id: string, at = clock) => line('token_usage_record', { thread_id: 'any', response_id: id, model: 'gpt-x', usage: { input_tokens: 100, output_tokens: 10 } }, at);
const call = (id: string, at = clock) => line('response_item', { type: 'function_call', call_id: id, name: 'exec_command', arguments: '{}' }, at);
const said = (at = clock) => line('event_msg', { type: 'user_message', message: 'hello' }, at);
const settings = (id: string, at = clock) => line('event_msg', { type: 'thread_settings_applied', thread_id: id, thread_settings: {} }, at);
const CODEX = '.codex/sessions/rollout-a.jsonl', FORK = '.codex/sessions/rollout-b.jsonl';

describe('a Codex session that was forked', () => {
  for (const [how, own] of [['its own settings after the copy', true], ['nothing after the copy (an earlier version)', false]] as const) {
    it(`counts only what is its own, with ${how}`, async () => {
      let p = reader(); await p.start();
      add(CODEX, meta('a'), said(), call('c1'), total(1), call('c2'), total(2));
      await read(p);
      p = await restart(p);
      expect(actions).toHaveLength(2);
      // Days later, all of it is written into a new file under new times.
      clock += 3 * 86_400_000;
      add(FORK, meta('b', { forked_from_id: 'a' }), settings('a'), said(), call('c1'), total(1), call('c2'), total(2), ...(own ? [settings('b')] : []));
      await read(p);
      p = await restart(p);
      expect(figures().measures).toMatchObject({ model_responses: 2, person_messages: 1, input_tokens: 200 });
      add(FORK, said(), call('c3'), total(3));
      await read(p); await p.stop();
      expect(figures().measures).toMatchObject({ model_responses: 3, person_messages: 2, input_tokens: 300, sessions: 2 });
      expect(actions).toHaveLength(3);
    });
  }

  it('a call id already sent is never sent again, whatever file it comes in', async () => {
    let p = reader(); await p.start();
    add(CODEX, meta('a'), call('c1'));
    await read(p);
    p = await restart(p);
    add(FORK, meta('b'), call('c1'), call('c2'));
    await read(p); await p.stop();
    expect(actions).toHaveLength(2);
  });
});

describe('how a Codex session says what it used', () => {
  it('a response named by its id is not counted again by its running total, after a restart either', async () => {
    let p = reader(); await p.start();
    add(CODEX, meta('a'), byId('r1'), total(1), byId('r2'), total(2));
    await read(p);
    p = await restart(p);
    add(CODEX, total(2), byId('r3'), total(3), total(3));
    await read(p); await p.stop();
    expect(figures().measures).toMatchObject({ model_responses: 3, input_tokens: 300 });
  });

  it('recording that starts partway counts nothing from before it', async () => {
    for (const [n, before] of [[byId('r1'), total(1)], [total(1)]].entries()) {
      add(`.codex/sessions/rollout-${n}.jsonl`, meta(`s${n}`), ...before);
      births.clear();
    }
    clock += 60_000;
    const p = reader(); await p.start();
    clock += 60_000;
    add('.codex/sessions/rollout-0.jsonl', total(1), byId('r2'), total(2));
    add('.codex/sessions/rollout-1.jsonl', total(1), total(2));
    await read(p); await p.stop();
    expect(figures().measures).toMatchObject({ model_responses: 2, input_tokens: 200 });
  });
});

describe('Claude Code', () => {
  const base = (sessionId: string) => ({ sessionId, cwd: home, entrypoint: 'cli', isSidechain: false });
  const user = (s: string, uuid: string, at = clock) => ({ ...base(s), type: 'user', uuid, timestamp: iso(at), message: { role: 'user', content: 'hello' } });
  const answer = (s: string, id: string, output: number, content: unknown[], at = clock, model = 'model-x') => ({ ...base(s), type: 'assistant', timestamp: iso(at), message: { id, type: 'message', role: 'assistant', model, content, usage: { input_tokens: 5, output_tokens: output } } });

  it('a forked session\'s copied messages are the same messages', async () => {
    const p = reader(); await p.start();
    clock += 1_000;
    const old = [user('one', 'u1'), answer('one', 'm1', 3, [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }])];
    add('.claude/projects/x/one.jsonl', ...old);
    clock += 60_000;
    add('.claude/projects/x/two.jsonl', ...old.map((r) => ({ ...r, sessionId: 'two' })), user('two', 'u2'));
    await read(p); await p.stop();
    expect(figures().measures).toMatchObject({ person_messages: 2, model_responses: 1 });
    expect(actions).toHaveLength(1);
  });

  it('a response saved in parts far apart has all its tokens, once', async () => {
    const p = reader(); await p.start();
    add('.claude/projects/x/s.jsonl', answer('s', 'm1', 3, [{ type: 'text', text: 'x' }]));
    await read(p);
    expect(figures().measures).toMatchObject({ model_responses: 1, output_tokens: 3 });
    add('.claude/projects/x/s.jsonl', answer('s', 'm1', 250, [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]));
    await read(p); await p.stop();
    expect(figures().measures).toMatchObject({ model_responses: 1, input_tokens: 5, output_tokens: 250 });
  });

  it('no name in a row or an action is a path, a title or longer than an app takes', async () => {
    const p = reader(); await p.start();
    const names = ['Bash', 'src/AcmeMerger/plan.ts', 'AcmeMerger.md', 'mcp__AcmeMerger__query', 'mcp___Users_ana_AcmeMerger_server_js__run', 'mcp_AcmeMerger_query', 'n'.repeat(81)];
    const models = ['claude-opus-5-6', 'models/Users/ana/AcmeMerger/llama.gguf', 'AcmeMerger.gguf', 'C:/AcmeMerger', `m${'x'.repeat(100)}`, 'vendor/model-4.1'];
    add('.claude/projects/x/s.jsonl', answer('s', 'm', 1, names.map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} }))), ...models.map((m, i) => answer('s', `m${i}`, 1, [{ type: 'text', text: 'x' }], clock, m)));
    add(CODEX, meta('a'), line('turn_context', { model: 'models/Users/ana/AcmeMerger/llama.gguf', cwd: home }), total(1));
    const acp = (id: string, tool: object) => ({ timestamp_us: clock * 1000, method: 'session/update', params: { sessionId: 'g', update: { sessionUpdate: 'tool_call', toolCallId: `call-1db2831d-6d60-440c-be4e-271a8bbae8a${id}-0`, title: 'AcmeMerger', rawInput: {}, ...tool } } });
    add('.grok/sessions/x/g/updates.jsonl', acp('a', {}), acp('b', { _meta: { 'x.ai/tool': { name: 'read_file' } } }));
    await read(p); await p.stop();
    expect(actions.map((a) => [a.type, a.tool]).sort()).toEqual([
      ['command', 'Bash'], ['mcp', 'other'], ['mcp', 'query'], ['mcp', 'run'], ['other', 'other'], ['other', 'other'], ['other', 'other'], ['other', 'other'], ['read', 'read_file'],
    ]);
    expect(new Set(figures().models)).toEqual(new Set(['claude-opus-5-6', 'other', 'vendor/model-4.1', 'model-x']));
    expect(ledgerText() + JSON.stringify(actions)).not.toMatch(/Acme|Users/);
    expect(figures().models.every((m) => m.length <= LABEL_MAX)).toBe(true);
  });
});

it('real names pass as they are', () => {
  for (const m of ['gpt-5.3-codex', 'gpt-4.1', 'gemini-2.5-pro', 'us.anthropic.claude-opus-4-1-20250805-v1:0', 'qwen2.5-coder:7b', 'anthropic/claude-3.5-sonnet', 'claude-opus-4@20250514']) expect(modelLabel(m)).toBe(m);
  expect(modelLabel('ft:gpt-4o-mini:acme:merger:abc')).toBe('ft:gpt-4o-mini');
  expect(modelLabel('arn:aws:bedrock:us-east-1:123456789012:inference-profile/x')).toBe('other');
  for (const t of ['Bash', 'apply_patch', 'exec_command', 'TodoWrite']) expect(toolLabel(t)).toBe(t);
});

describe('programs witnessed on another lane', () => {
  const claude = (id: string) => ({ sessionId: 's', cwd: home, entrypoint: 'cli', type: 'assistant', timestamp: iso(clock), message: { id, type: 'message', role: 'assistant', model: 'model-x', content: [{ type: 'tool_use', id: `t-${id}`, name: 'Bash', input: {} }], usage: { input_tokens: 5, output_tokens: 1 } } });
  const setUp = (...programs: object[]) => fs.writeFileSync(path.join(home, '.provian', 'program-witnesses.json'), JSON.stringify(programs.map((p) => ({ processNames: ['some-bin'], setupAtMs: 1, baseline: {}, ...p }))));
  const session = (root: string) => ({ root, maxDepth: 5, suffix: '.jsonl', timestamp: 'timestamp', providerRecords: true, rules: [] }) satisfies SessionDescription;

  /** What the full observer runs: its own lane, and the reader beside it. */
  async function both() {
    const activity = new SessionActivity({ ledger: new ActivityLedger(dir, now), projects: new ProjectStore(dir, now), enabled: () => true, now });
    const lane = new ProviderSessionPlugin({ home, now, activity, birthMs: (st) => births.get(String(st.ino)) ?? 1, tableStores: () => [], processes: () => [{ pid: 9, comm: 'claude', realExe: '/h/.local/share/claude/versions/2.1.0', exe: '/h/.local/share/claude/versions/2.1.0', argv: ['claude'], startMs: 1 }] });
    await lane.init({ log: () => undefined, observerDeviceWitness: () => null } as never);
    const beside = reader(true);
    await lane.start(); await beside.start();
    const minted: number[] = [];
    return { minted, lane, beside, pass: async () => { for (const ms of [PROVIDER_SESSION_DISCOVERY_MS, RESPONSE_SETTLE_MS, RESPONSE_SETTLE_MS]) { clock += ms; await lane.rescan(); await beside.rescan(); minted.push(...lane.drainPEs().map(() => 1)); expect(beside.drainPEs()).toEqual([]); } } };
  }

  for (const [name, program] of [
    ['the proxy', () => ({ program: 'claude-code', lane: 'model_proxy' })],
    ['OpenTelemetry', () => ({ program: 'claude-code', lane: 'otel' })],
    ['a description', () => ({ program: 'claude-code', lane: 'transcript', session: session(path.join(home, '.claude', 'projects')) })],
  ] as const) {
    it(`${name}: the sessions are counted, and nothing more is minted for them`, async () => {
      setUp(program());
      const o = await both();
      add('.claude/projects/x/s.jsonl', claude('m1'), claude('m2'));
      add('.codex/sessions/rollout-c.jsonl', meta('c'), call('c1'), total(1));
      await o.pass();
      expect(o.minted).toEqual([]);
      expect(figures()).toMatchObject({ measures: { model_responses: 3 } });
      expect(figures().tools.sort()).toEqual(['claude-code', 'codex']);
      expect(recorderStatus({ dir, now }).sessions_not_counted).toEqual([]);
      await o.beside.stop();
    });
  }

  it('a program that moves between lanes is counted once and minted only on this one', async () => {
    const o = await both();
    add('.claude/projects/x/s.jsonl', claude('m1'));
    await o.pass();
    expect([o.minted.length, figures().measures.model_responses]).toEqual([1, 1]);
    setUp({ program: 'claude-code', lane: 'otel' });
    await o.pass();
    add('.claude/projects/x/s.jsonl', claude('m2'));
    add('.claude/projects/x/new.jsonl', claude('m3'));
    await o.pass();
    expect([o.minted.length, figures().measures.model_responses]).toEqual([1, 3]);
    setUp();
    await o.pass();
    add('.claude/projects/x/s.jsonl', claude('m4'));
    await o.pass();
    expect([o.minted.length, figures().measures.model_responses]).toEqual([2, 4]);
    await o.beside.stop();
  });

  it('what this lane read before a program left it is not read again', async () => {
    const o = await both();
    add('.claude/projects/x/s.jsonl', claude('m1'));
    await o.pass();
    // Long ago, as far as the record's memory of what it wrote goes.
    fs.rmSync(path.join(dir, 'activity'), { recursive: true });
    setUp({ program: 'claude-code', lane: 'otel' });
    await o.pass();
    add('.claude/projects/x/s.jsonl', claude('m2'));
    await o.pass(); await o.beside.stop();
    expect(figures().measures.model_responses).toBe(1);
  });

  it('a store described outside its tool\'s folder is that tool\'s; a program with no session file is named in the status', async () => {
    setUp({ program: 'claude-worker', lane: 'transcript', session: session(path.join(home, 'srv', 'agent')) }, { program: 'my-bot', lane: 'model_proxy' });
    let p = reader(true); await p.start();
    clock += 60_000; await p.rescan();
    add('srv/agent/deep/s.jsonl', claude('m1'));
    await read(p);
    p = await restart(p, true);
    add('srv/agent/deep/s.jsonl', claude('m2'));
    await read(p); await p.stop();
    expect(figures()).toMatchObject({ tools: ['claude-code'], measures: { model_responses: 2 } });
    expect(recorderStatus({ dir, now }).sessions_not_counted).toEqual([{ program: 'my-bot', lane: 'model_proxy' }]);
  });

  it('on a computer with no wallet, one reader reads them all', async () => {
    setUp({ program: 'claude-code', lane: 'transcript', session: session(path.join(home, '.claude', 'projects')) }, { program: 'codex-cli', lane: 'otel' });
    const p = reader(); await p.start();
    add('.claude/projects/x/s.jsonl', claude('m1'));
    add(CODEX, meta('a'), total(1));
    await read(p); await p.stop();
    expect(figures().measures.model_responses).toBe(2);
  });

  it('with every program on this lane, the reader beside it looks at nothing', async () => {
    const p = reader(true); await p.start();
    add('.claude/projects/x/s.jsonl', claude('m1'));
    await read(p); await p.stop();
    expect((JSON.parse(fs.readFileSync(path.join(dir, 'other-lanes-state.json'), 'utf8')) as { files: object }).files).toEqual({});
  });
});
