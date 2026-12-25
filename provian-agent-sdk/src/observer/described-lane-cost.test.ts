/**
 * What a described lane's pass costs, and what a long pass may not cost: a SQLite session that did not
 * change is not opened again, a pass that read nothing new does not rewrite the state, and a daemon that
 * was up but slow keeps sight of a program that never stopped.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configureProgram, ProgramWitnessRegistry, type SessionDescription } from './program-witness';
import { TranscriptPlugin, RESPONSE_DETAIL_RETENTION_MS } from './plugins/transcript/TranscriptPlugin';
import { ProgramSightings, SIGHTING_MERGE_GAP_MS, type RunningProcess } from './running-programs';
import { TurnLedger } from './turn-ledger';
import { sqliteAvailability } from './plugins/transcript/record-store';
import { OTelPlugin } from './plugins/OTelPlugin';
import type { ProvianObserver } from './ProvianObserver';

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
const observer = { log: () => {}, observerDeviceWitness: () => ({ type: 'observer_device', identity: 'existing-device', attestation_tier: 'software' }) } as unknown as ProvianObserver;
const T0 = 1791480000000;
const POLL = 5_000;
const MIN = 60_000;

describe('a sighting across a stall of the daemon', () => {
  const up = new Map([['foo', true]]);
  const since = (at: number) => new Map([['foo', at]]);
  const stall = SIGHTING_MERGE_GAP_MS + 6_000;
  const mid = T0 + 30_000;

  it('continues when the OS says the process now running started before the stall', () => {
    const s = new ProgramSightings(ProgramSightings.empty(), POLL);
    s.record(T0, up, undefined, since(T0 - MIN));
    s.record(T0 + stall, up, undefined, since(T0 - MIN));
    expect(s.verdict(['foo'], mid)).toBe('live');
    // The sighting stays open and closes as any other does.
    s.record(T0 + stall + POLL, new Map([['foo', false]]));
    expect(s.verdict(['foo'], T0 + stall + 2 * POLL)).toBe('hold');
    s.record(T0 + stall + 4 * POLL, new Map([['foo', false]]));
    expect(s.verdict(['foo'], T0 + stall + 3 * POLL)).toBe('program_not_running');
  });

  it('RED: a process started during the stall, one with no start time, and a program gone after it are not carried across', () => {
    for (const after of [since(T0 + 1), new Map<string, number>()]) {
      const s = new ProgramSightings(ProgramSightings.empty(), POLL);
      s.record(T0, up, undefined, since(T0 - MIN));
      s.record(T0 + stall, up, undefined, after);
      expect(s.verdict(['foo'], mid)).toBe('program_not_observed');
    }
    const gone = new ProgramSightings(ProgramSightings.empty(), POLL);
    gone.record(T0, up, undefined, since(T0 - MIN));
    gone.record(T0 + stall, new Map([['foo', false]]));
    expect(gone.verdict(['foo'], mid)).toBe('program_not_observed');
  });

  it('RED: a program not seen at the read before the stall is not carried back over it', () => {
    const s = new ProgramSightings(ProgramSightings.empty(), POLL);
    s.record(T0, new Map([['foo', false]]));
    s.record(T0 + stall, up, undefined, since(T0 - MIN));
    expect(s.verdict(['foo'], mid)).toBe('program_not_observed');
  });

  it('RED: time the daemon was down is never covered, though the same process ran throughout', () => {
    const before = new ProgramSightings(ProgramSightings.empty(), POLL);
    before.record(T0, up, undefined, since(T0 - MIN));
    const restarted = new ProgramSightings(ProgramSightings.restore(JSON.parse(JSON.stringify(before.state))), POLL);
    restarted.record(T0 + stall, up, undefined, since(T0 - MIN));
    expect(restarted.verdict(['foo'], mid)).toBe('program_not_observed');
    // Control: the restarted daemon's own later stall is carried.
    restarted.record(T0 + 2 * stall, up, undefined, since(T0 - MIN));
    expect(restarted.verdict(['foo'], T0 + stall + 30_000)).toBe('live');
  });
});

describe('the OTel journal', () => {
  it('is written when it changes, not at every tick', async () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'otel-cost-')); homes.push(h);
    const file = path.join(h, 'otel.json');
    const p = new OTelPlugin({ forceActive: true, programRegistry: { allows: () => true } as unknown as ProgramWitnessRegistry, journalPath: file });
    await p.init(observer);
    p.tick(null);
    const first = fs.statSync(file).ino;
    for (let i = 0; i < 3; i++) p.tick(null);
    expect(fs.statSync(file).ino).toBe(first);
    // Control: a span that arrives is written.
    p.ingestParsedSpans([{ name: 'execute_tool Read', traceId: 't', spanId: 's', parentSpanId: 'root', startTimeUnixMs: T0, endTimeUnixMs: T0 + 1, status: 'ok', spanKind: null, attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'Read' }, resourceAttributes: {}, scopeName: null }], 'demo');
    p.tick(null);
    expect(fs.statSync(file).ino).not.toBe(first);
  });
});

type Db = { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void };
const rules: SessionDescription['rules'] = [
  { kind: 'user_prompt', where: [{ path: 'kind', equals: 'prompt' }] },
  { kind: 'model_response', where: [{ path: 'kind', equals: 'response' }] },
  { kind: 'tool_call', at: 'calls.*', name: 'name', id: 'id', input: 'arguments' },
  { kind: 'tool_result', at: 'results.*', id: 'id', text: 'text' },
];
/** `same…`: a response with nothing of its own to tell it from another like it. */
const responseRecord = (id: string) => id.startsWith('same') ? { kind: 'response', calls: [{ name: 'Read' }] } : { kind: 'response', id, calls: [{ id: `call-${id}`, name: 'Read' }] };

describe.skipIf(!sqliteAvailability().available)('a pass over a SQLite store', () => {
  /** `told`: each record carries its own id and time, as OpenClaw's do. */
  function setup(sessions: number, told = true) {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'described-cost-')); homes.push(h);
    const root = path.join(h, 'agents'); fs.mkdirSync(root);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => Db };
    const db = new DatabaseSync(path.join(root, 'agent.sqlite'));
    db.exec('CREATE TABLE events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER, PRIMARY KEY (session_id, seq))');
    const clock = { now: T0 };
    const put = (session: string, seq: number, id: string | null, at = clock.now): void => {
      db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)').run(session, seq, JSON.stringify({ ...(id ? responseRecord(id) : { kind: 'prompt' }), ...(told ? { at } : {}) }), at);
    };
    for (let i = 0; i < sessions; i++) put(`s${i}`, 1, `base-${i}`, T0 - 40 * MIN);
    const registryFile = path.join(h, '.provian', 'program-witnesses.json');
    const spec: SessionDescription = { root, maxDepth: 0, fileNames: ['agent.sqlite'], ...(told ? { responseId: 'id', timestamp: 'at' } : {}), atomicResponses: true, responseParts: 'calls.*', rules, sqlite: { table: 'events', jsonColumn: 'event_json', seqColumn: 'seq', sessionColumn: 'session_id', createdAtColumn: 'created_at' } };
    configureProgram({ program: 'openclaw', processNames: ['openclaw'], lane: 'transcript', session: spec }, registryFile, T0 - 30 * MIN);
    const table: { procs: RunningProcess[] } = { procs: [{ pid: 900_001, comm: 'openclaw', argv: ['openclaw'], startMs: T0 - 60 * MIN }] };
    const statePath = path.join(h, '.provian', 'described-response-state.json');
    const passPath = path.join(h, '.provian', 'described-response-state.pass.json');
    const start = async (): Promise<TranscriptPlugin> => {
      const p = new TranscriptPlugin({ home: h, registry: new ProgramWitnessRegistry(registryFile), processes: () => table.procs, now: () => clock.now });
      await p.init(observer); await p.start(); return p;
    };
    const pass = async (p: TranscriptPlugin, advance = POLL): Promise<number> => {
      clock.now += advance; await p.rescan(); const pes = p.drainPEs(); for (const pe of pes) p.onCommitted(pe, 'submitted'); return pes.length;
    };
    return { h, root, db, clock, put, table, statePath, passPath, start, pass };
  }
  /** The state file is replaced whole at every write: a new inode is a write. */
  const inode = (file: string): number => fs.statSync(file).ino;

  it('reads only the session that changed, and mints its new response once', async () => {
    const f = setup(40); const p = await f.start();
    expect(await f.pass(p)).toBe(0);
    expect(p.lastScan()).toMatchObject({ sources: 40, unchanged: 40 });
    f.clock.now += POLL; f.put('s7', 2, 'c1');
    expect(await f.pass(p)).toBe(1);
    expect(p.lastScan()).toMatchObject({ sources: 40, unchanged: 39 });
    expect(await f.pass(p)).toBe(0);
    expect(p.lastScan()).toMatchObject({ sources: 40, unchanged: 40 });
    await p.stop(); f.db.close();
  });

  it('where records tell no time of their own, a row edited in place is found by the next pass, so a live look-alike after it mints', async () => {
    const f = setup(1, false); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, 'same'); expect(await f.pass(p)).toBe(1);
    f.put('s0', 3, null); expect(await f.pass(p)).toBe(0);
    f.db.prepare('UPDATE events SET event_json = ? WHERE seq = 3').run(JSON.stringify({ kind: 'prompt', edited: true }));
    expect(await f.pass(p)).toBe(0);
    f.put('s0', 4, 'same');
    expect(await f.pass(p)).toBe(1);
    await p.stop(); f.db.close();
  });

  it('RED: history rewritten while its last row stood still is found before the next row is read; only the new row mints', async () => {
    const f = setup(1); const p = await f.start();
    f.clock.now += POLL; f.put('s0', 2, 'c1');
    expect(await f.pass(p)).toBe(1);
    f.db.prepare('UPDATE events SET event_json = ? WHERE seq = 2').run(JSON.stringify(responseRecord('forged')));
    expect(await f.pass(p)).toBe(0);
    f.clock.now += POLL; f.put('s0', 3, 'c2');
    expect(await f.pass(p)).toBe(1);
    expect(p.captureHealth().refusedNotLive).toEqual({ reread_after_rewrite: 1 });
    await p.stop(); f.db.close();
  });

  it('RED: a session quiet for hours still refuses a backdated row', async () => {
    const f = setup(1); const p = await f.start();
    for (let i = 0; i < 40; i++) await f.pass(p, MIN / 2);
    f.put('s0', 2, 'old', f.clock.now - 15 * MIN);
    expect(await f.pass(p)).toBe(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ backdated: 1 });
    // The same after a crash: when the quiet session was last read is not forgotten with the unwritten state.
    f.put('s0', 3, 'live');
    expect(await f.pass(p)).toBe(1);
    for (let i = 0; i < 40; i++) await f.pass(p, MIN / 2);
    f.put('s0', 4, 'old2', f.clock.now - 15 * MIN);
    const q = await f.start(); q.drainPEs();
    expect(q.captureHealth().refusedNotLive).toEqual({ backdated: 1 });
    await q.stop(); f.db.close();
  });

  it('a pass that read nothing new leaves the state file alone; one that did writes it', async () => {
    const f = setup(5); const p = await f.start(); await f.pass(p);
    const state = inode(f.statePath), small = fs.statSync(f.passPath).mtimeMs;
    await new Promise(r => setTimeout(r, 20));
    for (let i = 0; i < 3; i++) await f.pass(p);
    expect(inode(f.statePath)).toBe(state);
    expect(fs.statSync(f.passPath).mtimeMs).toBeGreaterThan(small);
    f.put('s1', 2, null);
    await f.pass(p);
    expect(JSON.parse(fs.readFileSync(f.statePath, 'utf8')).sources).toSatisfy((s: Record<string, { cursor: number }>) => Object.values(s).some(x => x.cursor === 2));
    await p.stop(); f.db.close();
  });

  it('RED: a crash after quiet passes never revives a program seen to have stopped', async () => {
    for (const passFile of ['kept', 'lost']) {
      const f = setup(1); const p = await f.start();
      await f.pass(p);
      f.clock.now += POLL; f.put('s0', 2, 'c1'); expect(await f.pass(p)).toBe(1); // written whole, with the program running
      f.table.procs = []; await f.pass(p); await f.pass(p); // quiet passes: it stopped
      f.put('s0', 3, 'c2', f.clock.now - 2_000);
      f.table.procs = [{ pid: 900_002, comm: 'openclaw', argv: ['openclaw'], startMs: f.clock.now + 1_000 }];
      f.clock.now += POLL;
      // With the pass file gone nothing says what ran since the state was written: nothing counts.
      if (passFile === 'lost') fs.rmSync(f.passPath);
      const q = await f.start(); // no stop(): the first daemon crashed
      expect(q.drainPEs()).toHaveLength(0);
      expect(q.captureHealth().refusedNotLive).toEqual({ [passFile === 'kept' ? 'program_not_running' : 'program_not_observed']: 1 });
      await q.stop(); f.db.close();
    }
  });

  it('RED: a pass file that cannot be read carries no sighting over', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p); await f.pass(p);
    f.put('s0', 2, 'c1'); fs.writeFileSync(f.passPath, '{"lastRead');
    f.clock.now += POLL * 2;
    const q = await f.start();
    expect(q.drainPEs()).toHaveLength(0);
    expect(q.captureHealth().refusedNotLive).toEqual({ program_not_observed: 1 });
    await q.stop(); f.db.close();
  });

  it('a PE handed on is already in the state file, and a crash before it is submitted repeats it once', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, 'c1'); f.put('s0', 3, null); f.put('s0', 4, 'c2');
    f.clock.now += POLL; await p.rescan();
    const keys = p.drainPEs().map(pe => pe.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(Object.keys(JSON.parse(fs.readFileSync(f.statePath, 'utf8')).pending).sort()).toEqual([...keys].sort());
    const q = await f.start();
    expect(q.drainPEs().map(pe => pe.idempotencyKey).sort()).toEqual([...keys].sort());
    await q.stop(); f.db.close();
  });

  it('a crash while a burst is written loses and repeats nothing: each PE is on disk before it is handed on', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    for (let q = 2; q < 32; q++) f.put('s0', q, `b${q}`);
    const real = fs.renameSync; let writes = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === f.statePath && ++writes > 10) throw new Error('killed part of the way');
      return real(from, to);
    });
    f.clock.now += POLL; await p.rescan();
    const handed = p.drainPEs().map(pe => pe.idempotencyKey!);
    const onDisk = Object.keys((JSON.parse(fs.readFileSync(f.statePath, 'utf8')) as { pending: object }).pending);
    expect(handed.length).toBeGreaterThan(0);
    expect(onDisk).toEqual(expect.arrayContaining(handed));
    spy.mockRestore();
    const q = await f.start();
    const after = q.drainPEs().map(pe => pe.idempotencyKey!);
    expect(new Set([...handed, ...after]).size).toBe(30);
    await q.stop(); f.db.close();
  });

  it('records that decide nothing are written once, not one by one', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    for (let q = 2; q < 60; q++) f.put('s0', q, null);
    const spy = vi.spyOn(fs, 'renameSync');
    await f.pass(p);
    expect(spy.mock.calls.filter(([, to]) => String(to) === f.statePath)).toHaveLength(1);
    spy.mockRestore();
    await p.stop(); f.db.close();
  });

  it('a minted turn is settled: the same turn is never granted its claim again', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, 'c1'); f.clock.now += POLL; await p.rescan();
    const [pe] = p.drainPEs(); const turn_id = String(pe.metadata!.turn_id);
    const ledger = new TurnLedger(path.join(path.dirname(f.statePath), 'model-response-ledger.json'), () => f.clock.now);
    expect(ledger.claim([`d:${turn_id}`], { turn_id, at: f.clock.now, provider: null, files: [], dirs: [] })).toBe(false);
    await p.stop(); f.db.close();
  });

  it('RED: with the state file lost, a pass file left behind brings nothing back: no old row mints, and none mints twice', async () => {
    const f = setup(2, false); const p = await f.start();
    for (let i = 0; i < 40; i++) await f.pass(p, MIN / 2);
    f.put('s1', 2, 'old', f.clock.now - 15 * MIN); expect(await f.pass(p)).toBe(0);
    f.clock.now += POLL; f.put('s0', 2, 'x1'); expect(await f.pass(p)).toBe(1);
    await f.pass(p); await f.pass(p);
    fs.rmSync(f.statePath); f.clock.now += POLL;
    const q = await f.start();
    expect(q.drainPEs()).toHaveLength(0);
    await q.stop(); f.db.close();
  });

  it('RED: a store unreadable at the last pass before a crash keeps when it was last read, not when the state was written', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    const real = fs.promises.readdir; let unreadable = false;
    const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation(((...a: Parameters<typeof real>) => unreadable && String(a[0]) === f.root ? Promise.reject(new Error('busy')) : real(...a)) as never);
    const fail = async (): Promise<void> => { unreadable = true; await f.pass(p); unreadable = false; };
    await fail(); await f.pass(p);
    for (let i = 0; i < 45; i++) await f.pass(p, 3 * MIN);
    await fail();
    f.put('s0', 2, 'old', f.clock.now - 60 * MIN);
    f.clock.now += POLL;
    const q = await f.start();
    expect(q.drainPEs()).toHaveLength(0);
    expect(q.captureHealth().refusedNotLive).toEqual({ backdated: 1 });
    spy.mockRestore(); await q.stop(); f.db.close();
  });

  it('a crash between a PE\'s write and what follows it, no response ids: the row is not read again as another response', async () => {
    for (const kept of [1, 2, 3]) {
      const f = setup(2, false); const p = await f.start(); await f.pass(p);
      f.put('s0', 2, 'c1'); f.put('s1', 2, 'c2');
      const real = fs.renameSync; let writes = 0;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) === f.statePath && ++writes > kept) throw new Error('killed');
        return real(from, to);
      });
      f.clock.now += POLL; await p.rescan();
      const keys = p.drainPEs().map(pe => pe.idempotencyKey!);
      spy.mockRestore(); f.clock.now += POLL;
      const q = await f.start(); keys.push(...q.drainPEs().map(pe => pe.idempotencyKey!));
      expect(new Set(keys).size).toBe(2);
      await q.stop(); f.db.close();
    }
  });

  it('RED: a row refused for its time stays refused when the daemon dies before the pass ends', async () => {
    const f = setup(30); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, 'ahead', f.clock.now + POLL + 10_000); // ahead of its reading: not written live
    for (let i = 1; i < 30; i++) f.put(`s${i}`, 2, null);
    f.clock.now += POLL;
    const pass = p.rescan();
    while (p.lastScan().sources < 20) await new Promise(r => setImmediate(r));
    // The files as they are part of the way through the pass: what a daemon killed now leaves.
    const left = [f.statePath, f.passPath].map(file => fs.readFileSync(file));
    await pass;
    [f.statePath, f.passPath].forEach((file, i) => fs.writeFileSync(file, left[i]));
    f.clock.now += 30_000;
    const q = await f.start();
    expect(q.drainPEs()).toHaveLength(0);
    await q.stop(); f.db.close();
  });

  it('a state write that fails is made again: what it decided survives a crash after later quiet passes', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, 'c1', f.clock.now + POLL + 1_000); expect(await f.pass(p)).toBe(0); // timed after the table was read: held
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === f.statePath) throw new Error('busy'); return real(from, to); });
    let minted = await f.pass(p);
    spy.mockRestore();
    minted += await f.pass(p) + await f.pass(p);
    f.clock.now += POLL;
    const q = await f.start(); minted += q.drainPEs().length;
    expect(minted).toBe(1);
    await q.stop(); f.db.close();
  });

  it('a claim that cannot be written leaves the response to be read again: it mints once, with or without ids, held or not', async () => {
    for (const told of [true, false]) for (const held of [false, true]) {
      const f = setup(1, told); const p = await f.start(); await f.pass(p);
      const fail = async (): Promise<number> => {
        const real = fs.renameSync; let failed = 0;
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to).endsWith('model-response-ledger.json') && !failed++) throw new Error('busy'); return real(from, to); });
        const n = await f.pass(p); spy.mockRestore(); expect(failed).toBeGreaterThan(0); return n;
      };
      f.put('s0', 2, 'c1', f.clock.now + (held ? POLL + 1_000 : 0));
      let minted = held ? await f.pass(p) : 0;
      expect(minted).toBe(0);
      minted += await fail();
      for (let i = 0; i < 3; i++) minted += await f.pass(p);
      await p.stop(); f.clock.now += POLL;
      const q = await f.start(); minted += q.drainPEs().length;
      expect(minted).toBe(1);
      await q.stop(); f.db.close();
    }
  });

  it('a record holding a Link request and its result: a failed write or a crash between the two loses neither and repeats neither', async () => {
    const id = 'lsrq_1AbCdEfGhIjKlMnOpQrStUv';
    const text = JSON.stringify({ id, amount: 3500, currency: 'usd', merchant_name: 'Shop', status: 'succeeded', created_at: 1791480000, updated_at: 1791480001 });
    for (const told of [true, false]) for (const crash of [true, false]) {
      const f = setup(1, told); const p = await f.start(); await f.pass(p);
      f.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)').run('s0', 2, JSON.stringify({ kind: 'response', id: 'buy', at: f.clock.now,
        calls: [{ id: 'c9', name: 'Bash', arguments: { command: `link-cli spend-request retrieve ${id}` } }], results: [{ id: 'c9', text }] }), f.clock.now);
      const real = fs.renameSync; let writes = 0;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === f.statePath && ++writes > (crash ? 1 : 0)) throw new Error('busy'); return real(from, to); });
      const got = new Set<string>();
      const take = (q: TranscriptPlugin): void => { for (const pe of q.drainPEs()) { got.add(`${pe.actionType} ${pe.idempotencyKey}`); q.onCommitted(pe, 'submitted'); } };
      f.clock.now += POLL; await p.rescan();
      if (crash) for (const pe of p.drainPEs()) got.add(`${pe.actionType} ${pe.idempotencyKey}`); else take(p);
      spy.mockRestore();
      if (!crash) { f.clock.now += POLL; await p.rescan(); take(p); await p.stop(); }
      f.clock.now += POLL;
      const q = await f.start(); take(q);
      expect([...got].map(x => x.split(' ')[0]).sort()).toEqual(['agent_tool_orchestration', 'link_spend']);
      await q.stop(); f.db.close();
    }
  });

  it('a first-capture mark that cannot be written costs the record nothing, and is written at the next mint', async () => {
    const id = 'lsrq_1AbCdEfGhIjKlMnOpQrStUv';
    const text = JSON.stringify({ id, amount: 3500, currency: 'usd', merchant_name: 'Shop', status: 'succeeded', created_at: 1791480000, updated_at: 1791480001 });
    for (const told of [true, false]) {
      const f = setup(1, told); const p = await f.start(); await f.pass(p);
      const marks = path.join(path.dirname(f.statePath), 'program-witnesses.json');
      const ready = (): boolean => !!(JSON.parse(fs.readFileSync(marks, 'utf8')) as Array<{ readyAtMs?: number }>)[0].readyAtMs;
      const row = (seq: number, record: object): void => { f.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)').run('s0', seq, JSON.stringify(record), f.clock.now); };
      expect(ready()).toBe(false);
      row(2, { kind: 'response', id: 'buy', at: f.clock.now, calls: [{ id: 'c9', name: 'Bash', arguments: { command: `link-cli spend-request retrieve ${id}` } }], results: [{ id: 'c9', text }] });
      const real = fs.renameSync; let failed = 0;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === marks && !failed++) throw new Error('busy'); return real(from, to); });
      f.clock.now += POLL; await p.rescan();
      expect(failed).toBe(1); spy.mockRestore();
      expect(p.drainPEs().map(pe => pe.actionType).sort()).toEqual(['agent_tool_orchestration', 'link_spend']);
      expect(ready()).toBe(false);
      f.clock.now += POLL; row(3, { kind: 'response', id: 'next', at: f.clock.now, calls: [{ id: 'c10', name: 'Read' }] }); f.clock.now += POLL; await p.rescan();
      expect(p.drainPEs()).toHaveLength(1);
      expect(ready()).toBe(true);
      await p.stop(); f.db.close();
    }
  });

  it('a response read again after a failed claim keeps the inputs it had, and never names its own result as one', async () => {
    const [prior, own] = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../docs/audit/output-signature-vectors.json'), 'utf8')) as { cases: Array<{ signature: { hash: string } }> }).cases.map(c => c.signature);
    const f = setup(1, false); const p = await f.start(); await f.pass(p);
    const row = (seq: number, record: object): void => { f.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)').run('s0', seq, JSON.stringify(record), f.clock.now); };
    const cites = (signature: object): string => JSON.stringify({ provian_output_signature: signature });
    row(2, { kind: 'response', calls: [{ id: 'k1', name: 'Read' }] }); row(3, { kind: 'prompt', results: [{ id: 'k1', text: cites(prior) }] });
    expect(await f.pass(p)).toBe(1);
    row(4, { kind: 'response', calls: [{ id: 'k2', name: 'Read' }], results: [{ id: 'k2', text: cites(own) }] });
    const real = fs.renameSync; let failed = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to).endsWith('model-response-ledger.json') && !failed++) throw new Error('busy'); return real(from, to); });
    f.clock.now += POLL; await p.rescan(); expect(p.drainPEs()).toHaveLength(0);
    spy.mockRestore(); f.clock.now += POLL; await p.rescan();
    const pes = p.drainPEs();
    expect(pes).toHaveLength(1);
    const inputs = (pes[0].input_origins ?? []).map(o => (o as { hash?: string }).hash);
    expect(inputs).toContain(prior.hash);
    expect(inputs).not.toContain(own.hash);
    await p.stop(); f.db.close();
  });

  it('where a described time is missing from the responses themselves, a session is never skipped', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    const same = JSON.stringify({ kind: 'response', calls: [{ name: 'Read' }] });
    const row = (seq: number, json: string): void => { f.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)').run('s0', seq, json, f.clock.now); };
    row(2, same); expect(await f.pass(p)).toBe(1);
    row(3, JSON.stringify({ kind: 'prompt' })); expect(await f.pass(p)).toBe(0);
    f.db.prepare('UPDATE events SET event_json = ? WHERE seq = 3').run(JSON.stringify({ kind: 'prompt', edited: true }));
    for (let i = 0; i < 3; i++) await f.pass(p);
    row(4, same); expect(await f.pass(p)).toBe(1);
    await p.stop(); f.db.close();
  });

  it('goes on observing while the state cannot be written', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, null);
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === f.statePath) throw new Error('full'); return real(from, to); });
    await f.pass(p);
    const read = p.captureHealth().lastVerdictAtMs;
    f.clock.now += POLL; p.tick(null); await p.rescan();
    expect(p.captureHealth().lastVerdictAtMs).toBeGreaterThan(read);
    spy.mockRestore(); await p.stop(); f.db.close();
  });

  it('a first start killed between its two writes leaves the earlier release\'s state as it was', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p); await p.stop();
    const state = JSON.parse(fs.readFileSync(f.statePath, 'utf8')) as { whole?: object }; delete state.whole;
    fs.writeFileSync(f.statePath, JSON.stringify(state)); fs.rmSync(f.passPath);
    f.clock.now += 2_000; f.put('s0', 2, 'c1');
    const real = fs.renameSync; let writes = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (++writes > 1) throw new Error('killed'); return real(from, to); });
    f.clock.now += 1_000; await f.start();
    spy.mockRestore(); f.clock.now += 10_000;
    const q = await f.start();
    expect(q.drainPEs()).toHaveLength(1);
    await q.stop(); f.db.close();
  });

  it('RED: a pass file of another state, or of a later writing of this one, carries no sighting over', async () => {
    for (const change of [{ id: 'another' }, { n: 1_000_000 }]) {
      const f = setup(1); const p = await f.start(); await f.pass(p); await f.pass(p);
      const pass = JSON.parse(fs.readFileSync(f.passPath, 'utf8')) as { whole: object };
      fs.writeFileSync(f.passPath, JSON.stringify({ ...pass, whole: { ...pass.whole, ...change } }));
      f.put('s0', 2, 'c1', f.clock.now - 1_000); f.clock.now += 2 * POLL;
      const q = await f.start();
      expect(q.drainPEs()).toHaveLength(0);
      expect(q.captureHealth().refusedNotLive).toEqual({ program_not_observed: 1 });
      await q.stop(); f.db.close();
    }
  });

  it('an earlier release running in between: its later state stands, not the pass file it never wrote', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p); await f.pass(p);
    // The earlier release keeps fields it does not know and writes the state whole at every pass.
    f.clock.now += POLL;
    const state = JSON.parse(fs.readFileSync(f.statePath, 'utf8')) as { lastReadMs: number; sightings: { observed: number[][]; seen: Record<string, number[][]>; watched: Record<string, number[][]> } };
    state.lastReadMs = f.clock.now; state.sightings = { observed: [[f.clock.now, f.clock.now]], seen: {}, watched: { openclaw: [[f.clock.now, f.clock.now]] } };
    fs.writeFileSync(f.statePath, JSON.stringify(state));
    f.put('s0', 2, 'c1', f.clock.now - 2_000); f.clock.now += 2 * MIN;
    const q = await f.start();
    expect(q.drainPEs()).toHaveLength(0);
    expect(q.captureHealth().refusedNotLive).toEqual({ program_not_running: 1 });
    await q.stop(); f.db.close();
  });

  it('responses written while a pass ran long mint: the program never stopped; RED: not when it was restarted', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    const at = f.clock.now + 30_000;
    f.put('s0', 2, 'c1', at);
    expect(await f.pass(p, SIGHTING_MERGE_GAP_MS + 6_000)).toBe(1);
    f.put('s0', 3, 'c2', f.clock.now + 30_000);
    f.table.procs = [{ pid: 900_002, comm: 'openclaw', argv: ['openclaw'], startMs: f.clock.now + 40_000 }];
    expect(await f.pass(p, SIGHTING_MERGE_GAP_MS + 6_000)).toBe(0);
    expect(p.captureHealth().refusedNotLive).toEqual({ program_not_observed: 1 });
    await p.stop(); f.db.close();
  });

  it('drops a closed response\'s details after two days; the same record read again still never mints', async () => {
    const f = setup(1); const p = await f.start(); await f.pass(p);
    f.put('s0', 2, 'c1'); expect(await f.pass(p)).toBe(1);
    const read = (): { responses: object; closed: object } => JSON.parse(fs.readFileSync(f.statePath, 'utf8'));
    expect(Object.keys(read().responses)).toHaveLength(1);
    await f.pass(p, RESPONSE_DETAIL_RETENTION_MS + 2 * 60 * MIN);
    expect(Object.keys(read().responses)).toHaveLength(0);
    expect(Object.keys(read().closed)).toHaveLength(1);
    // A Link request keeps its details: its result may still name it.
    f.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)').run('s0', 10, JSON.stringify({ kind: 'response', id: 'link', calls: [{ id: 'call-link', name: 'Bash', arguments: { command: 'link-cli spend-request create --amount 500 --output-json' } }] }), f.clock.now);
    expect(await f.pass(p)).toBe(1);
    const invocations = Object.values(read().responses as Record<string, { invocations: object }>).filter(x => Object.keys(x.invocations).length).length;
    expect(invocations).toBe(1);
    await f.pass(p, RESPONSE_DETAIL_RETENTION_MS + 2 * 60 * MIN);
    expect(Object.keys(read().responses)).toHaveLength(1);
    f.db.prepare('UPDATE events SET event_json = ? WHERE seq = 1').run(JSON.stringify({ kind: 'prompt', edited: true }));
    f.put('s0', 11, null);
    expect(await f.pass(p)).toBe(0);
    await p.stop(); f.db.close();
  });
});
