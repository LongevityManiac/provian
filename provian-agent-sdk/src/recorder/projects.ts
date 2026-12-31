/**
 * Projects: which folder or repository belongs to which project, kept for good.
 *
 * `projects.jsonl` is append-only: every change is a new line and nothing is ever rewritten, dropped
 * or aged out. The state is what the lines add up to. It is a plain local file keyed by plain paths,
 * so replacing this computer's device credentials never loses a link. Names and paths stay here, except
 * that a project's name goes to the apps the person gave that project to.
 *
 * A folder covers everything below it. When it is in a git repository it also covers the same place in
 * every other worktree of that repository, wherever the worktree sits, unless that worktree has a project
 * of its own. The most specific folder wins. Work is
 * stamped with its project when it is recorded, so moving a folder later never moves its history.
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { appendLines } from './home';

export const PROJECT_REF_RE = /^prj_[0-9a-f]{32}$/;
const MAX_NAME = 120;

/** Where a folder sits in a git repository: the directory all its worktrees share, and the path inside. */
export interface RepoPlace { readonly common: string; readonly rel: string }
/** A folder's place, and the top of the worktree it is in. */
interface FoundPlace extends RepoPlace { readonly top: string }

type ProjectLine =
  | { op: 'project'; at: number; ref: string; name: string }
  | { op: 'folder'; at: number; ref: string; path: string; common?: string; rel?: string }
  | { op: 'share'; at: number; ref: string; app: string };

export interface ProjectFolder { readonly path: string; readonly ref: string; readonly since_ms: number; readonly repo: RepoPlace | null }
export interface Project {
  readonly ref: string;
  readonly name: string;
  readonly folders: readonly ProjectFolder[];
  /** The apps this project is reported to, and since when. */
  readonly apps: Readonly<Record<string, number>>;
}

export class RecorderInputError extends Error {
  constructor(message: string, readonly code = 'RECORDER_INPUT') { super(message); this.name = 'RecorderInputError'; }
}

function realOr(p: string): string { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } }

/** True when `child` is `parent` or below it. */
function within(child: string, parent: string): boolean {
  if (child === parent || parent === '') return true;
  return child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/** Read from the files alone: git is never started. A worktree's `.git` is a file naming its git directory. */
export function repoPlaceOf(folder: string): FoundPlace | null {
  let top = folder;
  for (;;) {
    const dotGit = path.join(top, '.git');
    let st: fs.Stats | null = null;
    try { st = fs.statSync(dotGit); } catch { st = null; }
    if (st) {
      let gitDir = dotGit;
      try {
        if (st.isFile()) {
          const named = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
          if (!named) return null;
          gitDir = path.resolve(top, named);
          try { gitDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* a submodule: its own git directory */ }
        }
      } catch { return null; }
      return { common: realOr(gitDir), rel: path.relative(top, folder), top };
    }
    const up = path.dirname(top);
    if (up === top) return null;
    top = up;
  }
}

const newRef = (): string => `prj_${randomBytes(16).toString('hex')}`;
function nameOf(text: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!clean || clean.length > MAX_NAME) throw new RecorderInputError(`A project name is 1 to ${MAX_NAME} characters`);
  return clean;
}

export class ProjectStore {
  private readonly file: string;
  private stamp = '';
  private byRef = new Map<string, { ref: string; name: string; apps: Record<string, number> }>();
  private folders: ProjectFolder[] = [];
  /** Folder to project, for the folders work was seen in (cleared when the projects change). */
  private readonly matched = new Map<string, { ref: string | null; at: number }>();

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {
    this.file = path.join(dir, 'projects.jsonl');
  }

  private load(): void {
    let stamp = '';
    try { const st = fs.statSync(this.file); stamp = `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { /* none yet */ }
    if (stamp === this.stamp) return;
    this.stamp = stamp; this.byRef = new Map(); this.folders = []; this.matched.clear();
    if (!stamp) return;
    for (const text of fs.readFileSync(this.file, 'utf8').split('\n')) {
      let l: ProjectLine;
      try { l = JSON.parse(text) as ProjectLine; } catch { continue; }
      if (l.op === 'project') this.byRef.set(l.ref, { ref: l.ref, name: l.name, apps: this.byRef.get(l.ref)?.apps ?? {} });
      else if (l.op === 'folder') {
        this.folders = this.folders.filter((f) => f.path !== l.path);
        this.folders.push({ path: l.path, ref: l.ref, since_ms: l.at, repo: l.common !== undefined ? { common: l.common, rel: l.rel ?? '' } : null });
      } else if (l.op === 'share') { const p = this.byRef.get(l.ref); if (p) p.apps[l.app] ??= l.at; }
    }
  }

  private append(lines: readonly ProjectLine[]): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendLines(this.file, lines.map((l) => JSON.stringify(l)));
  }

  list(): Project[] {
    this.load();
    return [...this.byRef.values()].map((p) => ({ ...p, folders: this.folders.filter((f) => f.ref === p.ref) }));
  }

  /** A project by its ref or its exact name. */
  find(refOrName: string): Project | null {
    return this.list().find((p) => p.ref === refOrName || p.name === refOrName) ?? null;
  }

  private folderOf(folder: string): { path: string; repo: RepoPlace | null } {
    const real = realOr(folder);
    if (!fs.existsSync(real) || !fs.statSync(real).isDirectory()) throw new RecorderInputError(`${folder} is not a folder on this computer`);
    return { path: real, repo: repoPlaceOf(real) };
  }

  /** Give a folder to a project (made when the name is new) and the project to these apps. */
  add(folder: string, name: string, apps: readonly string[] = []): Project {
    const clean = nameOf(name);
    const place = this.folderOf(folder);
    const existing = this.find(clean);
    const held = this.folders.find((f) => f.path === place.path);
    if (held && held.ref !== existing?.ref) {
      throw new RecorderInputError(`${place.path} already belongs to "${this.byRef.get(held.ref)?.name ?? held.ref}". To change that, run: recorder project move`, 'FOLDER_HAS_PROJECT');
    }
    const at = this.now();
    const ref = existing?.ref ?? newRef();
    this.append([
      ...(existing ? [] : [{ op: 'project' as const, at, ref, name: clean }]),
      ...(held ? [] : [folderLine(at, ref, place)]),
      ...apps.filter((app) => existing?.apps[app] === undefined).map((app) => ({ op: 'share' as const, at, ref, app })),
    ]);
    return this.find(ref)!;
  }

  /**
   * From now on this folder's work belongs to another project. Earlier work stays where it was recorded.
   * A new name makes a new project, which goes to the apps `appsForNew` names.
   */
  move(folder: string, toRefOrName: string, appsForNew: () => readonly string[] = () => []): Project {
    const place = this.folderOf(folder);
    const to = this.find(toRefOrName);
    if (!to && PROJECT_REF_RE.test(toRefOrName)) throw new RecorderInputError(`There is no project "${toRefOrName}"`, 'PROJECT_NOT_FOUND');
    if (!to) {
      const at = this.now(), ref = newRef(), name = nameOf(toRefOrName);
      const shares = appsForNew().map((app) => ({ op: 'share' as const, at, ref, app }));
      this.append([{ op: 'project', at, ref, name }, folderLine(at, ref, place), ...shares]);
      return this.find(ref)!;
    }
    this.append([folderLine(this.now(), to.ref, place)]);
    return this.find(to.ref)!;
  }

  share(refs: readonly string[], app: string): void {
    const at = this.now();
    this.append(refs.map((ref) => ({ op: 'share' as const, at, ref, app })));
  }

  /** The project work in this folder belongs to, or null. */
  match(folder: string | null): string | null {
    if (!folder) return null;
    this.load();
    if (!this.folders.length) return null;
    const hit = this.matched.get(folder);
    if (hit && this.now() - hit.at < 10 * 60_000) return hit.ref;
    const ref = this.resolve(folder);
    if (this.matched.size > 2_000) this.matched.clear();
    this.matched.set(folder, { ref, at: this.now() });
    return ref;
  }

  private resolve(folder: string): string | null {
    const real = realOr(folder);
    const repo = repoPlaceOf(real);
    const longest = <T>(list: readonly T[], len: (f: T) => number): T | undefined => [...list].sort((a, b) => len(b) - len(a))[0];
    const containing = longest(this.folders.filter((f) => within(real, f.path)), (f) => f.path.length);
    if (!repo || (containing && within(containing.path, repo.top))) return containing?.ref ?? null;
    // Nothing here was given a project itself. The same place in another worktree is a closer match than a
    // folder that merely contains this one: the repository's main folder first. Between other worktrees
    // that belong to different projects there is no telling, so none is picked.
    const same = this.folders.filter((f) => f.repo?.common === repo.common && within(repo.rel, f.repo.rel));
    const depth = Math.max(...same.map((f) => f.repo!.rel.length));
    const closest = same.filter((f) => f.repo!.rel.length === depth);
    const main = closest.find((f) => f.path === path.join(path.dirname(repo.common), f.repo!.rel));
    const one = main ?? (new Set(closest.map((f) => f.ref)).size === 1 ? closest[0] : undefined);
    return (one ?? containing)?.ref ?? null;
  }
}

function folderLine(at: number, ref: string, place: { path: string; repo: RepoPlace | null }): ProjectLine {
  return { op: 'folder', at, ref, path: place.path, ...(place.repo ? { common: place.repo.common, rel: place.repo.rel } : {}) };
}
