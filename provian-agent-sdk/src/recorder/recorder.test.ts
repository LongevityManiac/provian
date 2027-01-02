/**
 * The recorder: projects that stay, a ledger that adds up, and reports that carry figures only. Each
 * session format is read with a planted secret in every place content can be, and no ledger line or
 * request may hold it.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderSessionPlugin, PROVIDER_SESSION_DISCOVERY_MS, RESPONSE_SETTLE_MS } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { RECEIPT_MEASURES } from '../receipt-wire';
import { verifySignedRequest } from '../http-signature';
import { recordCommit, parseNumstat } from './commits';
import { RecorderConnections, appHostOf } from './connections';
import { runRecorderCommand } from './cli';
import { addRecorderProject, connectRecorder, moveRecorderProject, recorderMeasures, recorderStatus } from './index';
import { ActivityLedger, dailyActivity, rowId, type NewRow, type SessionRow } from './activity-ledger';
import { SaveFilter } from './save-filter';
import { ProjectStore } from './projects';
import { noteProof, proofSince } from './proof';
import { createRecorder } from './reporter';
import { toolResultsOf } from './session-activity';

const SECRET = 'PLANTED_SECRET_7f3a';
const MIN = 60_000;
let home: string, dir: string, clock: number;
const now = () => clock;

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-recorder-')));
  dir = path.join(home, '.provian', 'recorder');
  // Noon, so no case here crosses a day by accident.
  clock = Date.parse('2026-12-10T12:00:00Z');
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const folder = (...p: string[]) => { const d = path.join(home, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const everyFile = (root: string): string => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n');

describe('projects', () => {
  it('a repository\'s subfolders and worktrees belong to its project; a folder beside it does not', () => {
    const repo = folder('code', 'shop'); git(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'a'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a');
    const tree = path.join(home, 'elsewhere', 'shop-wt'); git(repo, 'worktree', 'add', '-q', tree);
    fs.mkdirSync(path.join(tree, 'src'));
    const store = new ProjectStore(dir, now);
    const p = store.add(repo, 'Shop');
    expect(store.match(folder('code', 'shop', 'src', 'deep'))).toBe(p.ref);
    expect(store.match(path.join(tree, 'src'))).toBe(p.ref);
    expect(store.match(folder('code', 'shop-other'))).toBeNull();
    expect(store.match(null)).toBeNull();
  });

  it('a worktree given to another project keeps its own work, and the rest of the repository keeps its', () => {
    const repo = folder('code', 'shop'); git(repo, 'init', '-q'); fs.mkdirSync(path.join(repo, 'src')); fs.writeFileSync(path.join(repo, 'src', 'a'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a');
    const [two, three] = ['two', 'three'].map((n) => { const t = path.join(repo, '.trees', n); git(repo, 'worktree', 'add', '-q', '-b', n, t); return t; });
    const store = new ProjectStore(dir, now);
    const a = store.add(repo, 'A'), b = store.add(two, 'B');
    const owners = () => [repo, path.join(repo, 'src'), two, path.join(two, 'src'), path.join(three, 'src')].map((f) => new ProjectStore(dir, now).match(f));
    expect(owners()).toEqual([a.ref, a.ref, b.ref, b.ref, a.ref]);
    // A folder the repository's project names more closely does not reach into it either.
    const src = store.add(path.join(repo, 'src'), 'Src');
    expect(owners()).toEqual([a.ref, src.ref, b.ref, b.ref, src.ref]);
    const c = store.move(two, 'C');
    expect(owners()).toEqual([a.ref, src.ref, c.ref, c.ref, src.ref]);
  });

  it('a worktree between others that belong to different projects is given to neither', () => {
    const repo = folder('r'); git(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'a'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a');
    const [one, two, three] = ['1', '2', '3'].map((n) => { const t = path.join(home, `t${n}`); git(repo, 'worktree', 'add', '-q', '-b', `b${n}`, t); return t; });
    const store = new ProjectStore(dir, now);
    const a = store.add(one, 'A');
    expect(store.match(three)).toBe(a.ref);
    store.add(two, 'B');
    expect(store.match(three)).toBeNull();
    const main = store.add(repo, 'Main');
    expect(store.match(three)).toBe(main.ref);
  });

  it('the closest folder wins, in a worktree too', () => {
    const repo = folder('mono'); git(repo, 'init', '-q'); folder('mono', 'web'); fs.writeFileSync(path.join(repo, 'web', 'a'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a');
    const tree = path.join(home, 'work', 'wt'); fs.mkdirSync(path.dirname(tree)); git(repo, 'worktree', 'add', '-q', tree);
    const store = new ProjectStore(dir, now);
    const work = store.add(path.join(home, 'work'), 'Everything in work'), mono = store.add(repo, 'Mono'), web = store.add(path.join(repo, 'web'), 'Web');
    expect(store.match(path.join(repo, 'web'))).toBe(web.ref);
    expect(store.match(path.join(tree, 'web'))).toBe(web.ref);
    expect(store.match(tree)).toBe(mono.ref);
    expect(store.match(folder('work', 'notes'))).toBe(work.ref);
  });

  it('a link never ages out, survives a damaged line, and is not lost to thousands of others', () => {
    const store = new ProjectStore(dir, now);
    const p = store.add(folder('first'), 'First');
    fs.appendFileSync(path.join(dir, 'projects.jsonl'), '{"op":"folder","at":1,"re');
    clock += 400 * 86_400_000;
    // Thousands of links made since, written as `add` writes them.
    const many = store.add(folder('many'), 'Many');
    fs.appendFileSync(path.join(dir, 'projects.jsonl'), Array.from({ length: 5_000 }, (_, i) => `${JSON.stringify({ op: 'folder', at: clock, ref: many.ref, path: path.join(home, 'many', String(i)) })}\n`).join(''));
    expect(new ProjectStore(dir, now).list().find((x) => x.ref === many.ref)!.folders).toHaveLength(5_001);
    expect(new ProjectStore(dir, now).match(path.join(home, 'first'))).toBe(p.ref);
  });

  it('a folder keeps its project until the person moves it, and its history stays', () => {
    const store = new ProjectStore(dir, now), f = folder('f');
    const a = store.add(f, 'A');
    expect(() => store.add(f, 'B')).toThrow(/already belongs to "A"/);
    expect(() => store.move(f, `prj_${'0'.repeat(32)}`)).toThrow(/no project/);
    const b = store.add(folder('g'), 'B');
    const ledger = new ActivityLedger(dir, now);
    ledger.append([{ k: 'r', id: 'x1', at: clock, s: 's', t: 'codex', p: store.match(f)! }]);
    moveRecorderProject({ folder: f, to: 'B' }, { dir, now });
    expect(store.match(f)).toBe(b.ref);
    const during = { fromMs: clock - MIN, toMs: clock + MIN };
    expect(recorderMeasures({ projectRef: a.ref, ...during }, { dir, now }).measures.model_responses).toBe(1);
    expect(recorderMeasures({ projectRef: b.ref, ...during }, { dir, now }).measures.model_responses).toBe(0);
    // A name nobody used yet makes the project.
    const c = moveRecorderProject({ folder: f, to: 'C' }, { dir, now });
    expect(c.ref).not.toBe(b.ref);
    expect(store.match(f)).toBe(c.ref);
  });
});

describe('the ledger', () => {
  const row = (id: string, at: number, over: Partial<Omit<SessionRow, 'w' | 'k'>> = {}): NewRow => ({ k: 'r', id, at, s: 's1', t: 'codex', p: 'prj_a', ...over });
  const T = Date.parse('2026-12-10T12:00:00Z');
  const active = (from = T - 60 * MIN, to = T + 24 * 60 * MIN) => recorderMeasures({ fromMs: from, toMs: to }, { dir, now }).measures.active_ms;

  it('active time caps each gap at 5 minutes, and sessions side by side count once', () => {
    const l = new ActivityLedger(dir, now);
    l.append([row('a', T), row('b', T + 2 * MIN), row('c', T + 30 * MIN)]);
    expect(active()).toBe(7 * MIN);
    // The same stretch in another session adds nothing; one that runs past it adds only the rest.
    l.append([row('d', T, { s: 's2' }), row('e', T + 4 * MIN, { s: 's2' })]);
    expect(active()).toBe(7 * MIN);
    l.append([row('f', T + 6 * MIN, { s: 's3' }), row('g', T + 9 * MIN, { s: 's3' })]);
    expect(active()).toBe(9 * MIN);
  });

  it('days add up to the whole, across midnight and across a month', () => {
    const l = new ActivityLedger(dir, now), M = Date.parse('2027-01-01T00:00:00Z');
    l.append([row('a', M - 3 * MIN), row('b', M + MIN), row('c', M + 3 * MIN)]);
    const days = dailyActivity(l, new Set(['2026-12-31', '2027-01-01']), new Map([['prj_a', 0]]));
    expect(days.map((d) => [d.day, d.measures.active_ms])).toEqual([['2026-12-31', 3 * MIN], ['2027-01-01', 3 * MIN]]);
    expect(active(M - 60 * MIN, M + 60 * MIN)).toBe(6 * MIN);
  });

  it('a row is written once, also after a restart; a line cut short spoils only itself', () => {
    const l = new ActivityLedger(dir, now);
    expect(l.append([row('a', T), row('a', T)])).toBe(1);
    expect(l.append([row('a', T)])).toBe(0);
    fs.appendFileSync(l.file('2026-12'), '{"k":"r","id":"to');
    const again = new ActivityLedger(dir, now);
    expect(again.append([row('a', T), row('b', T + MIN)])).toBe(1);
    expect(recorderMeasures({ fromMs: T, toMs: T + MIN }, { dir, now }).measures.model_responses).toBe(2);
  });

  it('a recent range in a long month is found without reading the month, and is the same', () => {
    const l = new ActivityLedger(dir, now);
    for (let d = 1; d <= 20; d++) {
      const at = Date.parse(`2026-12-${String(d).padStart(2, '0')}T10:00:00Z`);
      clock = at + 1000 * 1000;
      l.append(Array.from({ length: 1000 }, (_, i) => row(rowId(d, i), at + i * 1000)));
    }
    const from = Date.parse('2026-12-20T00:00:00Z');
    expect(l.positionFor('2026-12', from)).toBeGreaterThan(l.size('2026-12') / 2);
    expect(new ActivityLedger(dir, now).positionFor('2026-12', 0)).toBe(0);
    expect(recorderMeasures({ fromMs: from, toMs: from + 86_400_000 }, { dir, now }).measures.model_responses).toBe(1000);
    expect(recorderMeasures({ fromMs: 0, toMs: from + 86_400_000 }, { dir, now }).measures.model_responses).toBe(20_000);
  });

  it('a clock that was set back hides no day, in a file written before or after', () => {
    const day = (d: number) => Date.parse(`2026-12-${String(d).padStart(2, '0')}T10:00:00Z`);
    const l = new ActivityLedger(dir, now);
    clock = day(20);
    l.append(Array.from({ length: 1000 }, (_, i) => row(rowId('late', i), day(20) + i)));
    // The clock is corrected, and ten days' worth more is written.
    for (let d = 5; d <= 14; d++) { clock = day(d); l.append(Array.from({ length: 1000 }, (_, i) => row(rowId(d, i), day(d) + i))); }
    const figures = () => [5, 14, 20].map((d) => recorderMeasures({ fromMs: day(d) - 60 * MIN, toMs: day(d) + 60 * MIN }, { dir, now }).measures.model_responses);
    expect(figures()).toEqual([1000, 1000, 1000]);
    const written = fs.readFileSync(l.file('2026-12'), 'utf8').trim().split('\n').map((t) => JSON.parse(t) as { w: number });
    expect(written.every((r, i) => i === 0 || r.w >= written[i - 1].w)).toBe(true);
    // As a file an earlier build left it: `w` goes back with the clock.
    fs.writeFileSync(l.file('2026-12'), written.map((r) => JSON.stringify({ ...r, w: (r as unknown as { at: number }).at })).join('\n') + '\n');
    expect(figures()).toEqual([1000, 1000, 1000]);
  });

  it('a response that grew adds only what it gained, to its own day and project, also after a restart', () => {
    const at = Date.parse('2026-12-31T23:59:50Z'), all = { fromMs: at - MIN, toMs: at + 60 * MIN };
    const total = () => recorderMeasures({ projectRef: 'prj_a', ...all }, { dir, now }).measures;
    new ActivityLedger(dir, now).append([row('a', at, { i: 100, o: 5, m: 'x' })]);
    // Read again half a minute later: in another month, with more tokens, its folder moved meanwhile.
    const later = new ActivityLedger(dir, now);
    expect(later.append([row('a', at + 30_000, { i: 100, o: 40, p: 'prj_b' })])).toBe(1);
    expect(later.append([row('a', at + 40_000, { i: 100, o: 40 }), row('a', at + 40_000, { i: 100, o: 7 })])).toBe(0);
    expect(new ActivityLedger(dir, now).append([row('a', at + 50_000, { i: 100, o: 41 })])).toBe(1);
    expect(total()).toMatchObject({ model_responses: 1, sessions: 1, input_tokens: 100, output_tokens: 41 });
    expect(fs.readdirSync(path.join(dir, 'activity')).filter((f) => f.endsWith('.jsonl'))).toEqual(['2026-12.jsonl']);
    expect(dailyActivity(new ActivityLedger(dir, now), new Set(['2026-12-31']), new Map([['prj_a', 0]]))[0].measures).toMatchObject({ model_responses: 1, output_tokens: 41 });
  });

  it('every figure is one a receipt takes', () => {
    const l = new ActivityLedger(dir, now);
    l.append([row('a', T, { d: 1, i: 5, o: 6 }), { k: 'h', id: 'h', at: T, s: 's1', t: 'codex' }, { k: 'c', id: 'c', at: T, f: 1, a: 2, r: 3 }]);
    const m = recorderMeasures({ fromMs: T, toMs: T }, { dir, now });
    expect(Object.keys(m.measures).sort()).toEqual([...RECEIPT_MEASURES].sort());
    expect(m.measures).toMatchObject({ input_tokens: 5, output_tokens: 6, commits: 1, files_changed: 1, lines_added: 2, lines_removed: 3, directed_share_bps: 10_000 });
  });
});

describe('commits', () => {
  it('counts files and lines both ways, for each project the commit touched, once', () => {
    const repo = folder('mono'); git(repo, 'init', '-q');
    for (const d of ['web', 'api']) { folder('mono', d); fs.writeFileSync(path.join(repo, d, `${SECRET}.txt`), '1\n2\n3\n'); }
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a');
    const store = new ProjectStore(dir, now);
    const web = store.add(path.join(repo, 'web'), 'Web');
    fs.writeFileSync(path.join(repo, 'web', `${SECRET}.txt`), '1\n9\n');
    git(repo, 'mv', `api/${SECRET}.txt`, 'api/moved name.txt');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', SECRET);
    const sha = git(repo, 'rev-parse', 'HEAD');
    // Twice: the hook and the observer may both see it.
    for (let i = 0; i < 2; i++) expect(recordCommit(repo, sha, { dir, now })).toEqual([web.ref]);
    const range = { fromMs: clock - MIN, toMs: clock + MIN };
    expect(recorderMeasures({ projectRef: web.ref, ...range }, { dir, now }).measures).toMatchObject({ commits: 1, files_changed: 1, lines_added: 1, lines_removed: 2, active_ms: 0 });
    expect(everyFile(path.join(dir, 'activity'))).not.toContain(SECRET);
  });

  const commitsNow = () => { const m = recorderMeasures({ fromMs: 0, toMs: clock + MIN }, { dir, now }).measures; return [m.commits, m.files_changed, m.lines_added, m.lines_removed]; };
  /** A repository, with git's clock at this test's. */
  function repoAt() {
    const repo = folder('r'); git(repo, 'init', '-q'); fs.mkdirSync(dir, { recursive: true });
    const commit = (text: string, ...args: string[]) => {
      fs.writeFileSync(path.join(repo, 'a'), text); git(repo, 'add', '.');
      process.env.GIT_COMMITTER_DATE = `${Math.floor(clock / 1000)} +0000`;
      try { git(repo, 'commit', '-qm', 'x', ...args); } finally { delete process.env.GIT_COMMITTER_DATE; }
      return git(repo, 'rev-parse', 'HEAD');
    };
    return { repo, commit, count: (sha: string) => recordCommit(repo, sha, { dir, now }) };
  }

  it('an amended commit takes the place of the one it replaced', () => {
    const { commit, count } = repoAt();
    count(commit('1\n2\n3\n'));
    expect(commitsNow()).toEqual([1, 1, 3, 0]);
    clock += 86_400_000; // the next day, so two days change
    const two = commit('1\n2\n3\n4\n', '--amend');
    count(two); count(two);
    expect(commitsNow()).toEqual([1, 1, 4, 0]);
    clock += 60 * MIN;
    count(commit('1\n', '--amend'));
    expect(commitsNow()).toEqual([1, 1, 1, 0]);
    clock += 60 * MIN;
    count(commit('1\n2\n'));
    expect(commitsNow()).toEqual([2, 2, 2, 0]);
  });

  it('amended before its own hook got here, a commit still counts once; from before the recorder, only what changed does', () => {
    const { commit, count } = repoAt();
    const first = commit('1\n2\n3\n'), second = commit('1\n2\n', '--amend');
    count(second); count(first);
    expect(commitsNow()).toEqual([1, 1, 2, 0]);
    commit(`${'x\n'.repeat(500)}`); // never counted
    clock += 60 * MIN;
    count(commit(`${'x\n'.repeat(500)}y\n`, '--amend'));
    expect(commitsNow()).toEqual([2, 2, 3, 0]);
  });

  it('a merge counts none of the lines it brings in', () => {
    const { repo, commit, count } = repoAt();
    commit('1\n'); git(repo, 'branch', '-M', 'main'); git(repo, 'checkout', '-qb', 'theirs');
    fs.writeFileSync(path.join(repo, 'big'), 'l\n'.repeat(900)); commit('theirs\n');
    git(repo, 'checkout', '-q', 'main'); commit('ours\n');
    expect(() => git(repo, 'merge', 'theirs')).toThrow();
    count(commit('both\n'));
    expect(git(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(commitsNow()).toEqual([1, 0, 0, 0]);
  });

  it('reads renames and binary files', () => {
    expect(parseNumstat('1\t2\ta b.txt\0-\t-\timg.png\x000\t3\t\0old/x\0new/x\0')).toEqual([
      { file: 'a b.txt', added: 1, removed: 2 }, { file: 'img.png', added: 0, removed: 0 }, { file: 'new/x', added: 0, removed: 3 },
    ]);
  });

  it('nothing is kept before the person sets the recorder up', () => {
    expect(recordCommit(home, 'a'.repeat(40), { dir, now })).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

// ─── the session files, read as the observer reads them ─────────────────────────

const iso = (at: number) => new Date(at).toISOString();
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** One Claude Code session: a person asks, the agent runs a command and reads a file, the person asks again. */
function claude(t: number, cwd: string, over: Record<string, unknown> = {}): unknown[] {
  const base = { sessionId: 'cc-1', cwd, entrypoint: 'cli', isSidechain: false, userType: 'external', gitBranch: SECRET, ...over };
  const answer = (id: string, at: number, content: unknown[]) => ({ ...base, type: 'assistant', timestamp: iso(at), message: { id, type: 'message', role: 'assistant', model: 'model-x', content, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100 } } });
  return [
    { ...base, type: 'user', timestamp: iso(t), message: { role: 'user', content: SECRET } },
    answer('m1', t + 1_000, [{ type: 'text', text: SECRET }]),
    answer('m1', t + 1_500, [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: SECRET } }, { type: 'tool_use', id: 'toolu_2', name: `bad ${SECRET}`, input: {} }]),
    { ...base, type: 'user', timestamp: iso(t + 2_000), toolUseResult: SECRET, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: SECRET }] } },
    { ...base, type: 'user', timestamp: iso(t + 2_100), toolUseResult: SECRET, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: SECRET, is_error: true }] } },
    { ...base, type: 'user', isMeta: true, timestamp: iso(t + 2_200), message: { role: 'user', content: SECRET } },
    { ...base, type: 'user', timestamp: iso(t + 2_300), message: { role: 'user', content: `<local-command-stdout>${SECRET}` } },
    { ...base, type: 'user', origin: { kind: 'task-notification' }, timestamp: iso(t + 2_400), message: { role: 'user', content: SECRET } },
    answer('m2', t + 11 * MIN, [{ type: 'text', text: SECRET }]),
    { ...base, type: 'user', timestamp: iso(t + 12 * MIN), message: { role: 'user', content: [{ type: 'text', text: SECRET }] } },
  ];
}

function codex(t: number, cwd: string, source: unknown = 'cli'): unknown[] {
  const line = (at: number, type: string, payload: unknown) => ({ timestamp: iso(at), type, payload });
  const usage = (at: number, n: number) => line(at, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 100 * n, output_tokens: 10 * n }, last_token_usage: { input_tokens: 100, output_tokens: 10 } } });
  return [
    line(t, 'session_meta', { id: 'cx-1', originator: 'codex_cli_rs', cwd, source, base_instructions: { text: SECRET } }),
    line(t, 'turn_context', { model: 'gpt-x', cwd }),
    line(t + 1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: SECRET }] }),
    line(t + 1, 'event_msg', { type: 'user_message', message: SECRET }),
    line(t + 1_000, 'response_item', { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: SECRET }) }),
    usage(t + 1_100, 1),
    // Written again, unchanged, when a rate limit moves.
    usage(t + 1_200, 1),
    line(t + 2_000, 'response_item', { type: 'function_call_output', call_id: 'c1', output: `Process exited with code 1\n${SECRET}` }),
    line(t + 3_000, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: SECRET }] }),
    usage(t + 3_100, 2),
  ];
}

function grok(t: number): unknown[] {
  const acp = (at: number, update: unknown) => ({ timestamp: Math.floor(at / 1000), timestamp_us: at * 1000, method: 'session/update', params: { sessionId: 'g', update, _meta: { streamStartMs: at } } });
  const id = 'call-1db2831d-6d60-440c-be4e-271a8bbae8ac-0';
  return [
    acp(t, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: SECRET } }),
    acp(t + 1_000, { sessionUpdate: 'tool_call', toolCallId: id, title: SECRET, rawInput: { command: SECRET }, _meta: { modelId: 'grok-x', 'x.ai/tool': { name: 'run_terminal_command' } } }),
    acp(t + 2_000, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: SECRET }),
  ];
}

interface Sent { url: string; body: string; headers: Record<string, string> }

/** An app that takes what a recorder sends, reached the way any app is. */
function fakeApp(over: { answer?: (s: Sent, n: number) => Response | null; about?: Record<string, unknown> } = {}) {
  const sent: Sent[] = [];
  let discoveries = 0;
  const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  const net = {
    resolveHost: async () => ['93.184.216.34'],
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/provian-recorder')) {
        discoveries++;
        return ok({ v: 1, name: 'Work', connect_url: 'https://app.example.com/c', reports_url: 'https://app.example.com/r', actions_url: 'https://app.example.com/a', ...over.about });
      }
      const s = { url, body: String(init?.body), headers: init?.headers as Record<string, string> };
      sent.push(s);
      const custom = over.answer?.(s, sent.length);
      if (custom) return custom;
      return ok(url.endsWith('/c') ? { connection_id: 'con_1', account: 'ana@example.com' } : { last_seq: JSON.parse(s.body).seq });
    }) as typeof fetch,
  };
  return { sent, net, discoveries: () => discoveries, to: (p: string) => sent.filter((s) => s.url.endsWith(p)).map((s) => JSON.parse(s.body)) };
}

/** Run the session lane over what is in the home, as the recorder-only observer does. */
async function readSessions(net: ReturnType<typeof fakeApp>['net'], write: () => void) {
  const recorder = createRecorder({ proof: false, dir, now, net, log: () => undefined });
  let born = 0;
  const lane = new ProviderSessionPlugin({ home, now, recordOnly: true, activity: recorder.activity, statePath: path.join(dir, 'session-state.json'), birthMs: () => born, tableStores: () => [] });
  await lane.start();
  clock += MIN;
  born = clock;
  write();
  clock += Math.max(PROVIDER_SESSION_DISCOVERY_MS, 13 * MIN);
  await lane.rescan();
  clock += RESPONSE_SETTLE_MS;
  await lane.rescan();
  expect(lane.drainPEs()).toEqual([]);
  await lane.stop();
  return recorder;
}

const put = (file: string, rows: unknown[]) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, jsonl(...rows)); };

describe('sessions, end to end', () => {
  const cases = {
    'Claude Code': { file: ['.claude', 'projects', 'x', 'cc-1.jsonl'], rows: (t: number, cwd: string) => claude(t, cwd), tool: 'claude-code', want: { model_responses: 2, sessions: 1, input_tokens: 220, output_tokens: 40, person_messages: 2, directed_share_bps: 5_000 }, actions: [['command', 'Bash', 'ok'], ['other', 'other', 'error']], unknown: [] },
    Codex: { file: ['.codex', 'sessions', 'rollout-1.jsonl'], rows: (t: number, cwd: string) => codex(t, cwd), tool: 'codex', want: { model_responses: 2, sessions: 1, input_tokens: 200, output_tokens: 20, person_messages: 1, directed_share_bps: 10_000 }, actions: [['command', 'exec_command', 'error']], unknown: [] },
    'Grok Build': { file: ['.grok', 'sessions', '%CWD%', 'g', 'updates.jsonl'], rows: (t: number) => grok(t), tool: 'grok-build', want: { model_responses: 1, sessions: 1 }, actions: [['command', 'run_terminal_command', 'ok']], unknown: ['grok-build'] },
  } as const;

  for (const [name, c] of Object.entries(cases)) {
    it(`${name}: the app gets the figures and the actions it was allowed, and nothing anyone wrote`, async () => {
      const cwd = folder('code', `shop-${SECRET}`), app = fakeApp();
      await connectRecorder({ app: 'app.example.com', code: 'AAAA-BBBB' }, { dir, now, net: app.net });
      const project = addRecorderProject({ folder: cwd, name: 'Shop' }, { dir, now, net: app.net });
      new RecorderConnections({ dir, now, net: app.net }).shareActions('app.example.com', true);
      const file = path.join(home, ...c.file.map((p) => p.replace('%CWD%', encodeURIComponent(cwd))));
      const recorder = await readSessions(app.net, () => { put(file, c.rows(clock, cwd)); });
      await recorder.sendDue();
      const reports = app.to('/r');
      const day = reports.flatMap((r) => r.days)[0];
      expect(day).toMatchObject({ project_ref: project.ref, tools: [c.tool], person_unknown: c.unknown });
      expect(day.measures).toMatchObject(c.want);
      if (c.unknown.length) { expect(day.measures).not.toHaveProperty('person_messages'); expect(day.measures).not.toHaveProperty('directed_share_bps'); }
      expect(app.to('/a').flatMap((r) => r.actions).map((a) => [a.type, a.tool, a.result])).toEqual(c.actions);
      // Nothing planted leaves the computer, and none of it is kept.
      expect(app.sent.map((s) => s.url + s.body + JSON.stringify(s.headers)).join('\n')).not.toContain(SECRET);
      expect(everyFile(path.join(dir, 'activity')) + everyFile(path.join(dir, 'connections'))).not.toContain(SECRET);
      // The check can fail: the secret was there to be read.
      expect(fs.readFileSync(file, 'utf8')).toContain(SECRET);
    });
  }

  it('a session a program started, or a sub-agent\'s, says nothing about who directed it', async () => {
    const app = fakeApp(), cwd = folder('w');
    fs.mkdirSync(dir, { recursive: true });
    await readSessions(app.net, () => {
      put(path.join(home, '.claude', 'projects', 'x', 'a.jsonl'), claude(clock, cwd, { entrypoint: 'sdk-cli' }));
      put(path.join(home, '.codex', 'sessions', 'rollout-2.jsonl'), codex(clock, cwd, { subagent: 'review' }));
    });
    const m = recorderMeasures({ fromMs: clock - 60 * MIN, toMs: clock + 60 * MIN }, { dir, now });
    expect(m.measures.model_responses).toBeGreaterThan(0);
    expect(m.measures).not.toHaveProperty('person_messages');
    expect(m.person_unknown).toEqual(['claude-code', 'codex']);
  });

  it('nothing is read into a ledger until the person sets the recorder up', async () => {
    const recorder = createRecorder({ proof: true, dir, now });
    recorder.activity.record({ source: 's', file: undefined, position: 0, label: 'claude', record: claude(clock, home)[0], at: clock, cwd: home, model: null, calls: [], again: false });
    recorder.activity.flush();
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('connections', () => {
  const opts = (app: ReturnType<typeof fakeApp>) => ({ dir, now, net: app.net });
  const work = (id: string, at = clock) => new ActivityLedger(dir, now).append([{ k: 'r', id, at, s: 's', t: 'codex', p: new ProjectStore(dir, now).list()[0].ref }]);

  async function connected(over: Parameters<typeof fakeApp>[0] = {}) {
    const app = fakeApp(over);
    await connectRecorder({ app: 'https://App.Example.com/', code: 'AAAA-BBBB' }, opts(app));
    addRecorderProject({ folder: folder('p'), name: 'P' }, opts(app));
    clock += 1_000;
    return { app, c: new RecorderConnections(opts(app)) };
  }

  const saves = (c: RecorderConnections, ...times: number[]) => c.ledger.append(times.map((at) =>
    ({ k: 'f', p: c.projects.list()[0].ref, at, id: rowId('f', at) })));
  const host = 'app.example.com';

  it('a legacy app sees no extra field, day or report, even on a day already sent', async () => {
    const { app, c } = await connected({ about: { measures: ['unknown'] } });
    work('one');
    await c.send(host);
    saves(c, clock, clock + MIN);
    expect((await c.send(host)).status).toBe('nothing_new');
    clock += 86_400_000;
    saves(c, clock, clock + MIN);
    expect((await c.send(host)).status).toBe('nothing_new');
    expect(app.to('/r')).toHaveLength(1);
    expect(app.to('/r')[0].days[0].measures).not.toHaveProperty('hands_on_ms');
  });

  it('accepts a hands-only day, caps a gap, and corrects it for late AI moments on this project alone', async () => {
    const { app, c } = await connected({ about: { measures: ['later', 'hands_on_ms'] } });
    const start = clock;
    saves(c, start);
    await c.send(host);
    expect(app.to('/r')[0].days).toEqual([]);
    clock += 20 * MIN;
    saves(c, start + 10 * MIN, start + 15 * MIN, clock);
    c.ledger.append([{ k: 'h', id: 'other', p: 'not-this-project', at: start + 3 * MIN, s: 'else', t: 'codex' }]);
    await c.send(host);
    expect(app.to('/r')[1].days[0].measures).toMatchObject({ active_ms: 0, sessions: 0, hands_on_ms: 15 * MIN });
    work('late', start + 8 * MIN);
    work('again', start + 11 * MIN);
    await c.send(host);
    expect(app.to('/r')[2].days[0].measures).toMatchObject({ active_ms: 3 * MIN, hands_on_ms: 7 * MIN });
    expect(recorderStatus(opts(app)).today.measures.hands_on_ms).toBe(7 * MIN);
    expect(recorderMeasures({ fromMs: start, toMs: clock }, opts(app)).measures).not.toHaveProperty('hands_on_ms');
  });

  it('withdraws even early saves of a slow steady writer and corrects the app after a restart', async () => {
    const { app, c } = await connected({ about: { measures: ['hands_on_ms'] } });
    const writer = new SaveFilter(c.projects.list()[0].ref, c.ledger, now, () => { throw new Error('failed'); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (let i = 0; i < 21; i++) {
        writer.save('program', clock);
        clock += MIN;
        vi.advanceTimersByTime(MIN);
        if (i === 4) await c.send(host);
      }
    } finally { writer.close(); vi.useRealTimers(); }
    expect(app.to('/r')[0].days[0].measures.hands_on_ms).toBe(4 * MIN);
    expect(recorderStatus(opts(app)).today.measures.hands_on_ms).toBe(0);
    await new RecorderConnections(opts(app)).send(host);
    expect(app.to('/r')[1].days[0].measures.hands_on_ms).toBe(0);
  });

  it('a session across a month boundary can reduce an already sent hands-only day to zero', async () => {
    const { app, c } = await connected({ about: { measures: ['hands_on_ms'] } });
    clock = Date.parse('2027-01-01T00:01:00Z');
    saves(c, clock - 3 * MIN, clock);
    await c.send(host);
    expect(app.to('/r')[0].days.map((d: { measures: { hands_on_ms: number } }) => d.measures.hands_on_ms)).toEqual([2 * MIN, MIN]);
    work('late');
    await c.send(host);
    expect(app.to('/r')[1].days[0]).toMatchObject({ day: '2026-12-31', measures: { hands_on_ms: 0 } });
  });

  it('refreshes once daily across restarts, refuses a changed host and starts only at successful discovery', async () => {
    const about: Record<string, unknown> = {};
    const { app, c } = await connected({ about });
    const send = () => new RecorderConnections(opts(app)).send(host);
    work('old');
    await send();
    about.measures = ['hands_on_ms'];
    about.status_url = 'https://evil.example/s';
    clock += 86_400_000;
    await send();
    expect(app.discoveries()).toBe(2);
    delete about.status_url;
    saves(c, clock, clock + MIN);
    await send();
    expect(app.discoveries()).toBe(2);
    expect(app.to('/r')).toHaveLength(1);
    clock += 86_400_000;
    work('morning', clock - 2 * MIN);
    saves(c, clock - 3 * MIN, clock - MIN);
    await send();
    expect(app.discoveries()).toBe(3);
    expect(app.to('/r')[1].days).toMatchObject([{ day: '2026-12-12', measures: { hands_on_ms: 0, model_responses: 1 } }]);
    saves(c, clock + 10 * MIN, clock + 11 * MIN);
    clock += 11 * MIN;
    await send();
    expect(app.to('/r')[2].days[0].measures.hands_on_ms).toBe(MIN);
    about.measures = [];
    clock += 86_400_000;
    work('after');
    await send();
    expect(app.to('/r')[3].days[0].measures).not.toHaveProperty('hands_on_ms');
  });

  it('connects with a code and a key of its own, kept private; every request is signed by it', async () => {
    const { app, c } = await connected();
    work('a');
    expect(await c.send('app.example.com')).toMatchObject({ status: 'sent' });
    const [hello] = app.to('/c');
    expect(hello).toEqual({ v: 1, code: 'AAAA-BBBB', public_key: { kty: 'OKP', crv: 'Ed25519', x: expect.any(String) }, recorder_version: expect.any(String), scope: 'activity' });
    for (const s of app.sent) {
      const u = new URL(s.url), req = { method: 'POST', authority: u.host, path: u.pathname, headers: s.headers, body: s.body };
      expect(verifySignedRequest(req, hello.public_key)).toBe(true);
      expect(verifySignedRequest({ ...req, body: `${s.body} ` }, hello.public_key)).toBe(false);
    }
    const file = path.join(dir, 'connections', 'app.example.com', 'connection.json');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(app.sent.map((s) => s.body).join('')).not.toContain('PRIVATE KEY');
  });

  it('refuses an address that is not a public host name, and an app that points elsewhere', async () => {
    for (const bad of ['localhost', '10.0.0.1', 'app.example.com:8443', 'app.example.com/x', 'http://app.example.com', 'a@app.example.com', '../x.example']) expect(() => appHostOf(bad)).toThrow(/not an app address/);
    for (const url of ['https://evil.example/r', 'http://app.example.com/r', 'https://app.example.com.evil.example/r', 'https://notapp.example.com/r', 'https://u:p@app.example.com/r', 'https://app.example.com:8443/r', 7]) {
      const app = fakeApp({ about: { reports_url: url } });
      await expect(connectRecorder({ app: 'app.example.com', code: 'AAAA' }, opts(app))).rejects.toThrow(/reports_url/);
      expect(app.sent).toEqual([]);
    }
    const below = fakeApp({ about: { reports_url: 'https://api.app.example.com/r' } });
    await expect(connectRecorder({ app: 'app.example.com', code: 'AAAA' }, opts(below))).resolves.toMatchObject({ app: 'app.example.com' });
  });

  it('a lost answer: the same report goes again unchanged, and work since then goes under the next number', async () => {
    let lose = true;
    const { app, c } = await connected({ answer: (s) => { if (s.url.endsWith('/r') && lose) throw new Error('connection lost'); return null; } });
    work('a');
    expect((await c.send('app.example.com')).status).toBe('failed');
    work('b', clock + 1);
    lose = false;
    expect((await c.send('app.example.com')).status).toBe('sent');
    const bodies = app.sent.filter((s) => s.url.endsWith('/r')).map((s) => s.body);
    expect(bodies[1]).toBe(bodies[0]);
    expect(app.to('/r').map((r) => [r.seq, r.days[0].measures.model_responses])).toEqual([[1, 1], [1, 1], [2, 2]]);
    expect((await c.send('app.example.com')).status).toBe('nothing_new');
  });

  it('a report the app refuses is put together afresh under a new number, and nothing is lost', async () => {
    const { app, c } = await connected({ answer: (s, n) => (s.url.endsWith('/r') && n === 2 ? new Response('{}', { status: 400 }) : null) });
    work('a');
    expect((await c.send('app.example.com')).status).toBe('failed');
    expect((await c.send('app.example.com')).status).toBe('sent');
    expect(app.to('/r').map((r) => [r.seq, r.days.length])).toEqual([[1, 1], [2, 1]]);
  });

  it('an app that answers 410 or 401 is disconnected and its key deleted', async () => {
    for (const status of [410, 401]) {
      const { c } = await connected({ answer: (s) => (s.url.endsWith('/r') ? new Response('{}', { status }) : null) });
      work(`a${status}`);
      expect((await c.send('app.example.com')).status).toBe('ended');
      expect(fs.existsSync(path.join(dir, 'connections', 'app.example.com'))).toBe(false);
    }
  });

  it('an app gets nothing recorded before it was connected, and no project it was not given', async () => {
    addRecorderProject({ folder: folder('p'), name: 'P' }, { dir, now });
    work('before');
    clock += 1_000;
    const first = fakeApp(), second = fakeApp();
    await connectRecorder({ app: 'one.example.com', code: 'AAAA' }, { dir, now, net: { ...first.net, fetchFn: rename(first, 'one') } });
    await connectRecorder({ app: 'two.example.com', code: 'AAAA' }, { dir, now, net: { ...second.net, fetchFn: rename(second, 'two') } });
    clock += 1_000;
    work('after');
    await new RecorderConnections({ dir, now, net: first.net }).send('one.example.com');
    await new RecorderConnections({ dir, now, net: second.net }).send('two.example.com');
    expect(first.to('/r')[0].days[0].measures.model_responses).toBe(1);
    expect(second.to('/r').flatMap((r) => [...r.projects, ...r.days])).toEqual([]);
    expect(() => addRecorderProject({ folder: folder('q'), name: 'Q' }, { dir, now })).toThrow(/More than one app/);
    expect(addRecorderProject({ folder: folder('q'), name: 'Q', app: 'two.example.com' }, { dir, now }).apps).toHaveProperty(['two.example.com']);
  });

  const rename = (a: ReturnType<typeof fakeApp>, host: string) => (async (i: string | URL | Request, init?: RequestInit) => {
    const res = await a.net.fetchFn(i, init);
    return new Response((await res.text()).split('app.example.com').join(`${host}.example.com`), { status: res.status });
  }) as typeof fetch;

  it('actions go only to an app the person said may see them, from then on, and stop when they say so', async () => {
    const { app, c } = await connected();
    const act = (tool: string) => ({ at_ms: clock, type: 'command' as const, tool, result: 'ok' as const, agent: 'codex' });
    c.queueActions([act('before')]);
    expect(c.wantsActions()).toBe(false);
    c.shareActions('app.example.com', true);
    expect(c.wantsActions()).toBe(true);
    c.queueActions([{ ...act('old'), at_ms: clock - 1 }, act('during')]);
    await c.send('app.example.com');
    expect(app.to('/a').flatMap((r) => r.actions).map((a) => a.tool)).toEqual(['during']);
    c.queueActions([act('unsent')]);
    c.shareActions('app.example.com', false);
    c.queueActions([act('after')]);
    await c.send('app.example.com');
    expect(app.to('/a')).toHaveLength(1);
    // Turned on again, its numbers still only go up.
    clock += 1_000; c.shareActions('app.example.com', true); c.queueActions([act('again')]);
    await c.send('app.example.com');
    const [a, b] = app.to('/a');
    expect(b.seq).toBeGreaterThan(a.seq);
  });

  it('disconnecting deletes the key first and sends nothing more, even while a report is on its way', async () => {
    const holder: { c?: RecorderConnections } = {};
    const { app, c } = await connected({ answer: (s) => { if (s.url.endsWith('/r') && !s.body.includes('"ended"')) void holder.c!.disconnect('app.example.com'); return null; } });
    holder.c = c;
    work('a');
    await c.send('app.example.com');
    await new Promise((r) => setTimeout(r, 50));
    expect(c.apps()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'connections', 'app.example.com', 'connection.json'))).toBe(false);
    const before = app.sent.length;
    work('b', clock + 1);
    expect((await c.send('app.example.com')).status).toBe('ended');
    expect(app.sent).toHaveLength(before);
    expect(app.to('/r').at(-1)).toMatchObject({ ended: true });
  });
});

describe('proof', () => {
  it('starts when this computer is registered, and stops if it no longer is; work before is never marked', () => {
    expect(proofSince(dir)).toBeNull();
    noteProof(true, dir, 5);
    expect(proofSince(dir)).toBeNull(); // the recorder is not set up
    fs.mkdirSync(dir, { recursive: true });
    noteProof(false, dir, 5); noteProof(true, dir, 10); noteProof(true, dir, 20);
    expect(proofSince(dir)).toBe(10);
    noteProof(false, dir, 30);
    expect(proofSince(dir)).toBeNull();
    noteProof(true, dir, 40);
    expect(recorderStatus({ dir, now }).proof_since_ms).toBe(40);
  });
});

describe('the commands', () => {
  const run = (line: string[], over = {}) => {
    const flags: Record<string, string | boolean> = {}, positionals: string[] = [];
    for (let i = 0; i < line.length; i++) if (line[i].startsWith('--')) { const v = line[i + 1]; if (v && !v.startsWith('--')) { flags[line[i].slice(2)] = v; i++; } else flags[line[i].slice(2)] = true; } else positionals.push(line[i]);
    return runRecorderCommand({ positionals, flags }, { dir, now, env: {}, observerRunning: () => true, ensureObserver: async () => ({ running: true, detail: 'recording' }), openUrl: () => true, ...over });
  };

  it('connects with the code from the installer\'s environment, then takes a project and reports it', async () => {
    const app = fakeApp();
    expect(await run(['connect', 'app.example.com'], { net: app.net, env: { PROVIAN_RECORDER_CODE: 'AAAA-BBBB' } })).toMatchObject({ connected: { app: 'app.example.com', account: 'ana@example.com', shares_actions: false }, observer: { running: true } });
    expect(await run(['project', 'add', folder('p'), '--name', 'P'], { net: app.net })).toMatchObject({ project: { name: 'P' }, reported: [{ status: 'sent' }] });
    expect(app.to('/r')[0].projects).toEqual([{ ref: expect.stringMatching(/^prj_[0-9a-f]{32}$/), name: 'P' }]);
    expect(await run(['status'])).toMatchObject({ set_up: true, proof_since_ms: null, observer_running: true, projects: [{ name: 'P' }] });
    expect(await run(['share-actions', 'app.example.com', '--off'])).toMatchObject({ stopped: true });
    expect(await run(['disconnect', 'app.example.com'], { net: app.net })).toMatchObject({ disconnected: 'app.example.com', app_told: true });
  });

  it('prove says what to do and what it does not change; an unknown command lists them all', async () => {
    expect(await run(['prove'])).toMatchObject({ open: 'https://provian.ai/pair', opened: true, note: expect.stringContaining('never shown as proven') });
    expect((await run([])).commands).toHaveLength(11);
    await expect(run(['connect', 'app.example.com'])).rejects.toThrow(/Usage: provian recorder connect/);
  });
});

describe('tool results', () => {
  it('says ok or error only where the record does', () => {
    const out = (output: unknown) => toolResultsOf({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output } })[0].result;
    expect([out('Exit code: 0\n'), out('{"metadata":{"exit_code":2}}'), out('some text'), out([{ type: 'input_text', text: 'Process exited with code 0' }])]).toEqual(['ok', 'error', 'unknown', 'ok']);
    expect(toolResultsOf({ type: 'user', message: { content: 'text' } })).toEqual([]);
  });
});
