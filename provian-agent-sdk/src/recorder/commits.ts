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

/** A commit's hook runs behind the commit, so the next command can overtake it. */
const JUST_MADE_MS = 2 * 60_000;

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

const git = (repoRoot: string, ...args: string[]): string => execFileSync('git', ['-C', repoRoot, ...args], {
  encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
});

/** What the working copy's own log of HEAD says of a commit: the one it replaced, and whether another has replaced it since. */
function amendsOf(repoRoot: string, sha: string): { replaced: string | null; gone: boolean } {
  let log: string[][] = [];
  try { log = git(repoRoot, 'reflog', 'show', '--format=%H%x00%gs', '-n', '50', 'HEAD').split('\n').map((l) => l.split('\0')); } catch { /* no log kept here */ }
  const isAmend = (n: number): boolean => log[n]?.[1]?.startsWith('commit (amend)') === true;
  const n = log.findIndex(([h]) => h === sha);
  return { replaced: n >= 0 && isAmend(n) ? log[n + 1]?.[0] || null : null, gone: n > 0 && isAmend(n - 1) };
}

/**
 * Count a commit. Returns the projects it touched. A commit already counted is not counted again.
 *
 * An amended commit takes the place of the one it replaced. When that one was never counted (it is from
 * before the recorder), only what the amend changed is. A merge brings in lines that were written in other
 * commits, so it counts as a commit with no lines.
 */
export function recordCommit(repoRoot: string, sha: string, opts: { dir?: string; now?: () => number } = {}): string[] {
  const dir = opts.dir ?? recorderDir();
  if (!recorderConfigured(dir) || !/^[0-9a-f]{40,64}$/.test(sha)) return [];
  const now = opts.now ?? Date.now;
  const [parents, ...rest] = git(repoRoot, 'show', '--numstat', '-z', '--format=%P%x00', sha).split('\0');
  let changes = parents.includes(' ') ? [] : parseNumstat(rest.join('\0'));
  const projects = new ProjectStore(dir), ledger = new ActivityLedger(dir, now);
  const { replaced, gone } = amendsOf(repoRoot, sha);
  if (replaced) {
    const refs = ['', ...projects.list().map((p) => p.ref)];
    const ids = new Set(refs.map((p) => rowId('c', replaced, p)));
    const madeAt = Number(git(repoRoot, 'show', '-s', '--format=%ct', replaced)) * 1000;
    // One made moments ago may still be on its way here from its own hook, which then finds it gone.
    if (!ledger.withdrawCommit((id) => ids.has(id), madeAt) && now() - madeAt > JUST_MADE_MS) {
      changes = parseNumstat(git(repoRoot, 'diff', '--numstat', '-z', replaced, sha));
    }
  }
  // A repository can hold more than one project: each gets its own files.
  const byProject = new Map<string, { f: number; a: number; r: number }>();
  for (const c of changes.length ? changes : [{ file: '', added: 0, removed: 0 }]) {
    const ref = projects.match(path.join(repoRoot, path.dirname(c.file))) ?? '';
    const t = byProject.get(ref) ?? { f: 0, a: 0, r: 0 };
    if (c.file) { t.f++; t.a += c.added; t.r += c.removed; }
    byProject.set(ref, t);
  }
  const at = now();
  // Amended again before it was counted: the commit that took its place counts.
  if (!gone) ledger.append([...byProject].map(([p, t]): NewRow => ({ k: 'c', id: rowId('c', sha, p), at, ...(p ? { p } : {}), ...t })));
  return [...byProject.keys()].filter((ref) => ref !== '');
}
