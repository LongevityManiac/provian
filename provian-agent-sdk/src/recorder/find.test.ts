import fs from 'fs';
import path from 'path';
import os from 'os';
import { KNOWN_AI_TOOLS } from '../observer/ai-tools';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActivityLedger, rowId } from './activity-ledger';
import { noteProjectActs } from './acts';
import { runRecorderCommand } from './cli';
import { RecorderConnections, type RecorderReport } from './connections';
import { recorderMeasures, recorderStatus } from './index';
import { createRecorder } from './reporter';
import { checkReceiptRequest } from '../receipt-request';
import { grokBuildDesktopStores } from '../observer/plugins/transcript/ProviderSessionPlugin';
import * as sqlite from '../observer/plugins/transcript/record-store';
import { verifySignedRequest } from '../http-signature';

vi.setConfig({ testTimeout: 30_000 });

const app = 'work.example.com', DAY = 86_400_000, secret = 'private-source.ts';
let home: string, dir: string, cwd: string, clock: number, allowed: boolean, supported: boolean;
let request: unknown, reply: number, reports: RecorderReport[], c: RecorderConnections, ref: string;
const now = () => clock;
const net = {
  resolveHost: async () => ['93.184.216.34'],
  fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.includes('well-known')) return Response.json({ v: 1, found: supported, connect_url: url.origin + '/connect', reports_url: url.origin + '/reports' });
    const body = String(init?.body);
    if (url.pathname === '/connect') {
      publicKey = JSON.parse(body).public_key;
      return Response.json({ connection_id: 'computer', find: allowed });
    }
    const report = JSON.parse(body) as RecorderReport;
    reports.push(report);
    signed = verifySignedRequest({ method: 'POST', authority: app, path: '/reports', query: '', headers: init!.headers as Record<string, string>, body }, publicKey);
    return Response.json(reply === 200 ? { last_seq: report.seq, find: request } : { error: 'ended' }, { status: reply });
  }) as typeof fetch,
};
let publicKey: Parameters<typeof verifySignedRequest>[1], signed: boolean;
const connect = async () => {
  await c.connect(app, 'ABCD');
  ref = c.projects.add(cwd, 'Shop', [app]).ref;
};
const file = (name: string, ...records: unknown[]) => {
  const f = path.join(home, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, records.map(r => JSON.stringify(r) + '\n').join(''));
  return f;
};
const response = (id: string, timestamp: number, folder = cwd) => ({
  cwd: folder, timestamp, sessionId: id, type: 'assistant',
  message: { type: 'message', role: 'assistant', id, model: secret, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: secret } }],
    usage: { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 7 } },
});
const run = async (flags: Record<string, string | boolean>, confirmFind = async (_app: string) => false) =>
  runRecorderCommand({ positionals: ['find'], flags }, { dir, net, now, confirmFind });
const search = async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    const job = c.runSearches(() => false);
    await vi.runAllTimersAsync();
    await job;
  } finally { vi.useRealTimers(); }
  await c.send(app);
};
beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'find-work-')));
  dir = path.join(home, '.provian', 'recorder');
  cwd = path.join(home, 'private-shop');
  fs.mkdirSync(cwd);
  clock = Date.parse('2027-01-01T12:00:00Z');
  reports = []; request = undefined; allowed = false; supported = true; reply = 200; signed = false;
  c = new RecorderConnections({ dir, net, now });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); fs.rmSync(home, { recursive: true, force: true }); });

it('asks once per connection at the terminal and never grants app permission that way', async () => {
  await connect();
  await expect(run({})).rejects.toThrow('No search');
  await expect(run({ since: '2026-02-30', yes: true })).rejects.toThrow('Usage');
  const confirm = vi.fn(async () => true);
  await run({}, confirm);
  request = { id: 'button', since_ms: 0 };
  await search();
  expect(c.list()[0].find?.status).toBe('done');
  expect(reports.at(-1)?.found).toEqual([]);
  await run({}, confirm);
  expect(confirm).toHaveBeenCalledTimes(1);
  await c.disconnect(app);
  await connect();
  await expect(run({})).rejects.toThrow('No search');
});

it('does nothing for an app without found, even with a code, a request and --yes', async () => {
  supported = false; allowed = true; request = { id: 'button', since_ms: 0 };
  await connect();
  await expect(run({ yes: true })).rejects.toThrow('does not take');
  await c.send(app);
  clock += DAY;
  await search();
  expect(c.list()[0].find).toBeUndefined();
  expect(reports).toHaveLength(1);
  expect(reports[0].found).toBeUndefined();
});

it('requires an acknowledged request on an allowed connection, even on an idle day, once per id', async () => {
  allowed = true;
  await connect();
  expect(c.list()[0].find?.allowed_from_app).toBe(true);
  request = { id: 'button', since_ms: 'yesterday' };
  await c.send(app);
  expect(c.list()[0].find?.status).toBe('idle');
  clock += 300_000;
  request = { id: 'button', since_ms: clock - DAY };
  await c.send(app);
  expect(c.list()[0].find?.status).toBe('searching');
  await search();
  clock += 300_000;
  await c.send(app);
  expect(c.list()[0].find?.status).toBe('done');
});

it('delivers the result from the observer as soon as the search finishes', async () => {
  allowed = true;
  await connect();
  file('.claude/old.jsonl', response('a', clock - DAY));
  request = { id: 'button', since_ms: 0 };
  const runtime = createRecorder({ dir, net, now, proof: false });
  runtime.start();
  try {
    await vi.waitFor(() => expect(c.list()[0].find?.status).toBe('done'), { timeout: 20_000 });
    expect(reports).toHaveLength(2);
    expect(reports[1].found?.[0].measures.model_responses).toBe(1);
    expect(reports[1].days).toEqual([]);
  } finally { runtime.stop(); }
});

it('uses session folders including worktrees, strict dates, active spans and the existing token and label rules', async () => {
  const tree = path.join(home, 'elsewhere'), git = path.join(cwd, '.git');
  fs.mkdirSync(tree); fs.mkdirSync(path.join(git, 'worktrees', 'tree'), { recursive: true });
  fs.writeFileSync(path.join(tree, '.git'), 'gitdir: ' + path.join(git, 'worktrees', 'tree'));
  fs.writeFileSync(path.join(git, 'worktrees', 'tree', 'commondir'), '../..');
  await connect();
  c.projects.add(path.join(home, '.provian'), 'Private', ['other.example.com']);
  clock += DAY;
  const at = clock - 2 * DAY;
  file('.claude/projects/secret/a.jsonl', response('a', at, tree), { ...response('b', at + 600_000, tree), sessionId: 'a' },
    response('late', clock - DAY), response('early', at - DAY), response('sibling', at, cwd + '2'), response('other', at, path.join(home, '.provian')));
  file('.codex/sessions/a.jsonl', { type: 'session_meta', payload: { id: 's', cwd } },
    { timestamp: at, type: 'token_usage_record', payload: { response_id: 'r', model: 'gpt-x', usage: { input_tokens: 8, output_tokens: 1 } } });
  file('.codex/sessions/copy.jsonl', { type: 'session_meta', payload: { id: 'b', forked_from_id: 's', cwd } },
    { timestamp: at, type: 'token_usage_record', payload: { response_id: 'r', usage: { input_tokens: 8 } } });
  const total = { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 22 }, last_token_usage: { input_tokens: 10 } } } };
  file('.codex/sessions/limits.jsonl', { type: 'session_meta', payload: { id: 'limits', cwd } },
    { ...total, timestamp: at - DAY }, { ...total, timestamp: at });
  await run({ yes: true, since: '2026-12-31' });
  await search();
  expect(signed).toBe(true);
  expect(reports[0].days).toEqual([]);
  expect(reports[0].found).toHaveLength(1);
  const day = reports[0].found![0];
  expect(day).toMatchObject({ day: '2026-12-31', project_ref: ref, tools: ['claude-code', 'codex'] });
  expect(day.measures).toEqual({ active_ms: 300000, model_responses: 3, sessions: 2, input_tokens: 30, output_tokens: 7 });
  expect(day.models).toContain('other');
  for (const value of [secret, home, 'private-shop', 'Bash', 'Private']) expect(JSON.stringify(reports)).not.toContain(value);
});

// Windows refuses both truncation on append handles and removal of a busy tree.
function windowsJournal() {
  const { openSync, closeSync, ftruncateSync, rmSync } = fs;
  const handles = new Map<number, { file: string; flags: string | number }>();
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (path.basename(String(file)) === 'rows') handles.set(fd, { file: String(file), flags });
    return fd;
  });
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { closeSync(fd); handles.delete(fd); });
  vi.spyOn(fs, 'ftruncateSync').mockImplementation((fd, size) => {
    const flags = handles.get(fd)?.flags;
    if (typeof flags === 'number' ? flags & fs.constants.O_APPEND : flags?.startsWith('a')) {
      throw Object.assign(new Error('EPERM: ftruncate on append handle'), { code: 'EPERM' });
    }
    ftruncateSync(fd, size);
  });
  vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    for (const h of handles.values()) {
      if (h.file === String(file) || h.file.startsWith(String(file) + path.sep)) throw new Error('EPERM: journal still open');
    }
    rmSync(file, options);
  });
  return handles;
}

it('recovers a torn journal without truncating an append handle or overwriting completed files', async () => {
  await connect();
  const handles = windowsJournal();
  const old = file('.claude/a.jsonl', response('a', clock - DAY));
  await run({ yes: true });
  await c.runSearches(() => !!c.list()[0].find?.files);
  expect(handles.size).toBe(0);
  const base = path.join(dir, 'connections', app);
  const journal = path.join(base, fs.readdirSync(base).find(n => n.startsWith('find-'))!, 'rows');
  const complete = fs.readFileSync(journal);
  expect(complete.length).toBeGreaterThan(0);
  fs.appendFileSync(journal, 'unfinished\n{"partial"');
  fs.unlinkSync(old);
  file('.claude/b.jsonl', response('b', clock - DAY));
  await c.runSearches(() => fs.readFileSync(journal, 'utf8').split('\n').filter(line => /^"[a-f0-9]{20}"$/.test(line)).length === 2);
  const restored = fs.readFileSync(journal);
  expect(restored.subarray(0, complete.length)).toEqual(complete);
  expect(restored.toString()).not.toContain('unfinished');
  await search();
  expect(reports[0].found?.[0].measures.model_responses).toBe(2);
  expect(handles.size).toBe(0);
});

it('resumes completed files and keeps 2,000 sessions out of acts, receipts, mint ledgers and all cursors', async () => {
  await connect();
  const at = clock - 100 * DAY;
  for (let n = 0; n < 2000; n++) file('.claude/projects/shop/' + n + '.jsonl', response(String(n), at + n));
  file('.claude/projects/shop/copy.jsonl', response('0', at), response('too-old', clock - 365 * DAY - 1));
  for (const name of ['pe-store/device/pes.jsonl', 'pe-store/device/batches.jsonl', 'pe-store/device/head.json', 'model-response-ledger.json',
    'process-lane-ledger.json', 'provider-session-state.json', 'described-response-state.json', 'process-lane-state.json', 'session-content/hash',
    'recorder/other-lanes-state.json', 'recorder/session-state.json', 'recorder/actions.json']) file('.provian/' + name, { cursor: 17 });
  noteProjectActs('pe_a', [ref], at, dir);
  new ActivityLedger(dir, now).append([{ k: 'r', t: 'claude-code', id: rowId('r', 'anthropic', '1'), s: 'recorded', at }]);
  const snapshot = () => {
    const base = path.dirname(dir);
    return Object.fromEntries(fs.readdirSync(base, { recursive: true, withFileTypes: true })
      .filter(f => f.isFile() && !f.parentPath.startsWith(path.join(dir, 'connections')))
      .map(f => [path.relative(base, path.join(f.parentPath, f.name)), fs.readFileSync(path.join(f.parentPath, f.name))]));
  };
  const before = snapshot(), receipt = () => recorderMeasures({ fromMs: 0, toMs: clock }, { dir, now });
  expect(Object.keys(before).length).toBeGreaterThan(12);
  const old = receipt();
  await run({ yes: true });
  await c.runSearches(() => !!c.list()[0].find?.files);
  expect(recorderStatus({ dir, now }).apps[0].find!.files).toBeGreaterThan(0);
  c = new RecorderConnections({ dir, now, net });
  await search();
  expect(reports[0].found?.[0].measures.model_responses).toBe(1999);
  expect(reports[0].days).toEqual([]);
  expect(receipt()).toEqual(old);
  const link = { v: 1, app: 'Shop', state: 'shop', return_url: 'https://' + app, from_ms: at, to_ms: clock };
  expect(checkReceiptRequest(link, clock).ok).toBe(true);
  expect(checkReceiptRequest({ ...link, found: reports[0].found }, clock).ok).toBe(false);
  expect(checkReceiptRequest({ ...link, figures: reports[0].found }, clock).ok).toBe(false);
  expect(snapshot()).toEqual(before);
  expect(c.list()[0].find).toMatchObject({ status: 'done', files: 2001, unreadable: 0 });
}, 180_000);

it('waits for the recorded ledger if it cannot check for duplicates', async () => {
  await connect();
  file('.claude/old.jsonl', response('a', clock - DAY));
  await run({ yes: true });
  const blocked = c.ledger.file('2026-12');
  fs.mkdirSync(blocked, { recursive: true });
  await expect(c.runSearches(() => false)).rejects.toThrow();
  expect(c.list()[0].find?.status).toBe('searching');
  expect(reports).toHaveLength(0);
  fs.rmdirSync(blocked);
  await search();
  expect(reports[0].found?.[0].measures.model_responses).toBe(1);
});

it('reads the desktop chat table and its own folder on the same read-only path', async () => {
  await connect();
  const db = grokBuildDesktopStores(home, process.platform, { APPDATA: path.join(home, 'AppData', 'Roaming') })[0];
  fs.mkdirSync(path.dirname(db), { recursive: true });
  fs.writeFileSync(db, '');
  const at = clock - DAY;
  const bubbles = [1, 2].map(n => ({ n, key: 'bubbleId:chat:' + n, v: JSON.stringify({ _v: 3, type: n, bubbleId: String(n), startedAtMs: at + n * 60000 }) }));
  vi.spyOn(sqlite, 'withReadOnlyDb').mockImplementation((_file, read) => read({
    prepare(sql) { return { all(...args) {
      if (sql.includes('composerHeaders')) return [{ value: JSON.stringify({ workspaceIdentifier: { uri: { scheme: 'file', fsPath: cwd } } }) }];
      return bubbles.filter(b => b.n > Number(args[2]));
    } }; }, close() {},
  }));
  await run({ yes: true });
  await search();
  expect(reports[0].found?.[0]).toMatchObject({ measures: { active_ms: 60000, sessions: 1 }, tools: ['grok-build'] });
});

it('holds reports for an hour across restarts and sends the unchanged body then new days', async () => {
  await connect();
  const append = () => c.ledger.append([{ k: 'r', id: String(clock), p: ref, t: 'codex', s: 'one', at: clock }]);
  append();
  reply = 402;
  expect((await c.send(app)).status).toBe('paused');
  c = new RecorderConnections({ dir, net, now });
  expect(c.list()[0].retry_at_ms).toBe(clock + 3600000);
  clock += 3599999;
  append();
  await c.send(app);
  expect(reports).toHaveLength(1);
  clock++;
  await c.send(app);
  expect(reports[1]).toEqual(reports[0]);
  reply = 200; clock += 3600000;
  await c.send(app);
  expect(reports[2]).toEqual(reports[0]);
  expect(reports[3].days[0].measures.model_responses).toBe(2);
  expect(c.list()[0].retry_at_ms).toBeUndefined();
});

it('recognizes every listed store, never guesses a folder and freezes project choices at the request', async () => {
  await connect();
  const at = clock - DAY, other = path.join(home, 'new');
  fs.mkdirSync(other);
  for (const t of KNOWN_AI_TOOLS) {
    if (t.tool === 'codex') {
      file('.codex/sessions/a.jsonl', { type: 'session_meta', payload: { cwd, id: 'codex' } },
        { type: 'token_usage_record', timestamp: at, payload: { response_id: 'codex', usage: { input_tokens: 1 } } });
    } else file('.' + t.stores[0] + '/session.jsonl', response(t.tool, at));
  }
  file('.claude/a.jsonl', response('unshared', at, other));
  const noFolder = { ...response('unknown', at), cwd: undefined };
  file('.claude/projects/' + encodeURIComponent(cwd) + '/x.jsonl', noFolder);
  file('.not-a-tool/a.jsonl', response('unlisted', at));
  await run({ yes: true });
  c.projects.add(other, 'Later', [app]);
  await search();
  expect(reports[0].found).toHaveLength(1);
  expect(reports[0].found?.[0].measures.model_responses).toBe(KNOWN_AI_TOOLS.length);
});

it('pages found days, holds them through a lost answer and never repeats a page under a new number', async () => {
  await connect();
  const days = Array.from({ length: 205 }, (_, n) => response('r' + n, clock - DAY * (n + 1)));
  file('.claude/old.jsonl', ...days);
  await run({ yes: true });
  reply = 503;
  await search();
  expect(c.list()[0].find?.status).toBe('sending');
  reply = 200;
  await new RecorderConnections({ dir, now, net }).send(app);
  expect(reports[0]).toEqual(reports[1]);
  expect(reports.map(r => r.found?.length)).toEqual([200, 200, 5]);
  expect(new Set(reports.slice(1).flatMap(r => r.found!.map(d => d.day))).size).toBe(205);
  expect(reports.every(r => !r.days.length)).toBe(true);
});

it('streams past a 220 MiB line and keeps the whole records on either side', async () => {
  await connect();
  const f = file('.claude/large.jsonl', response('a', clock - DAY));
  fs.truncateSync(f, 220 * 1024 * 1024);
  fs.appendFileSync(f, '\n' + JSON.stringify(response('b', clock - DAY)) + '\n');
  const original = fs.readFileSync;
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof original>) => {
    if (args[0] === f) throw new Error('read a whole session');
    return original(...args);
  });
  await run({ yes: true });
  await search();
  expect(read.mock.calls.some(([name]) => name === f)).toBe(false);
  expect(reports[0].found?.[0].measures.model_responses).toBe(2);
}, 90_000);

it.runIf(process.platform === 'win32')('matches both drive spellings and never guesses a missing drive', async () => {
  await connect();
  const match = c.projects.history(app);
  const old = path.join(cwd, 'deleted');
  expect(match(old)?.ref).toBe(ref);
  expect(match(old[0].toLowerCase() + old.slice(1).split(path.sep).join('/'))?.ref).toBe(ref);
  expect(match(old.slice(2))).toBeNull();
  expect(match(old.replace(':', ''))).toBeNull();
  expect(match('\\\\server\\share')).toBeNull();
});

it('recognizes home stores under a Windows temporary directory named AppData', async () => {
  const nested = path.join(home, 'AppData', 'Local', 'Temp', 'home');
  dir = path.join(nested, '.provian', 'recorder');
  c = new RecorderConnections({ dir, net, now });
  await connect();
  file(path.join(path.relative(home, nested), '.claude', 'projects', 'a.jsonl'), response('a', clock - DAY));
  await run({ yes: true });
  await search();
  expect(reports[0].found?.[0].measures.model_responses).toBe(1);
});

it.each(['disconnect', 'withdrawal'])('closes the only reader before cleanup on %s', async reason => {
  await connect();
  for (let i = 0; i < 10; i++) file('.claude/' + i + '.jsonl', response(String(i), clock - DAY));
  await run({ yes: true });
  const handles = windowsJournal();
  const running = c.runSearches(() => false);
  await vi.waitFor(() => expect(handles.size).toBeGreaterThan(0), { interval: 10, timeout: 10_000 });
  const other = new RecorderConnections({ dir, now, net });
  await other.runSearches(() => false);
  expect(other.list()[0].find?.status).toBe('searching');
  try {
    if (reason === 'disconnect') await other.disconnect(app);
    else {
      supported = false;
      clock += DAY;
      await other.send(app);
    }
  } finally { await running; }
  expect(handles.size).toBe(0);
  const folder = path.join(dir, 'connections', app);
  if (reason === 'disconnect') {
    expect(c.list()).toEqual([]);
    expect(fs.existsSync(folder)).toBe(false);
  } else {
    expect(c.list()[0].find).toBeUndefined();
    expect(fs.readdirSync(folder).some(n => n.startsWith('find-') || n.startsWith('reading-'))).toBe(false);
  }
  expect(reports.some(r => r.found)).toBe(false);
});
