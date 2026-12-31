/**
 * A commit made on this computer, counted for the project it touched: files, lines added and lines
 * removed. The git hook (or the observer, for a repository it watches) calls this once per commit, with a
 * commit git itself shows was just made here. File names are used to find the project and are not kept.
 */
import path from 'path';
import { execFileSync } from '../quiet-child';
import { ActivityLedger, rowId, type NewRow } from './activity-ledger';
import { recorderConfigured, recorderDir } from './home';
import { ProjectStore } from './projects';

export interface FileChange { readonly file: string; readonly added: number; readonly removed: number }

/** `git … --numstat -z`: `added TAB removed TAB path NUL`, or for a rename an empty path and then both names. */
export function parseNumstat(text: string): FileChange[] {
  const parts = text.split('\0');
  const out: FileChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^\n*(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]);
    if (!m) continue;
    let file = m[3];
    if (file === '') { file = parts[i + 2] ?? ''; i += 2; }
    // A binary file has no line counts.
    out.push({ file, added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) });
  }
  return out;
}

/** Returns the projects the commit touched. A commit already counted is not counted again. */
export function recordCommit(repoRoot: string, sha: string, opts: { dir?: string; now?: () => number } = {}): string[] {
  const dir = opts.dir ?? recorderDir();
  if (!recorderConfigured(dir) || !/^[0-9a-f]{40,64}$/.test(sha)) return [];
  const changes = parseNumstat(execFileSync('git', ['-C', repoRoot, 'show', '--numstat', '-z', '--format=', sha], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const projects = new ProjectStore(dir);
  // A repository can hold more than one project: each gets its own files.
  const byProject = new Map<string, { f: number; a: number; r: number }>();
  for (const c of changes.length ? changes : [{ file: '', added: 0, removed: 0 }]) {
    const ref = projects.match(path.join(repoRoot, path.dirname(c.file))) ?? '';
    const t = byProject.get(ref) ?? { f: 0, a: 0, r: 0 };
    if (c.file) { t.f++; t.a += c.added; t.r += c.removed; }
    byProject.set(ref, t);
  }
  const at = (opts.now ?? Date.now)();
  const rows: NewRow[] = [...byProject].map(([p, t]) => ({ k: 'c', id: rowId('c', sha, p), at, ...(p ? { p } : {}), ...t }));
  new ActivityLedger(dir, opts.now).append(rows);
  return [...byProject.keys()].filter((ref) => ref !== '');
}
