import fs from 'fs';
import path from 'path';
import { ActivityLedger, rowId } from './activity-ledger';

type Save = { at: number; file: string; git: string | undefined };
const HOLD = 4_000, BURST = 2_000, RATE = 30_000;

/** One filter per project, including all its folders and worktrees. Paths live only in memory. */
export class SaveFilter {
  private readonly recent = new Map<string, number>();
  private readonly mtimes = new Map<string, number>();
  private pending: Save[] = [];
  private timer?: NodeJS.Timeout;
  private beat?: { file: string; last: number; period: number; count: number; first: number };
  private written: number[] = [];
  private before = -Infinity;
  private last: number;

  constructor(private readonly ref: string, private readonly ledger: ActivityLedger,
    private readonly now: () => number, private readonly failed: () => void) {
    this.last = ledger.lastSave(ref);
  }

  save(file: string, mtime: number, git?: string): void {
    const at = this.now();
    if (Math.abs(at - mtime) > HOLD || this.mtimes.get(file) === mtime) return;
    this.mtimes.delete(file);
    this.mtimes.set(file, mtime);
    if (this.mtimes.size > 512) this.mtimes.delete(this.mtimes.keys().next().value!);

    // Six most recently written distinct files suffice for every sliding two-second window.
    this.recent.delete(file);
    this.recent.set(file, at);
    if (this.recent.size > 6) this.recent.delete(this.recent.keys().next().value!);
    if (this.recent.size === 6 && this.recent.values().next().value! >= at - BURST) {
      this.pending = this.pending.filter((s) => s.at < at - BURST);
      this.beat = undefined;
      return;
    }

    const b = this.beat;
    if (!b || b.file !== file) {
      this.beat = { file, last: mtime, period: 0, count: 1, first: at };
      this.written = [];
    }
    else {
      const delta = mtime - b.last;
      if (b.count === 1 || Math.abs(delta - b.period) > Math.min(500, b.period * 0.1)) {
        if (b.count > 1) {
          b.first = at - delta;
          this.written = this.written.filter((t) => t >= b.first);
        }
        b.period = delta;
        b.count = 2;
      } else b.count++;
      b.last = mtime;
      if (b.count > 20) {
        this.pending = this.pending.filter((s) => s.file !== file || s.at < b.first);
        if (this.written.length) {
          this.ledger.withdrawSaves(this.ref, this.written, this.before);
          this.written = [];
        }
        return;
      }
    }
    if (at < this.last + RATE || this.pending.length >= 128 || (git && gitChanged(git, at))) return;
    this.pending.push({ at, file, git });
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || !this.pending.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try { this.flush(); } catch { this.failed(); }
    }, Math.max(1, this.pending[0].at + HOLD - this.now()));
    this.timer.unref();
  }

  private flush(): void {
    while (this.pending.length && this.pending[0].at + HOLD <= this.now()) {
      const { at, git, file } = this.pending.shift()!;
      if (at < this.last + RATE || (git && gitChanged(git, at))) continue;
      this.ledger.append([{ k: 'f', p: this.ref, at, id: rowId('f', this.ref, at) }]);
      if (this.beat?.file === file && at >= this.beat.first) {
        if (!this.written.length) this.before = this.last;
        this.written.push(at);
      }
      this.last = at;
      this.pending = this.pending.filter((s) => s.at >= at + RATE);
    }
    this.schedule();
  }

  close(): void {
    clearTimeout(this.timer);
    this.pending = [];
  }
}

/** Consult only this worktree's metadata, including when its git directory is outside the folder. */
export function gitChanged(git: string, at: number): boolean {
  return ['HEAD', 'index', 'ORIG_HEAD', 'MERGE_HEAD'].some((name) => {
    const st = fs.lstatSync(path.join(git, name), { throwIfNoEntry: false });
    return st && Math.abs(st.mtimeMs - at) <= 3_000;
  });
}
