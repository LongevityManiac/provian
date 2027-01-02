import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { setOriginPrivacySecret } from '../observer/origin-privacy';
import { newSearch, search } from './find';
import { grokBuildDesktopStores, ProviderSessionPlugin, recordTime, RESPONSE_SETTLE_MS } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { readProviderRecord } from '../observer/plugins/transcript/provider-formats';
import * as store from '../observer/plugins/transcript/record-store';
import { ActivityLedger, recorderMeasures } from './activity-ledger';
import { agentHostFolder, desktopFolder } from './grok-folder';
import { ProjectStore } from './projects';
import { SessionActivity } from './session-activity';

vi.setConfig({ testTimeout: 30_000 });

const first = '68005579-3816-4fc3-b89d-8e5a1e287a0e', second = '01a25382-00dd-7460-b0b4-f10671bee421';
const call = 'call-d7544bc3-f1a1-48fc-939e-68cbbc942220', other = 'call-5378fd1a-1daf-440f-9a2f-c937f6880a2a';
const turn = '8d8342d8-5a5f-4728-9cc5-677adc2d1a40';
const toolId = (id: string, n: number) => {
  const fc = id === call ? '1db2831d-6d60-440c-be4e-271a8bbae8ac' : 'fbe3d782-d8da-4c35-b108-9061e9133831';
  return id + '-' + n + '\nfc_' + fc + '_' + n;
};
let home: string, db: string, host: string, a: string, b: string, refA: string, refB: string;
let clock: number, start: number, ledger: ActivityLedger, activity: SessionActivity, projects: ProjectStore;
const now = () => clock;
const figures = (projectRef?: string) => recorderMeasures({ projectRef, fromMs: start - 60_000, toMs: clock + 60_000 }, ledger);
const rows = () => ledger.months().flatMap(m => [...ledger.read(m)].map(r => r.row).filter(r => r !== null));
const folder = (fsPath: string) => ({ id: 'workspace', uri: { fsPath, external: pathToFileURL(fsPath).href, path: fsPath, scheme: 'file' } });
const step = (bubbleId: string, at: number, fields: object = {}) => ({
  _v: 3, type: 2, bubbleId, createdAt: new Date(at).toISOString(), startedAtMs: at, ...fields,
});
const message = (modelName = 'grok-4.7') => step(turn, start, { type: 1, modelInfo: { modelName } });
const tool = (id: string, n: number) => step(turn + '/t:' + toolId(id, n), start + 3000 + n * 600, {
  completedAtMs: start + 3500 + n * 600, toolFormerData: { name: 'Read', status: 'completed', toolCallId: toolId(id, n) },
});

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-recorder-')));
  db = path.join(home, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  host = path.join(home, '.grok', 'agent-host-daemon', 'sessions');
  a = path.join(home, 'project A'); b = path.join(home, 'project B');
  for (const dir of [path.dirname(db), host, a, b]) fs.mkdirSync(dir, { recursive: true });
  clock = Date.now(); start = clock + 100;
  const dir = path.join(home, '.provian', 'recorder');
  ledger = new ActivityLedger(dir, now);
  projects = new ProjectStore(dir, now);
  refA = projects.add(a, 'First').ref; refB = projects.add(b, 'Second').ref;
  activity = new SessionActivity({ ledger, projects, enabled: () => true, now });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });

/** Exercise the recorder even on Node versions without node:sqlite. */
function index(value: (id: string) => unknown) {
  const selects: unknown[] = [];
  vi.spyOn(store, 'withReadOnlyDb').mockImplementation((file, read) => read({
    prepare(sql) { return { all(...args) {
      selects.push([file, sql, ...args]);
      const v = value(String(args[0]));
      return v === undefined ? [] : [{ value: JSON.stringify(v) }];
    } }; }, close() {},
  }));
  return selects;
}

it('reads exactly the exec config key and accepts only one local path', () => {
  let workspacePaths = [a, b];
  const selects = index(() => ({ workspacePaths }));
  const file = path.join(host, first, 'session.sqlite');
  expect(agentHostFolder(file, first)).toBeNull();
  workspacePaths = [a];
  expect(agentHostFolder(file, first)).toBe(a);
  const query = [path.join(host, '..', 'data.sqlite'), 'SELECT value FROM ItemTable WHERE key = ? LIMIT 1', 'agentHostDaemon:execConfig:' + first];
  expect(selects).toEqual([query, query]);
});

it('uses an older local workspace only for an id without a URI', () => {
  const dir = path.join(home, 'Cursor', 'User', 'workspaceStorage', 'workspace');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(a).href }));
  let workspaceIdentifier: object = { id: 'workspace' };
  index(() => ({ workspaceIdentifier }));
  expect(desktopFolder(db, first)).toBe(a);
  for (workspaceIdentifier of [{ id: 'empty-window' }, { id: 'workspace', configPath: {} },
    { id: 'workspace', uri: { ...folder(a).uri, scheme: 'vscode-remote' } }, { id: '../workspace' }]) {
    expect(desktopFolder(db, first)).toBeNull();
  }
});

it('keeps each live step, waits for a late header, then caches the folder without guessing direction', () => {
  let ready = false;
  const selects = index(() => ready ? { workspaceIdentifier: folder(a) } : undefined);
  clock = start + 5100;
  const record = (r: { bubbleId: string }) => activity.desktop({
    db, bubbleKey: 'bubbleId:' + first + ':' + r.bubbleId, record: r, reading: readProviderRecord(r), own: recordTime(r),
    live: t => t >= start && t <= clock, settleMs: RESPONSE_SETTLE_MS,
  });
  record(step(turn + '/s:2', start - 1000)); record(step(turn + '/s:3', clock + 1000));
  record(message()); record(step(turn + '/s:0', start + 50, { thinkingDurationMs: 2500 }));
  record(tool(call, 0)); record(tool(call, 1)); record(tool(other, 2));
  record(step(turn + '/s:1', start + 4800, { turnDurationMs: 5000 }));
  activity.flush();
  expect(rows()).toEqual([]);
  ready = true; clock += 1000; activity.flush();
  expect(figures(refA)).toMatchObject({ measures: { active_ms: 5000, sessions: 1, model_responses: 2 }, person_unknown: ['grok-build'] });
  expect(figures().measures).not.toHaveProperty('directed_share_bps');
  expect(rows().map(r => r.at - start)).toEqual(expect.arrayContaining([0, 50, 2550, 3000, 3500, 3600, 4100, 4200, 4700, 4800, 5000]));
  expect(rows().every(r => r.at >= start && r.at <= start + 5000)).toBe(true);
  record(step(turn + '/s:4', clock)); activity.flush();
  expect(selects).toHaveLength(2);
  expect(figures(refA).measures.active_ms).toBe(6100);
});

it('recognizes a bubble identified only by its key and caps long gaps at five minutes', () => {
  index(() => ({ workspaceIdentifier: folder(a) }));
  clock = start + 400_000;
  const push = (record: object, suffix: string) => activity.desktop({
    db, bubbleKey: 'bubbleId:' + first + ':' + suffix, record, reading: readProviderRecord(record), own: recordTime(record),
    live: t => t >= start && t <= clock, settleMs: RESPONSE_SETTLE_MS,
  });
  push({ type: 1, createdAt: new Date(start).toISOString() }, turn);
  push({ type: 2, startedAtMs: start + 200_000 }, '');
  push({ type: 2, startedAtMs: start + 200_000, completedAtMs: clock + 1, toolFormerData: { status: 'completed', name: 'Read', toolCallId: toolId(other, 0) } }, turn + '/t:' + toolId(other, 0));
  push({ type: 2, startedAtMs: clock, toolFormerData: { status: 'completed', name: 'Read', toolCallId: toolId(call, 0) } }, turn + '/t:' + toolId(call, 0));
  activity.flush();
  expect(figures(refA).measures).toMatchObject({ active_ms: 300_000, model_responses: 1 });
});

type Db = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): unknown }; close(): void };
function write(file: string, fn: (h: Db) => void) {
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Db };
  const h = new DatabaseSync(file);
  try { fn(h); } finally { h.close(); }
}
const schema = 'CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)';
function header(id: string, workspaceIdentifier: object) {
  write(db, h => {
    h.exec('CREATE TABLE IF NOT EXISTS composerHeaders(composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, value BLOB)');
    h.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?)').run(id, 'workspace', start, clock, JSON.stringify({ workspaceIdentifier }));
  });
}
function put(id: string, ...records: { bubbleId: string }[]) {
  write(db, h => {
    const insert = h.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
    for (const r of records) insert.run('bubbleId:' + id + ':' + r.bubbleId, JSON.stringify(r));
  });
}
function agent(id: string, response: string, workspacePaths?: string[]) {
  const file = path.join(host, id, 'session.sqlite');
  fs.mkdirSync(path.dirname(file));
  write(file, h => {
    h.exec(schema);
    const item = h.prepare('INSERT INTO ItemTable VALUES (?, ?)');
    item.run('agentHost:sessionManifest', JSON.stringify({ manifestVersion: 2, sessionId: id, origin: 'host-native', createdAtMs: start }));
    item.run('agentHost:listingProjection', JSON.stringify({ updatedAtMs: start + 5000 }));
    const text = JSON.stringify({ role: 'assistant', content: [
      { type: 'tool-call', toolCallId: response + '-0', toolName: 'Read', args: {}, providerOptions: { cursor: { modelName: 'grok-4.7' } } },
    ] });
    const digest = createHash('sha256').update(text).digest();
    const kv = h.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
    kv.run('agentKv:blob:' + digest.toString('hex'), Buffer.from(text));
    kv.run('agentHost:prompt:000000000000', digest);
  });
  if (workspacePaths) config(id, workspacePaths);
}
function config(id: string, workspacePaths: string[]) {
  write(path.join(host, '..', 'data.sqlite'), h => {
    h.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    h.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('agentHostDaemon:execConfig:' + id, JSON.stringify({ workspacePaths }));
  });
}

describe.skipIf(!store.sqliteAvailability().available)('Grok Build stores through the provider reader', () => {
  beforeEach(() => { setOriginPrivacySecret('test-device-secret'); write(db, h => h.exec(schema)); });
  const open = async (name = 'reader', proof = false, record = true) => {
    const p = new ProviderSessionPlugin({
      home, roots: () => [], now, statePath: path.join(home, name, 'state.json'),
      tableStores: () => [db], agentHostDir: host, activity: record ? activity : undefined, recordOnly: !proof,
      processes: () => [{ pid: 920001, comm: 'Cursor', realExe: '/Applications/Cursor.app/Contents/MacOS/Cursor', argv: ['Cursor'] }],
    });
    await p.init({ observerDeviceWitness: () => null, log: () => undefined } as never);
    await p.start();
    return p;
  };
  async function read(p: ProviderSessionPlugin) {
    clock = start + 5100; await p.rescan();
    clock += RESPONSE_SETTLE_MS; await p.rescan();
    return p.drainPEs();
  }

  it('finds older desktop and host chats once without touching the databases or the record', async () => {
    const app = 'work.example.com';
    const dir = path.join(home, '.provian', 'recorder');
    projects.share([refA, refB], app);
    start -= 86_400_000;
    header(first, folder(a));
    put(first, message(), tool(call, 0));
    agent(first, call, [a]);
    agent(second, other, [b]);
    const desktop = grokBuildDesktopStores(home, process.platform, { APPDATA: path.join(home, 'AppData', 'Roaming') })[0];
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    fs.renameSync(db, desktop);
    const databases = [desktop, path.join(host, first, 'session.sqlite'), path.join(host, second, 'session.sqlite'), path.join(host, '..', 'data.sqlite')];
    const original = databases.map(file => fs.readFileSync(file));
    const found = await search(path.join(dir, 'connections', app), app, newSearch(projects, clock, 0), () => true);
    expect(found).toHaveLength(2);
    expect(found?.find(d => d.project_ref === refA)?.measures).toMatchObject({ sessions: 1, model_responses: 1,
      active_ms: 3500 });
    expect(found?.find(d => d.project_ref === refB)?.measures.model_responses).toBe(1);
    for (const [i, file] of databases.entries()) {
      // Windows refuses the rename if SQLite is still holding the database.
      fs.renameSync(file, file + '.closed');
      expect(fs.readFileSync(file + '.closed').equals(original[i])).toBe(true);
    }
    expect(rows()).toEqual([]);
  });

  it('reads multiline tool keys as two responses and counts through the last tool completion', async () => {
    const p = await open();
    header(first, folder(a));
    put(first, message(), step(turn + '/s:0', start + 100), tool(call, 0), tool(call, 1), tool(other, 2));
    await read(p);
    expect(figures(refA).measures).toMatchObject({ sessions: 1, model_responses: 2, active_ms: 4700 });
    const times = rows().filter(r => r.k === 'e').map(r => r.at - start).sort((x, y) => x - y);
    expect(times).toEqual([0, 100, 3000, 3500, 3600, 4100, 4200, 4700]);
  });

  it('separates interleaved projects and models and counts the whole turn once across both stores', async () => {
    const p = await open();
    header(first, folder(a)); header(second, folder(b));
    put(first, message(), step(turn + '/s:0', start + 200, { thinkingDurationMs: 2600 }));
    put(second, message('grok-4.6'));
    put(first, tool(call, 0)); put(second, tool(other, 0));
    put(first, tool(call, 1), step(turn + '/s:1', start + 4500, { turnDurationMs: 5000 }));
    agent(first, call, [a]);
    expect(await read(p)).toEqual([]);
    expect(figures(refA)).toMatchObject({ measures: { sessions: 1, model_responses: 1, active_ms: 5000 }, models: ['grok-4.7'] });
    expect(figures(refB)).toMatchObject({ measures: { sessions: 1, model_responses: 1, active_ms: 3500 }, models: ['grok-4.6'] });
    expect(figures().measures).toMatchObject({ sessions: 2, model_responses: 2 });
    expect(JSON.stringify(rows())).not.toContain(home);
    expect(JSON.stringify(rows())).not.toContain(first);
  });

  it('uses the host folder even without a desktop chat and declines two paths', async () => {
    const p = await open();
    agent(first, call, [a]); agent(second, other, [a, b]);
    await read(p);
    expect(figures(refA).measures.model_responses).toBe(1);
    expect(figures(refB).measures.sessions).toBe(0);
    expect(figures().measures.model_responses).toBe(2);
  });

  it('keeps empty and remote windows unassigned', async () => {
    const p = await open();
    header(first, { id: 'empty-window' });
    header(second, { id: 'workspace', uri: { ...folder(a).uri, scheme: 'vscode-remote' } });
    put(first, message()); put(second, message());
    await read(p);
    expect(figures().measures.sessions).toBe(2);
    expect(rows().every(r => !r.p)).toBe(true);
  });

  it('retries a missing table on the next pass without a new step, and waits at most one minute', async () => {
    const p = await open();
    put(first, message()); put(second, message());
    clock = start + 100; await p.rescan();
    expect(rows()).toEqual([]);
    header(first, folder(a));
    clock += 2000; await p.rescan();
    expect(rows().map(r => r.p)).toEqual([refA]);
    clock += 58000; await p.rescan();
    expect(rows().map(r => r.p)).toEqual([refA, undefined]);
  });

  it('reads a saved provider cursor without replaying steps from before recording', async () => {
    const before = await open('reader', false, false);
    put(first, message()); await read(before); await before.stop();
    header(first, folder(a));
    const p = await open();
    put(first, step(turn + '/s:2', clock + 10)); clock += 100; await p.rescan();
    expect(rows().map(r => r.at)).toEqual([clock - 90]);
  });

  it('reads the older workspace id from the header column when the JSON has no URI or id', async () => {
    const p = await open();
    const dir = path.join(home, 'Cursor', 'User', 'workspaceStorage', 'workspace');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(a).href }));
    header(first, {});
    put(first, message());
    await read(p);
    expect(rows().map(r => r.p)).toEqual([refA]);
  });

  it.each(['desktop', 'host'])('%s produces identical minted acts and cursors with and without folder tables and recording', async shape => {
    const plain = await open('plain', true, false);
    const missing = await open('missing', true);
    activity = new SessionActivity({ ledger, projects, enabled: () => true, now });
    const assigned = await open('assigned', true);
    if (shape === 'desktop') put(first, message(), tool(call, 0), tool(call, 1), step(turn + '/s:1', start + 5000));
    else agent(first, call);
    const expected = await read(plain);
    expect(expected).toHaveLength(1);
    expect(await read(missing)).toEqual(expected);
    expect(rows()).toEqual([]);
    if (shape === 'desktop') header(first, folder(a));
    else config(first, [a]);
    expect(await read(assigned)).toEqual(expected);
    const cursor = (name: string) => JSON.parse(fs.readFileSync(path.join(home, name, 'state.json'), 'utf8')).tables;
    expect(cursor('assigned')).toEqual(cursor('plain'));
    expect(cursor('missing')).toEqual(cursor('plain'));
    expect(figures(refA).measures.model_responses).toBe(1);
  });
});
