import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActivityLedger } from './activity-ledger';
import { recorderStatus } from './index';
import { ProjectStore } from './projects';
import { SaveWatcher } from './save-watcher';
import { createRecorder } from './reporter';

let home: string, dir: string, root: string, store: ProjectStore, ledger: ActivityLedger, watcher: SaveWatcher;
const events = new Map<string, (file: string) => void>();
const errors = new Map<string, (e: Error) => void>();
const lstat = vi.fn((file: string) => fs.lstatSync(file, { throwIfNoEntry: false }));
const now = () => Date.now();
function start(linux = false, limit = 4000): void {
  watcher = new SaveWatcher(dir, store, ledger, now, { linux, limit, lstat,
    watch(folder, recursive, event) {
      expect(recursive).toBe(!linux);
      events.set(folder, event);
      return { close: () => { events.delete(folder); errors.delete(folder); }, on: (_, cb) => errors.set(folder, cb) };
    },
  });
  watcher.refresh();
}
function save(name: string, base = root): void {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'private');
  fs.utimesSync(file, new Date(), new Date());
  events.get(base)!(name);
}
const rows = () => ledger.months().flatMap((m) => [...ledger.read(m)].map(({ row }) => row));
beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-watch-')));
  root = path.join(home, 'repo');
  dir = path.join(home, '.provian', 'recorder');
  fs.mkdirSync(root);
  store = new ProjectStore(dir, now);
  ledger = new ActivityLedger(dir, now);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  lstat.mockClear();
});
afterEach(() => {
  watcher?.close();
  vi.useRealTimers();
  fs.rmSync(home, { recursive: true, force: true });
});

it('drops install and editor traffic before stat, keeps just time, ref and hash, even after restarting', () => {
  const p = store.add(root, 'p');
  start();
  for (const folder of ['.git', '.other', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', '__pycache__', 'venv', 'Pods', 'DerivedData']) {
    events.get(root)!(path.join('src', folder, 'name.ts'));
  }
  for (const name of ['package-lock.json', 'yarn.lock', 'a.log', 'a.tmp', 'a.swp', 'a.map', 'a.min.css', path.join('..', 'outside')]) events.get(root)!(name);
  expect(lstat).not.toHaveBeenCalled();
  const at = now();
  save('secret.ts');
  vi.advanceTimersByTime(3900);
  expect(rows()).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(rows()).toEqual([{ k: 'f', p: p.ref, at, w: at + 4000, id: expect.stringMatching(/^[a-f0-9]+$/) }]);
  watcher.close();
  ledger = new ActivityLedger(dir, now);
  start();
  save('different.ts');
  vi.advanceTimersByTime(26_000);
  events.get(root)!('secret.ts');
  vi.advanceTimersByTime(4000);
  expect(rows()).toHaveLength(1);
  save('more.ts');
  vi.advanceTimersByTime(4000);
  expect(rows()).toHaveLength(2);
});

it('respects anchored and nested ignores, excluded parents, globstar and negation', () => {
  store.add(root, 'p');
  fs.writeFileSync(path.join(root, '.gitignore'), '# comment\n/drop\ncacheme/\n!cacheme/keep\n**/gen/**/x?.js\n*.txt\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', '.gitignore'), '/only\n!keep.txt\n');
  start();
  for (const name of [
    'drop', path.join('cacheme', 'keep'), path.join('gen', 'xa.js'), path.join('src', 'gen', 'deep', 'x1.js'),
    path.join('src', 'only'), path.join('src', 'skip.txt'),
  ]) save(name);
  vi.advanceTimersByTime(5000);
  expect(rows()).toEqual([]);
  for (const name of [
    path.join('src', 'drop'), path.join('src', 'keep.txt'), path.join('src', 'deep', 'only'), path.join('src', 'gen', 'x12.js'),
  ]) {
    save(name);
    vi.advanceTimersByTime(30_000);
  }
  expect(rows()).toHaveLength(4);
});

it.for(['junction', 'dir'] as const)('stops at a directory link (%s) before looking at its contents', (type, { skip }) => {
  store.add(root, 'p');
  const target = path.join(home, 'target-folder'), link = path.join(root, 'outside');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'private'), 'private');
  try { fs.symlinkSync(target, link, type); }
  catch (e) {
    if (type === 'dir' && process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') {
      skip('Windows requires permission to create a directory symlink');
    }
    throw e;
  }
  start();
  events.get(root)!(path.join('outside', 'private'));
  expect(lstat.mock.calls.flat()).toEqual([root, link]);
  vi.advanceTimersByTime(5000);
  expect(rows()).toEqual([]);
});

it('rejects a six-file burst across folders, a steady writer and duplicates with an unchanged content time', () => {
  store.add(root, 'p');
  start();
  for (let i = 0; i < 6; i++) { save(path.join('src', String(i))); vi.advanceTimersByTime(300); }
  vi.advanceTimersByTime(5000);
  expect(rows()).toEqual([]);
  for (let i = 0; i < 25; i++) { save('machine'); vi.advanceTimersByTime(100); }
  vi.advanceTimersByTime(5000);
  expect(rows()).toEqual([]);
  save('person');
  vi.advanceTimersByTime(30_000);
  events.get(root)!('person');
  vi.advanceTimersByTime(5000);
  expect(rows()).toHaveLength(1);
});

it('checks git metadata before and after a save, separately for linked worktrees and only in the assigned subfolder', () => {
  const git = path.join(root, '.git'), other = path.join(home, 'linked'), meta = path.join(git, 'worktrees', 'linked');
  fs.mkdirSync(meta, { recursive: true });
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, '.git'), 'gitdir: ' + meta);
  fs.writeFileSync(path.join(meta, 'gitdir'), path.join(other, '.git'));
  fs.writeFileSync(path.join(meta, 'commondir'), path.relative(meta, git));
  const src = path.join(root, 'src'), linked = path.join(other, 'src');
  fs.mkdirSync(src); fs.mkdirSync(linked);
  store.add(src, 'p');
  start();
  expect([...events.keys()].sort()).toEqual([src, linked].sort());
  for (const name of ['index', 'HEAD', 'MERGE_HEAD', 'ORIG_HEAD']) {
    save('a', linked);
    vi.advanceTimersByTime(2500);
    const head = path.join(meta, name);
    fs.writeFileSync(head, '');
    fs.utimesSync(head, new Date(), new Date());
    vi.advanceTimersByTime(2000);
    save('b', linked);
    vi.advanceTimersByTime(5000);
  }
  expect(rows()).toEqual([]);
  save('hand', src);
  vi.advanceTimersByTime(5000);
  expect(rows()).toHaveLength(1);
});

it('closes a failed watch, retries next turn, and assigns new work after a move', () => {
  const p = store.add(root, 'old');
  start();
  errors.get(root)!(new Error('private path'));
  expect(events.size).toBe(0);
  expect(recorderStatus({ dir }).hands_on_not_counted).toEqual([{ project_ref: p.ref, reason: 'could not watch project folders' }]);
  watcher.refresh();
  expect(events.size).toBe(1);
  const next = store.move(root, 'new');
  watcher.refresh();
  save('a');
  vi.advanceTimersByTime(5000);
  expect(rows()[0]?.p).toBe(next.ref);
  expect(recorderStatus({ dir }).hands_on_not_counted).toBeUndefined();
});

it('Linux follows directory creation and removal, skips ignored trees and releases just the project over the shared limit', async () => {
  vi.useRealTimers();
  const other = path.join(home, 'other');
  fs.mkdirSync(other);
  store.add(other, 'other');
  const p = store.add(root, 'p');
  fs.writeFileSync(path.join(root, '.gitignore'), 'skip/');
  for (const n of ['skip', 'node_modules', 'src']) fs.mkdirSync(path.join(root, n));
  start(true, 3);
  await vi.waitFor(() => expect(events.has(path.join(root, 'src'))).toBe(true));
  fs.rmdirSync(path.join(root, 'src'));
  events.get(root)!('src');
  expect(events.size).toBe(2);
  for (const n of ['one', 'two']) {
    fs.mkdirSync(path.join(root, n));
    events.get(root)!(n);
  }
  expect([...events.keys()]).toEqual([other]);
  expect(recorderStatus({ dir }).hands_on_not_counted).toEqual([{ project_ref: p.ref, reason: 'directory watch limit reached' }]);
});

it('records a real write delivered by fs.watch', async () => {
  vi.useRealTimers();
  const p = store.add(root, 'project');
  const file = path.join(root, 'real.ts');
  fs.writeFileSync(file, '');
  // A file watch also works in Mac sandboxes without access to directory events.
  watcher = new SaveWatcher(dir, store, ledger, now, {
    watch: (_, __, event) => fs.watch(file, () => event('real.ts')),
  });
  watcher.refresh();
  await new Promise((done) => setTimeout(done, 100));
  fs.writeFileSync(file, 'work');
  await vi.waitFor(() => expect(rows()).toMatchObject([{ k: 'f', p: p.ref }]), { timeout: 7000 });
}, 9000);

it('a running recorder picks up an added project and a real file through fs.watch', async ({ skip }) => {
  vi.useRealTimers();
  const refused = await new Promise<string | undefined>((resolve) => {
    const probe = fs.watch(root, { recursive: process.platform !== 'linux' }, () => {});
    probe.on('error', (e) => resolve((e as NodeJS.ErrnoException).code));
    setTimeout(() => { probe.close(); resolve(undefined); }, 200);
  });
  if (refused === 'EMFILE') skip('The OS refused a standalone directory watch (EMFILE)');
  fs.mkdirSync(dir, { recursive: true });
  const recorder = createRecorder({ dir, proof: false });
  recorder.start();
  try {
    const p = store.add(root, 'project');
    await new Promise((done) => setTimeout(done, 700));
    fs.writeFileSync(path.join(root, 'real.ts'), 'work');
    await vi.waitFor(() => expect(rows()).toMatchObject([{ k: 'f', p: p.ref }]), { timeout: 8000, interval: 100 });
  } finally { recorder.stop(); }
}, 10_000);
