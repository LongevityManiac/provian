import fs from 'fs';
import path from 'path';
import type { ProjectFolder, ProjectStore } from './projects';
import { smallFile } from './save-ignore';

export interface SaveRoot { folder: string; git?: string; ref: string; stamp: string }

function* trees(f: ProjectFolder): Generator<{ top: string; git: string }> {
  const common = f.repo!.common;
  if (path.basename(common) === '.git') yield { top: path.dirname(common), git: common };
  const worktrees = path.join(common, 'worktrees');
  if (!fs.lstatSync(worktrees, { throwIfNoEntry: false })?.isDirectory()) return;
  const dir = fs.opendirSync(worktrees);
  try {
    let entry: fs.Dirent | null, count = 0;
    while ((entry = dir.readSync())) {
      if (++count > 4_000) throw new Error('too many worktrees');
      if (!entry.isDirectory()) continue;
      const git = path.join(worktrees, entry.name);
      const pointer = smallFile(path.join(git, 'gitdir'), 8192)?.trim();
      if (!pointer || path.basename(pointer) !== '.git') continue;
      const dot = path.resolve(git, pointer), top = path.dirname(dot);
      if (!fs.lstatSync(top, { throwIfNoEntry: false })?.isDirectory()) continue;
      // A stale registration must never turn an unrelated folder into a watched project.
      const back = /^gitdir:\s*(.+?)\s*$/.exec(smallFile(dot, 8192) ?? '')?.[1];
      if (back && path.resolve(top, back) === git) yield { top, git };
    }
  } finally { dir.closeSync(); }
}

/** Use the store's closest-folder rule for conflicts, including explicitly assigned worktrees. */
export function saveRoots(store: ProjectStore, folders: readonly ProjectFolder[]): SaveRoot[] {
  const roots = new Map<string, SaveRoot>();
  function add(folder: string, ref: string, git?: string): void {
    const st = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!st?.isDirectory() || fs.realpathSync.native(folder) !== folder) return;
    if (store.match(folder) !== ref) return;
    roots.set(folder, { folder, ref, git, stamp: `${st.dev}:${st.ino}` });
    if (roots.size > 4_000) throw new Error('too many folders');
  }
  for (const f of folders) {
    if (f.repo) for (const { top, git } of trees(f)) add(path.join(top, f.repo.rel), f.ref, git);
    if (!roots.has(f.path)) add(f.path, f.ref, f.repo?.common);
  }
  return [...roots.values()];
}
