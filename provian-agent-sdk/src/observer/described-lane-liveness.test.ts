/**
 * The described lane mints a response only when it was written live, by the described program running
 * on this machine when the lane read it. Real file times and the real clock are used here (no pinned
 * times), with the process table injected.
 *
 * RED controls: a backdated append, a postdated append, an append while no process of the program runs
 * (or the process table cannot be read), a real session copied into a new file, and an edited line with
 * a new call id and a fresh time each mint nothing; positive controls: an OpenClaw session written live
 * (its gateway process running) and a SQLite session written live keep minting.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configureProgram, ProgramWitnessRegistry, type SessionDescription } from './program-witness';
import { TranscriptPlugin } from './plugins/transcript/TranscriptPlugin';
import { sqliteAvailability } from './plugins/transcript/record-store';
import { LIVE_WRITE_LAG_MS, type RunningProcess } from './running-programs';
import type { ProvianObserver } from './ProvianObserver';
import type { PluginPE } from './types';

const FIXTURE = path.join(__dirname, 'plugins', 'transcript', '__fixtures__', 'openclaw-session.jsonl');
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
const observer = { log: () => {}, observerDeviceWitness: () => ({ type: 'observer_device', identity: 'device', attestation_tier: 'software' }) } as unknown as ProvianObserver;
const fixtureLines = (): Array<Record<string, unknown>> => fs.readFileSync(FIXTURE, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);

/** A description of OpenClaw's session store, as an agent writes one. */
const openclawSpec = (root: string): SessionDescription => ({
  root, maxDepth: 0, suffix: '.jsonl', timestamp: 'timestamp', responseId: 'id', atomicResponses: true, responseParts: 'message.content.*',
  rules: [
    { kind: 'model_response', where: [{ path: 'type', equals: 'message' }, { path: 'message.role', equals: 'assistant' }] },
    { kind: 'tool_call', at: 'message.content.*', where: [{ path: 'type', equals: 'toolCall' }], name: 'name', id: 'id', input: 'arguments' },
    { kind: 'ignore', at: 'message.content.*', where: [{ path: 'type', equals: 'thinking' }] },
    { kind: 'ignore', at: 'message.content.*', where: [{ path: 'type', equals: 'text' }] },
    { kind: 'tool_result', where: [{ path: 'message.role', equals: 'toolResult' }], id: 'message.toolCallId' },
    { kind: 'user_prompt', where: [{ path: 'message.role', equals: 'user' }] },
    { kind: 'ignore', where: [{ path: 'type', equals: 'session' }] },
    { kind: 'ignore', where: [{ path: 'type', equals: 'model_change' }] },
    { kind: 'ignore', where: [{ path: 'type', equals: 'thinking_level_change' }] },
    { kind: 'ignore', where: [{ path: 'type', equals: 'custom' }] },
  ],
});

/** OpenClaw's gateway process, as `ps` shows it on the agent's machine. */
const gateway: RunningProcess = { pid: 4242, comm: 'openclaw-gateway', exe: '/usr/bin/node', argv: ['openclaw-gateway'] };

function openclawStore(identity: (home: string) => { processNames: string[]; scriptPaths?: string[] } = () => ({ processNames: ['openclaw'] })) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'described-live-')); homes.push(h);
  const root = path.join(h, '.openclaw', 'agents', 'main', 'sessions'); fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'session.jsonl');
  // The session's first turn (history: in the setup baseline, which configure validates against).
  fs.writeFileSync(file, fixtureLines().slice(0, 6).map(r => JSON.stringify(r)).join('\n') + '\n');
  const registryFile = path.join(h, '.provian', 'program-witnesses.json');
  // Described half an hour ago, so a record the rule refuses is still after setup.
  configureProgram({ program: 'openclaw', ...identity(h), lane: 'transcript', session: openclawSpec(root) }, registryFile, Date.now() - 30 * 60_000);
  return { h, root, file, registry: new ProgramWitnessRegistry(registryFile) };
}

/** The fixture's assistant response at index `i`, as a fresh line: new entry and call ids, its own time `at`. */
function assistantLine(i: 0 | 1, at: number, tag: string): string {
  const assistants = fixtureLines().filter(r => (r.message as { role?: string } | undefined)?.role === 'assistant');
  const r = JSON.parse(JSON.stringify(assistants[i])) as { id: string; timestamp: string; message: { content: Array<{ type: string; id?: string }> } };
  r.id = `entry-${tag}`; r.timestamp = new Date(at).toISOString();
  r.message.content.forEach((c, n) => { if (c.type === 'toolCall') c.id = `call-${tag}-${n}`; });
  return JSON.stringify(r) + '\n';
}

describe('the described lane mints only what was written live', () => {
  let table: RunningProcess[] | null = [gateway];
  const lane = async (f: ReturnType<typeof openclawStore>): Promise<TranscriptPlugin> => {
    const p = new TranscriptPlugin({ home: f.h, registry: f.registry, processes: () => table });
    await p.init(observer); await p.start(); return p;
  };
  const pass = async (p: TranscriptPlugin): Promise<PluginPE[]> => { await p.rescan(); const pes = p.drainPEs(); for (const pe of pes) p.onCommitted(pe, 'submitted'); return pes; };

  it('an OpenClaw session written live, its gateway running, mints one PE per response', async () => {
    table = [gateway];
    const f = openclawStore();
    const p = await lane(f);
    fs.appendFileSync(f.file, assistantLine(0, Date.now(), 'a') + assistantLine(1, Date.now(), 'b'));
    const pes = await pass(p);
    expect(pes.map(pe => pe.metadata?.tool_count)).toEqual([3, 1]);
    expect(p.captureHealth().refusedNotLive).toEqual({});
    await p.stop();
  });

  it('RED: a backdated or postdated append mints nothing; a live one after them does', async () => {
    table = [gateway];
    const f = openclawStore();
    const p = await lane(f);
    await pass(p);
    fs.appendFileSync(f.file, assistantLine(0, Date.now() - LIVE_WRITE_LAG_MS - 60_000, 'old') + assistantLine(1, Date.now() + 60_000, 'future'));
    expect(await pass(p)).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ backdated: 1, postdated: 1 });
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'live'));
    expect(await pass(p)).toHaveLength(1);
    await p.stop();
  });

  it('RED: an append written while no process of the program runs mints nothing; one written while it runs does', async () => {
    const f = openclawStore();
    table = [{ pid: 1, comm: 'sshd', exe: '/usr/sbin/sshd', argv: ['/usr/sbin/sshd'] }, { pid: process.pid, comm: 'openclaw', argv: ['openclaw'] }];
    const p = await lane(f);
    fs.appendFileSync(f.file, assistantLine(0, Date.now(), 'none'));
    expect(await pass(p)).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    // Control: the program's own executable name, by the registry's process identity, makes the next append live.
    table = [{ pid: 2, comm: 'openclaw', exe: '/usr/local/bin/openclaw', argv: ['/usr/local/bin/openclaw', 'gateway'] }];
    await pass(p);
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'back'));
    expect(await pass(p)).toHaveLength(1);
    await p.stop();
  });

  it('RED: a program described as a node script is not running because node_exporter, node-red or another node script is; its gateway running its script is', async () => {
    // Atlas's description: the gateway is a node process whose script lives in the openclaw package.
    const pkg = (home: string) => path.join(home, '.local', 'lib', 'node_modules', 'openclaw');
    const f = openclawStore(home => ({ processNames: ['openclaw', 'node'], scriptPaths: [pkg(home)] }));
    table = [
      { pid: 11, comm: 'node_exporter', exe: '/usr/local/bin/node_exporter', argv: ['/usr/local/bin/node_exporter', '--web.listen-address=:9100'] },
      { pid: 12, comm: 'node-red', exe: '/usr/bin/node', argv: ['node-red', '/usr/lib/node_modules/node-red/red.js'] },
      { pid: 13, comm: 'node', exe: '/usr/bin/node', argv: ['node', '/srv/app/server.js'] },
      { pid: 14, comm: 'node.js', exe: '/opt/node.js', argv: ['/opt/node.js'] },
    ];
    const p = await lane(f);
    fs.appendFileSync(f.file, assistantLine(0, Date.now(), 'exporter'));
    expect(await pass(p)).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    // Control: Atlas's gateway (its thread named MainThread, argv[0] retitled, its script in the package) makes the next append live.
    table = [...table, { pid: 4243, comm: 'MainThread', exe: '/usr/bin/node', argv: ['openclaw-gateway', path.join(pkg(f.h), 'dist', 'index.js'), 'gateway'] }];
    await pass(p);
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'atlas'));
    expect(await pass(p)).toHaveLength(1);
    await p.stop();
  });

  it('a node process running the described script counts by its script alone (no program name in it); RED: the same script path outside the package does not', async () => {
    const pkg = (home: string) => path.join(home, '.local', 'lib', 'node_modules', 'openclaw');
    const f = openclawStore(home => ({ processNames: ['openclaw', 'node'], scriptPaths: [pkg(home)] }));
    table = [{ pid: 21, comm: 'MainThread', exe: '/usr/bin/node', argv: ['node', path.join(path.dirname(pkg(f.h)), 'openclaw-fork', 'dist', 'index.js')] }];
    const p = await lane(f);
    fs.appendFileSync(f.file, assistantLine(0, Date.now(), 'fork'));
    expect(await pass(p)).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    table = [{ pid: 22, comm: 'MainThread', exe: '/usr/bin/node', argv: ['node', path.join(pkg(f.h), 'dist', 'index.js'), 'gateway'] }];
    await pass(p);
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'script'));
    expect(await pass(p)).toHaveLength(1);
    await p.stop();
  });

  it('RED: a process table that cannot be read never refuses a response for good: it waits, across a restart, and mints once the table reads', async () => {
    const f = openclawStore();
    table = [gateway];
    let p = await lane(f);
    table = null;
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'unreadable'));
    expect(await pass(p)).toEqual([]);
    let health = p.captureHealth();
    expect(health.refusedNotLive).toEqual({});
    expect(health.waitingForProcessTable).toBe(1);
    await p.stop();
    p = await lane(f);
    expect(await pass(p)).toEqual([]);
    table = [gateway];
    expect(await pass(p)).toHaveLength(1);
    health = p.captureHealth();
    expect(health.refusedNotLive).toEqual({});
    expect(health.waitingForProcessTable).toBe(0);
    await p.stop();
  });

  it('a response read only after its program exited mints: the program was seen running when it was written', async () => {
    const f = openclawStore();
    table = [gateway];
    const p = await lane(f);
    await pass(p); // the lane sees the gateway running
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'short'));
    table = []; // it exits before the lane's next pass reads the store
    expect(await pass(p)).toHaveLength(1);
    await p.stop();
  });

  it('RED: a real session copied into the store as a new file mints nothing; a session file written live does', async () => {
    table = [gateway];
    const f = openclawStore();
    const p = await lane(f);
    await pass(p);
    // A session from five minutes ago (after setup) copied in: the copy is born now.
    fs.writeFileSync(path.join(f.root, 'copied.jsonl'), fixtureLines().map(r => JSON.stringify({ ...r, timestamp: new Date(Date.now() - 5 * 60_000).toISOString() })).join('\n') + '\n');
    expect(await pass(p)).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ before_file_birth: 2 });
    fs.writeFileSync(path.join(f.root, 'new.jsonl'), fixtureLines().slice(0, 4).map(r => JSON.stringify({ ...r, timestamp: new Date().toISOString() })).join('\n') + '\n' + assistantLine(0, Date.now(), 'new'));
    expect((await pass(p)).map(pe => pe.metadata?.tool_count)).toEqual([3]);
    await p.stop();
  });

  it('RED: a line edited in place, with a new call id and a fresh time, never mints; one appended after does', async () => {
    table = [gateway];
    const f = openclawStore();
    const p = await lane(f);
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'e1'));
    expect(await pass(p)).toHaveLength(1);
    const edited = fs.readFileSync(f.file, 'utf8').replace(/entry-e1/g, 'entry-e1x').replace(/call-e1-/g, 'call-e1x-');
    fs.writeFileSync(f.file, edited);
    expect(await pass(p)).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ reread_after_rewrite: 1 });
    fs.appendFileSync(f.file, assistantLine(1, Date.now(), 'e2'));
    expect(await pass(p)).toHaveLength(1);
    await p.stop();
  });
});

describe('a Link spend witnessed from a session store', () => {
  it('mints only from a result written live, for a call written live; RED: a result for a call refused as not live mints nothing', async () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'described-live-spend-')); homes.push(h);
    const root = path.join(h, 'sessions'); fs.mkdirSync(root);
    const file = path.join(root, 'main.jsonl');
    const row = (r: unknown): string => JSON.stringify(r) + '\n';
    const spec: SessionDescription = { root, maxDepth: 0, suffix: '.jsonl', timestamp: 'timestamp', responseId: 'id', atomicResponses: true, responseParts: 'calls.*',
      rules: [{ kind: 'model_response', where: [{ path: 'kind', equals: 'response' }] }, { kind: 'tool_call', at: 'calls.*', name: 'name', id: 'id', input: 'arguments' }, { kind: 'tool_result', where: [{ path: 'kind', equals: 'result' }], text: 'text', id: 'call_id' }] };
    fs.writeFileSync(file, row({ kind: 'response', id: 'baseline', timestamp: Date.now() - 40 * 60_000, calls: [{ id: 'baseline-call', name: 'Read' }] }));
    const registryFile = path.join(h, '.provian', 'program-witnesses.json');
    configureProgram({ program: 'demo', processNames: ['demo'], lane: 'transcript', session: spec }, registryFile, Date.now() - 30 * 60_000);
    let table: RunningProcess[] = [];
    const p = new TranscriptPlugin({ home: h, registry: new ProgramWitnessRegistry(registryFile), processes: () => table });
    await p.init(observer); await p.start();
    const pass = async (): Promise<PluginPE[]> => { await p.rescan(); const pes = p.drainPEs(); for (const pe of pes) p.onCommitted(pe, 'submitted'); return pes; };
    const call = (id: string, spendId: string) => row({ kind: 'response', id, timestamp: Date.now(), calls: [{ id: `call-${id}`, name: 'Bash', arguments: { command: 'link-cli spend-request retrieve ' + spendId } }] });
    const result = (id: string, spendId: string) => row({ kind: 'result', call_id: `call-${id}`, timestamp: Date.now(), text: JSON.stringify({ id: spendId, object: 'spend_request', status: 'succeeded', amount: 3500, currency: 'usd', merchant_name: 'Stripe Press' }) });
    const refusedId = 'lsrq_9ZyXwVuTsRqPoNmLkJiHgFe', liveId = 'lsrq_1AbCdEfGhIjKlMnOpQrStUv';
    // The call is written while the program is not running: refused, and so is the spend its result names.
    fs.appendFileSync(file, call('refused', refusedId));
    expect(await pass()).toEqual([]);
    table = [{ pid: 3, comm: 'demo', argv: ['demo'] }];
    fs.appendFileSync(file, result('refused', refusedId));
    expect(await pass()).toEqual([]);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_running: 2 });
    // Control: a live call and its live result mint the response and the spend.
    fs.appendFileSync(file, call('live', liveId));
    expect((await pass()).map(pe => pe.actionType)).toEqual(['agent_tool_orchestration']);
    fs.appendFileSync(file, result('live', liveId));
    expect((await pass()).map(pe => [pe.actionType, pe.metadata?.link_spend_id])).toEqual([['link_spend', liveId]]);
    await p.stop();
  });
});

const sqlite = sqliteAvailability().available;
type Db = { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void };

describe.skipIf(!sqlite)('the described lane mints only what was written live: a SQLite store', () => {
  const rules: SessionDescription['rules'] = [
    { kind: 'user_prompt', where: [{ path: 'kind', equals: 'prompt' }] },
    { kind: 'tool_call', where: [{ path: 'kind', equals: 'call' }], name: 'name', id: 'id' },
    { kind: 'turn_end', where: [{ path: 'kind', equals: 'final' }] },
  ];
  it('a session written live mints; RED: rows inserted with an old creation time, or while the program is not running, never do', async () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'described-live-sql-')); homes.push(h);
    const root = path.join(h, 'agents'); fs.mkdirSync(root);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => Db };
    const db = new DatabaseSync(path.join(root, 'agent.sqlite'));
    db.exec('CREATE TABLE events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER)');
    const put = (session: string, seq: number, record: Record<string, unknown>, at: number): void => {
      db.prepare('INSERT INTO events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)').run(session, seq, JSON.stringify(record), at);
    };
    const turn = (session: string, seq: number, at: number): void => {
      put(session, seq, { kind: 'prompt' }, at); put(session, seq + 1, { kind: 'call', id: `${session}-${seq}`, name: 'Read' }, at); put(session, seq + 2, { kind: 'final' }, at);
    };
    turn('s', 1, Date.now() - 40 * 60_000);
    const registryFile = path.join(h, '.provian', 'program-witnesses.json');
    const spec: SessionDescription = { root, maxDepth: 0, fileNames: ['agent.sqlite'], atomicResponses: false, rules, sqlite: { table: 'events', jsonColumn: 'event_json', seqColumn: 'seq', sessionColumn: 'session_id', createdAtColumn: 'created_at' } };
    configureProgram({ program: 'openclaw', processNames: ['openclaw'], lane: 'transcript', session: spec }, registryFile, Date.now() - 30 * 60_000);
    let table: RunningProcess[] = [gateway];
    const p = new TranscriptPlugin({ home: h, registry: new ProgramWitnessRegistry(registryFile), processes: () => table });
    await p.init(observer); await p.start();
    const pass = async (): Promise<number> => { await p.rescan(); const pes = p.drainPEs(); for (const pe of pes) p.onCommitted(pe, 'submitted'); return pes.length; };
    turn('s', 4, Date.now());
    expect(await pass()).toBe(1);
    turn('s', 7, Date.now() - LIVE_WRITE_LAG_MS - 60_000); // backdated rows
    turn('t', 1, Date.now() - 20 * 60_000); // a session copied in, with the creation times it had elsewhere
    expect(await pass()).toBe(0);
    table = [];
    await pass(); // the lane sees the program stopped
    await new Promise(r => setTimeout(r, 5));
    turn('s', 10, Date.now());
    expect(await pass()).toBe(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ backdated: 1, before_first_sight: 1, program_not_running: 1 });
    table = [gateway];
    turn('s', 13, Date.now());
    expect(await pass()).toBe(1);
    db.close();
    await p.stop();
  });
});
