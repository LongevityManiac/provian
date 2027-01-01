/**
 * What an app hears when sessions can't be read, or what was read can't be written: never that all is well.
 * A real reader, real files and the message as it is sent.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderSessionPlugin, PROVIDER_SESSION_DISCOVERY_MS, PROVIDER_SESSION_MAX_RECORD_BYTES, RESPONSE_SETTLE_MS } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { ActivityLedger } from './activity-ledger';
import { ACTIONS_HELD_MAX, RecorderConnections } from './connections';
import type { RecorderHeartbeat } from './heartbeat';
import { connectRecorder, shareRecorderActions, shareRecorderStatus } from './index';
import { ProjectStore } from './projects';
import { createRecorder, type RecorderRuntime } from './reporter';
import { SessionActivity, type ActionRow } from './session-activity';
import { startSessionReader } from './session-reader';

const APP = 'app.example.com', MIN = 60_000;
/** File permissions mean nothing to root, or on Windows. */
const permissions = process.platform !== 'win32' && process.getuid?.() !== 0;
let home: string, dir: string, clock: number, born: number, sent: Array<{ url: string; body: RecorderHeartbeat & { actions?: ActionRow[] } }>;
const now = (): number => clock;
const locked: string[] = [];
const lock = (p: string, mode = 0): void => { fs.chmodSync(p, mode); locked.push(p); };
const unlock = (): void => { for (const p of locked.splice(0).reverse()) fs.chmodSync(p, 0o700); };

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-unreadable-')));
  dir = path.join(home, '.provian', 'recorder');
  clock = Date.parse('2026-12-10T12:00:00Z'); born = 0; sent = [];
});
afterEach(() => { unlock(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

const ok = (v: unknown): Response => new Response(JSON.stringify(v));
const net = {
  resolveHost: async () => ['93.184.216.34'],
  fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('well-known')) return ok({ v: 1, name: 'Work', connect_url: `https://${APP}/c`, reports_url: `https://${APP}/r`, actions_url: `https://${APP}/a`, status_url: `https://${APP}/s` });
    const body = JSON.parse(String(init?.body)) as RecorderHeartbeat;
    sent.push({ url, body });
    return ok(url.endsWith('/c') ? { connection_id: 'con_1' } : { last_seq: body.seq });
  }) as typeof fetch,
};
const opts = { get dir() { return dir; }, now, net };

async function recorder(): Promise<RecorderRuntime> {
  await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts);
  await shareRecorderStatus(APP, true, {}, opts);
  return createRecorder({ proof: false, ...opts, log: () => undefined });
}
async function status(r: RecorderRuntime): Promise<RecorderHeartbeat> { await r.sendStatus(); return sent.filter((s) => s.url.endsWith('/s')).at(-1)!.body; }
const laneFor = (r: RecorderRuntime, more: ConstructorParameters<typeof ProviderSessionPlugin>[0] = {}) => new ProviderSessionPlugin({ home, now, birthMs: () => born, tableStores: () => [], processes: () => [], recordOnly: true, statePath: path.join(dir, 'session-state.json'), activity: r.activity, log: () => undefined, ...more });
const write = (file: string, id: string, more: object = {}): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ sessionId: 's', cwd: home, entrypoint: 'cli', type: 'assistant', timestamp: new Date(clock).toISOString(), message: { id, type: 'message', role: 'assistant', model: 'model-x', content: [{ type: 'tool_use', id: `t${id}`, name: 'Bash', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } }, ...more })}\n`);
  fs.utimesSync(file, clock / 1000, clock / 1000);
};
const passes = async (lane: ProviderSessionPlugin, minutes: number): Promise<void> => { for (let n = 0; n < minutes; n++) { clock += MIN; await lane.rescan(); } };
/** A reader that has read one response of a session in `store`. */
async function reading(r: RecorderRuntime, store: string, more: Parameters<typeof laneFor>[1] = {}): Promise<{ lane: ProviderSessionPlugin; file: string }> {
  const lane = laneFor(r, more), file = path.join(home, store, 'projects', 'x', 's.jsonl');
  await lane.start();
  clock += 1_000; born = clock;
  write(file, 'm1');
  clock += PROVIDER_SESSION_DISCOVERY_MS; await lane.rescan();
  clock += RESPONSE_SETTLE_MS; await lane.rescan();
  return { lane, file };
}

describe.skipIf(!permissions)('sessions that can\'t be opened', () => {
  it.each([['the file', 'projects/x/s.jsonl'], ['a folder on the way', 'projects'], ['the tool\'s folder', '']])('%s: the tool is not covered, and with no other tool nothing is being recorded', async (_what, at) => {
    const r = await recorder(), { lane } = await reading(r, '.claude');
    expect((await status(r)).recording).toMatchObject({ on: true, sources: [{ tool: 'claude-code', covered: true }] });
    lock(path.join(home, '.claude', at));
    await passes(lane, 7);
    expect((await status(r)).recording).toEqual({ on: false, since_ms: null, sources: [{ tool: 'claude-code', covered: false }] });
    // Opened again, it is read on.
    unlock();
    await passes(lane, 7);
    expect((await status(r)).recording).toMatchObject({ on: true, sources: [{ tool: 'claude-code', covered: true }] });
    await lane.stop();
  });

  it.each([['0400', 'projects/x'], ['0444', 'projects/x'], ['0400', 'projects'], ['0444', '']])('a folder that can be listed and not entered (mode %s, .claude/%s) is closed too, whenever it was locked', async (octal, at) => {
    const mode = parseInt(octal, 8);
    const r = await recorder(), { lane, file } = await reading(r, '.claude'), closed = { on: false, since_ms: null, sources: [{ tool: 'claude-code', covered: false }] };
    expect((await status(r)).recording).toMatchObject({ on: true });
    lock(path.join(home, '.claude', at), mode);
    await passes(lane, 7);
    expect((await status(r)).recording).toEqual(closed);
    await lane.stop();
    // Locked before the recorder ever looked.
    unlock();
    fs.rmSync(path.join(dir, 'session-state.json'));
    write(file, 'm2');
    lock(path.join(home, '.claude', at), mode);
    const fresh = createRecorder({ proof: false, ...opts, log: () => undefined }), first = laneFor(fresh);
    await first.start();
    expect((await status(fresh)).recording).toEqual(closed);
    await first.stop();
  });

  it.each(['0000', '0400'])('a folder whose only session is new and which is locked (mode %s) is noticed at the next pass', async (octal) => {
    const r = await recorder(), { lane, file } = await reading(r, '.claude');
    fs.rmSync(file);
    await passes(lane, 7); // a discovery forgets the old one
    write(path.join(path.dirname(file), 'next.jsonl'), 'n1');
    lock(path.dirname(file), parseInt(octal, 8));
    clock += 5_000; await lane.rescan();
    expect((await status(r)).recording.sources).toEqual([{ tool: 'claude-code', covered: false }]);
    await lane.stop();
  });

  it('a home folder that can\'t be listed: no session would be found, so nothing is being recorded', async () => {
    const r = await recorder(), { lane } = await reading(r, '.claude');
    lock(home, 0o300);
    await passes(lane, 7);
    expect((await status(r)).recording).toMatchObject({ on: false, since_ms: null });
    await lane.stop();
  });

  it('beside a tool that is read: recording goes on, and only the closed one is not covered', async () => {
    const r = await recorder(), { lane, file } = await reading(r, '.claude');
    write(path.join(home, '.gemini', 'tmp', 'g.jsonl'), 'g1');
    await passes(lane, 6);
    lock(file);
    await passes(lane, 7);
    expect((await status(r)).recording).toMatchObject({ on: true, sources: [{ tool: 'claude-code', covered: false }, { tool: 'gemini', covered: true }] });
    await lane.stop();
  });

  it('a session that is gone is not one that can\'t be opened, nor is a folder that is no AI tool\'s', async () => {
    const r = await recorder(), { lane, file } = await reading(r, '.claude');
    fs.mkdirSync(path.join(home, '.private')); lock(path.join(home, '.private'));
    fs.rmSync(file);
    await passes(lane, 7);
    expect((await status(r)).recording).toMatchObject({ on: true, sources: [{ tool: 'claude-code', covered: true }] });
    await lane.stop();
  });
});

describe('sessions passed over', () => {
  const big = (id: string): string => `${JSON.stringify({ timestamp: new Date(clock).toISOString(), id, pad: 'x'.repeat(PROVIDER_SESSION_MAX_RECORD_BYTES + 5 * 1024 * 1024) })}\n`;

  it('a record too long to read is counted as unread, and its tool is not covered for a week', async () => {
    const r = await recorder(), { lane, file } = await reading(r, '.claude');
    expect(await status(r)).toMatchObject({ recording: { sources: [{ covered: true }] }, unread: { records: 0 } });
    clock += MIN; fs.appendFileSync(file, big('a') + big('b'));
    await lane.rescan();
    write(file, 'after');
    await passes(lane, 2);
    expect(await status(r)).toMatchObject({ recording: { on: true, sources: [{ tool: 'claude-code', covered: false }] }, unread: { records: 2 } });
    await lane.stop();
    // Read again from there after a restart, it is not counted again.
    const next = laneFor(r);
    await next.start();
    expect((await status(r)).unread.records).toBe(2);
    clock += 8 * 24 * 60 * MIN; await next.rescan();
    expect(await status(r)).toMatchObject({ recording: { sources: [{ covered: true }] }, unread: { records: 0 } });
    await next.stop();
  });

  it('with more sessions than are followed, the tools whose sessions are left out are not covered', async () => {
    const r = await recorder(), { lane } = await reading(r, '.claude', { maxFiles: 2 });
    write(path.join(home, '.gemini', 'tmp', 'g.jsonl'), 'g1');
    await passes(lane, 6);
    expect((await status(r)).recording.sources).toEqual([{ tool: 'claude-code', covered: true }, { tool: 'gemini', covered: true }]);
    // One in a folder already followed is noticed at the next pass, one elsewhere at the next discovery.
    write(path.join(home, '.claude', 'projects', 'x', 'more.jsonl'), 'm9');
    clock += 5_000; await lane.rescan();
    expect((await status(r)).recording.sources).toEqual([{ tool: 'claude-code', covered: false }, { tool: 'gemini', covered: true }]);
    fs.rmSync(path.join(home, '.claude', 'projects', 'x', 'more.jsonl'));
    fs.rmSync(path.join(home, '.gemini', 'tmp', 'g.jsonl'));
    for (const folder of ['a', 'b']) write(path.join(home, '.gemini', 'tmp', folder, 'h.jsonl'), folder);
    await passes(lane, 6);
    expect((await status(r)).recording).toMatchObject({ on: true, sources: [{ tool: 'claude-code', covered: true }, { tool: 'gemini', covered: false }] });
    await lane.stop();
  });
});

describe('whether anything is being recorded', () => {
  const ok = { kept: true, read: 1, unreadable: 0 };
  const activityOf = (enabled: () => boolean) => new SessionActivity({ ledger: new ActivityLedger(dir, now), projects: new ProjectStore(dir, now), enabled, now });

  it('the reader of other lanes\' programs alone does not say so: every other session is left unread', async () => {
    const r = await recorder();
    r.activity.passed('other_lanes', ok);
    expect((await status(r)).recording).toMatchObject({ on: false, since_ms: null });
    r.activity.passed('own', ok);
    expect((await status(r)).recording).toMatchObject({ on: true, since_ms: clock });
  });

  it('not while the recorder is off, nor before it is on again', () => {
    let on = true;
    const a = activityOf(() => on);
    a.passed('all', ok);
    expect(a.recording().on).toBe(true);
    on = false; clock += 1_000; a.passed('all', ok);
    expect(a.recording()).toEqual({ on: false, since_ms: null });
    on = true; clock += 1_000; a.passed('all', ok);
    expect(a.recording()).toEqual({ on: true, since_ms: clock });
  });

  it('not when it can\'t be told whether the recorder is on', () => {
    const a = activityOf(() => { throw new Error('the folder can\'t be written'); });
    a.passed('all', ok);
    expect(a.recording()).toEqual({ on: false, since_ms: null });
  });

  it('not while what is read can\'t be handed on', async () => {
    const r = await recorder(), { lane, file } = await reading(r, '.claude');
    const broken = vi.spyOn(r.activity, 'record').mockImplementation(() => { throw new Error('disk full'); });
    for (let n = 0; n < 7; n++) { write(file, `x${n}`); await passes(lane, 1); }
    expect((await status(r)).recording).toMatchObject({ on: false, since_ms: null });
    broken.mockRestore();
    await passes(lane, 1);
    expect((await status(r)).recording.on).toBe(true);
    await lane.stop();
  });
});

describe('a place to write that can\'t be written', () => {
  it('a reader that can\'t save how far it read is not recording', async () => {
    const r = await recorder(), { lane } = await reading(r, '.claude');
    expect(r.activity.recording().on).toBe(true);
    fs.rmSync(path.join(dir, 'session-state.json')); fs.mkdirSync(path.join(dir, 'session-state.json'));
    await passes(lane, 7);
    expect((await status(r)).recording).toMatchObject({ on: false, since_ms: null });
  });

  it('a reader that could not even start is not recording, whatever another one says', async () => {
    const r = await recorder();
    fs.mkdirSync(path.join(dir, 'other-lanes-state.json'));
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    const reader = await startSessionReader({ activity: r.activity, otherLanes: true, tickMs: 60_000, log: () => undefined });
    r.activity.passed('own', { kept: true, read: 1, unreadable: 0 });
    expect((await status(r)).recording.on).toBe(false);
    await reader.stop();
  });

  it('a computer with no AI tool\'s files yet is recording: there is nothing it misses', async () => {
    const r = await recorder(), lane = laneFor(r);
    await lane.start();
    expect((await status(r)).recording).toMatchObject({ on: true, sources: [] });
    await lane.stop();
  });
});

describe('actions whose folder can\'t be written', () => {
  const act = (n = 0): ActionRow => ({ at_ms: clock + n, type: 'command', tool: 'Bash', result: 'ok', agent: 'codex' });
  const folder = (): string => path.join(dir, 'connections', APP, 'actions');
  /** A file where the folder goes: it can't be written, by root either. */
  const block = (): void => { fs.rmSync(folder(), { recursive: true, force: true }); fs.writeFileSync(folder(), ''); };
  const given = (): ActionRow[] => sent.filter((s) => s.url.endsWith('/a')).flatMap((s) => s.body.actions ?? []);

  it('are held and sent once it can be, and until then nothing says all is well', async () => {
    const r = await recorder();
    shareRecorderActions(APP, true, opts);
    block();
    const lane = laneFor(r); // reads nothing; its passes carry the actions
    await lane.start();
    for (let n = 0; n < 20; n++) {
      clock += MIN;
      r.activity.record({ source: 's', file: undefined, position: n, label: 'claude', record: { type: 'assistant', sessionId: 's' }, at: clock, cwd: null, model: null, again: false, calls: [{ id: null, name: 'Bash' }] });
      await lane.rescan();
    }
    expect(await status(r)).toMatchObject({ recording: { on: false }, dropped: { actions: 0 } });
    fs.rmSync(folder());
    clock += MIN; await lane.rescan();
    await r.sendDue();
    expect(given()).toHaveLength(20);
    expect(await status(r)).toMatchObject({ recording: { on: true }, dropped: { actions: 0 } });
    await lane.stop();
  });

  it('beyond what is held, the oldest are dropped and counted, in memory first and then in the file', async () => {
    await recorder();
    shareRecorderActions(APP, true, opts);
    block();
    const c = new RecorderConnections(opts);
    const dropped = async (): Promise<number> => { await c.sendStatus(APP, { on: true, since_ms: clock }); return sent.at(-1)!.body.dropped.actions; };
    expect(c.queueActions(Array.from({ length: ACTIONS_HELD_MAX }, (_, n) => act(n)))).toBe(false);
    expect(await dropped()).toBe(0);
    expect(c.queueActions([act(), act(), act()])).toBe(false);
    expect(await dropped()).toBe(3);
    fs.rmSync(folder());
    expect(c.queueActions([])).toBe(true);
    expect(await dropped()).toBe(3);
    expect(JSON.parse(fs.readFileSync(path.join(folder(), 'dropped.json'), 'utf8'))).toBe(3);
    expect(fs.readdirSync(folder()).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(folder(), f), 'utf8').split('\n').length - 1)).toEqual([ACTIONS_HELD_MAX]);
  });

  it('a state that can\'t be read for a moment loses none', async () => {
    await recorder();
    shareRecorderActions(APP, true, opts);
    const c = new RecorderConnections(opts), state = path.join(dir, 'connections', APP, 'state.json');
    c.queueActions([act()]);
    const text = fs.readFileSync(state, 'utf8');
    fs.writeFileSync(state, '');
    clock += 10_000;
    expect(c.wantsActions()).toBe(true);
    c.queueActions([act()]);
    fs.writeFileSync(state, text);
    await c.send(APP);
    expect(given()).toHaveLength(2);
  });

  it('turning actions off forgets what was held', async () => {
    await recorder();
    shareRecorderActions(APP, true, opts);
    const c = new RecorderConnections(opts);
    block();
    c.queueActions([act()]);
    fs.rmSync(folder());
    shareRecorderActions(APP, false, opts); clock += 10_000; shareRecorderActions(APP, true, opts);
    c.queueActions([]);
    await c.send(APP);
    expect(given()).toEqual([]);
  });
});

describe('a program that is no AI tool the recorder knows', () => {
  it('is `other` and not covered once its sessions are seen, and its name goes nowhere', async () => {
    const r = await recorder(), { lane } = await reading(r, '.secret-client-cli');
    const m = await status(r);
    expect(m.recording).toMatchObject({ on: true, sources: [{ tool: 'other', covered: false }] });
    expect(JSON.stringify(m)).not.toContain('secret-client');
    clock += 8 * 24 * 60 * MIN; // not at work for a week
    expect((await status(r)).recording.sources).toEqual([]);
    await lane.stop();
  });

  it('is not made of any other .jsonl file', async () => {
    const r = await recorder(), lane = laneFor(r), file = path.join(home, '.someapp', 'events.jsonl');
    await lane.start();
    clock += 1_000; born = clock;
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, [{ timestamp: new Date(clock).toISOString(), event: 'login' }, { type: 'message', timestamp: new Date(clock).toISOString(), text: 'hi' }].map((l) => `${JSON.stringify(l)}\n`).join(''));
    await passes(lane, 7);
    expect((await status(r)).recording.sources).toEqual([]);
    await lane.stop();
  });
});
