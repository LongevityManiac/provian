/** Watch assigned folders only. A failed project releases all its watches until the next report turn. */
import fs from 'fs';
import path from 'path';
import { atomicReplacePrivateFile } from '../durable-private-file';
import type { ActivityLedger } from './activity-ledger';
import type { ProjectStore } from './projects';
import { SaveFilter } from './save-filter';
import { SaveIgnore, skipName } from './save-ignore';
import { saveRoots, type SaveRoot } from './save-roots';

interface Handle { close(): void; on(event: 'error', callback: (e: Error) => void): unknown }
type Watch = (folder: string, recursive: boolean, event: (name: string) => void) => Handle;
const watchFolder: Watch = (folder, recursive, event) =>
  fs.watch(folder, { recursive, persistent: false }, (_, name) => { if (name) event(name); });
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

interface Options { watch?: Watch; linux?: boolean; limit?: number; lstat?: typeof stat }
interface Live {
  roots: SaveRoot[];
  watches: Map<string, Handle>;
  filter: SaveFilter;
  ignore: SaveIgnore;
}
export interface WatchIssue { project_ref: string; reason: string }
const STATUS = 'hands-on.json', REQUEST = 'watch-request';

export function watchIssues(dir: string): WatchIssue[] {
  try { return JSON.parse(fs.readFileSync(path.join(dir, STATUS), 'utf8')) as WatchIssue[]; }
  catch { return []; }
}

/** A command and the observer are separate processes. Wake the observer without a socket or a poll. */
export function requestWatchRefresh(dir: string): void {
  try { if (fs.existsSync(dir)) atomicReplacePrivateFile(path.join(dir, REQUEST), ''); } catch { /* next turn */ }
}

export class SaveWatcher {
  private readonly live = new Map<string, Live>();
  private readonly problems = new Map<string, string>();
  private readonly roots = new Set<string>();
  private readonly linux: boolean;
  private control?: Handle;
  private controlPath?: string;
  private count = 0;
  // One directory stream at a time, including during a large checkout.
  private readonly scans = new Map<Handle, () => Promise<void>>();
  private scanning = false;
  private queued?: NodeJS.Immediate;

  constructor(private readonly dir: string, private readonly store: ProjectStore, private readonly ledger: ActivityLedger,
    private readonly now: () => number, private readonly opts: Options = {}) {
    this.linux = opts.linux ?? process.platform === 'linux';
  }

  private notify(): void {
    if (!this.queued) this.queued = setImmediate(() => { this.queued = undefined; this.refresh(); }).unref();
  }

  private listen(): void {
    // A proof observer may already be running when the first project is added.
    const here = fs.existsSync(this.dir) ? this.dir : path.dirname(this.dir);
    if (this.control && this.controlPath === here) return;
    this.control?.close();
    this.control = undefined;
    this.controlPath = here;
    try {
      const control = watchFolder(here, false, (name) => {
        if (here === this.dir ? name === REQUEST || name === 'projects.jsonl' : name === path.basename(this.dir)) this.notify();
      });
      this.control = control;
      control.on('error', () => { control.close(); if (control === this.control) this.control = undefined; });
    } catch { /* retry on the next regular turn */ }
  }

  refresh(): void {
    try {
      this.listen();
      const projects = this.store.list();
      const wanted = new Map<string, SaveRoot[]>();
      this.problems.clear();
      this.roots.clear();
      for (const p of projects) {
        if (!p.folders.length) continue;
        try {
          const roots = saveRoots(this.store, p.folders);
          if (roots.length) wanted.set(p.ref, roots);
          for (const r of roots) this.roots.add(r.folder);
        } catch { this.problems.set(p.ref, 'could not read project folders'); }
      }
      for (const [ref, live] of this.live) {
        if (JSON.stringify(live.roots) !== JSON.stringify(wanted.get(ref))) this.remove(ref);
      }
      for (const [ref, roots] of wanted) {
        if (this.live.has(ref)) continue;
        try {
          const filter = new SaveFilter(ref, this.ledger, this.now, () => this.fail(ref, 'could not record saves'));
          const live: Live = { roots, filter, watches: new Map(), ignore: new SaveIgnore() };
          this.live.set(ref, live);
          for (const root of roots) this.open(live, root, root.folder);
        } catch (e) { this.fail(ref, this.reason(e)); }
      }
      this.publish();
    } catch { /* a damaged or inaccessible store cannot stop the observer */ }
  }

  private publish(): void {
    const file = path.join(this.dir, STATUS);
    try {
      if (!this.problems.size) { if (fs.existsSync(file)) fs.unlinkSync(file); return; }
      atomicReplacePrivateFile(file, JSON.stringify([...this.problems].map(([project_ref, reason]) => ({ project_ref, reason }))));
    } catch { /* local status is best effort when the recorder folder cannot be written */ }
  }

  private reason(e: unknown): string {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE' ? 'system watch limit reached'
      : e instanceof RangeError ? 'directory watch limit reached' : 'could not watch project folders';
  }

  private fail(ref: string, reason: string): void {
    this.remove(ref);
    this.problems.set(ref, reason);
    this.publish();
  }

  private remove(ref: string): void {
    const live = this.live.get(ref);
    if (!live) return;
    this.live.delete(ref);
    live.filter.close();
    this.count -= live.watches.size;
    for (const handle of live.watches.values()) {
      this.scans.delete(handle);
      handle.close();
    }
    live.watches.clear();
  }

  close(): void {
    clearImmediate(this.queued);
    this.queued = undefined;
    this.control?.close();
    this.control = undefined;
    for (const ref of this.live.keys()) this.remove(ref);
  }

  private open(live: Live, root: SaveRoot, folder: string): void {
    if (live.watches.has(folder)) return;
    if (this.linux && this.count >= (this.opts.limit ?? 4000)) throw new RangeError();
    const handle = (this.opts.watch ?? watchFolder)(folder, !this.linux, (name) => {
      if (live.watches.get(folder) !== handle) return;
      try { this.changed(live, root, folder, name); }
      catch (e) { this.fail(root.ref, this.reason(e)); }
    });
    live.watches.set(folder, handle);
    this.count++;
    handle.on('error', (e) => {
      if (live.watches.get(folder) === handle) this.fail(root.ref, this.reason(e));
    });
    if (this.linux) {
      this.scans.set(handle, () => this.subfolders(live, root, folder, handle));
      void this.scan();
    }
  }

  private async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      while (this.scans.size) {
        const [handle, run] = this.scans.entries().next().value!;
        this.scans.delete(handle);
        await run();
      }
    } finally { this.scanning = false; }
  }

  /** Stream entries and yield to the observer during initial discovery. Never scan file contents. */
  private async subfolders(live: Live, root: SaveRoot, folder: string, handle: Handle): Promise<void> {
    try {
      const entries = await fs.promises.opendir(folder);
      for await (const entry of entries) {
        if (live.watches.get(folder) !== handle) return;
        if (!entry.isDirectory() || skipName(entry.name)) continue;
        const child = path.join(folder, entry.name);
        if (this.roots.has(child)) continue;
        const parts = path.relative(root.folder, child).split(path.sep);
        if (parts.length > 128) throw new RangeError();
        if (!live.ignore.ignored(root.folder, parts, true)) this.open(live, root, child);
      }
    } catch (e) {
      if (live.watches.get(folder) !== handle) return;
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.drop(live, folder);
      else this.fail(root.ref, this.reason(e));
    }
  }

  private drop(live: Live, folder: string): void {
    for (const [dir, handle] of live.watches) {
      if (dir === folder || dir.startsWith(folder + path.sep)) {
        live.watches.delete(dir);
        this.count--;
        this.scans.delete(handle);
        handle.close();
      }
    }
  }

  private changed(live: Live, root: SaveRoot, folder: string, name: string): void {
    // A package install can generate tens of thousands of notifications. Reject by name first.
    if (name === 'node_modules' || name.startsWith('node_modules' + path.sep)) return;
    const parts = name.split(path.sep);
    const ignoreChanged = parts[parts.length - 1] === '.gitignore';
    if (parts.some((part, i) => !(ignoreChanged && i === parts.length - 1) && skipName(part))) return;
    if (path.isAbsolute(name) || parts.length > 128) return;
    if (ignoreChanged) {
      live.ignore.clear();
      if (this.linux) { this.remove(root.ref); this.notify(); }
      return;
    }
    const names = folder === root.folder ? parts : [...path.relative(root.folder, folder).split(path.sep), ...parts];
    const lstat = this.opts.lstat ?? stat;
    if (!lstat(root.folder)?.isDirectory()) { this.remove(root.ref); return; }
    let file = root.folder;
    for (let i = 0; i < names.length; i++) {
      file = path.join(file, names[i]);
      if (this.roots.has(file)) return;
      const prefix = names.slice(0, i + 1);
      const last = i === names.length - 1;
      if (live.ignore.ignored(root.folder, prefix, !last)) return;
      const st = lstat(file);
      if (!st) {
        if (this.linux && live.watches.has(file)) this.drop(live, file);
        return;
      }
      if (!last) { if (!st.isDirectory()) return; continue; }
      if (st.isDirectory()) {
        if (this.linux && !live.ignore.ignored(root.folder, names, true)) this.open(live, root, file);
      } else {
        if (this.linux && live.watches.has(file)) this.drop(live, file);
        if (st.isFile()) live.filter.save(file, st.mtimeMs, root.git);
      }
    }
  }
}
