import fs from 'fs';
import path from 'path';

const skipped = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', '__pycache__', 'venv',
  'pods', 'deriveddata', 'bower_components', 'cache', 'obj', 'generated', 'tmp', 'temp',
]);
const noise = /(?:~|\.lock(?:b)?|\.log(?:\.\d+)?|\.tmp|\.temp|\.sw[a-z]|\.map|\.tsbuildinfo|\.py[co]|\.o|\.class|\.bak|\.part)$|\.min\.|^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|#.*#)$/i;

/** Cheap enough to run for every native notification, before looking at the file system. */
export function skipName(name: string): boolean {
  return !name || name.startsWith('.') || skipped.has(name.toLowerCase()) || noise.test(name);
}

/** A single component. Only the most recent star needs to be retried. */
function matches(pattern: string, name: string): boolean {
  let p = 0, n = 0, star = -1, retry = 0;
  while (n < name.length) {
    if (pattern[p] === '*') { star = ++p; retry = n; }
    else if (pattern[p] === '?' || pattern[p] === name[n]) { p++; n++; }
    else if (star >= 0) { p = star; n = ++retry; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

interface Rule { parts: string[]; basename: boolean; directory: boolean; negate: boolean }

function ruleOf(line: string): Rule[] {
  let body = line.trimEnd();
  if (!body || body.startsWith('#')) return [];
  const negate = body.startsWith('!');
  if (negate) body = body.slice(1);
  const directory = body.endsWith('/');
  if (directory) body = body.slice(0, -1);
  const basename = !body.includes('/');
  const parts = body.replace(/^\//, '').replace(/^\\([#!])/, '$1').split('/');
  return [{ parts, basename, directory, negate }];
}

/** Double star between slashes can consume zero or more folders. A final slash-star-star
 * matches what's inside a folder, never the folder itself. No backtracking regex on repo input. */
function applies(r: Rule, names: string[], offset: number): boolean {
  if (r.basename) return matches(r.parts[0], names[names.length - 1]);
  let positions = [offset];
  for (const [i, pattern] of r.parts.entries()) {
    if (!positions.length) return false;
    if (pattern === '**') {
      if (i === r.parts.length - 1) return positions[0] < names.length;
      positions = Array.from({ length: names.length - positions[0] + 1 }, (_, j) => positions[0] + j);
    } else {
      positions = positions.filter((j) => j < names.length && matches(pattern, names[j])).map((j) => j + 1);
    }
  }
  return positions.includes(names.length);
}

export function smallFile(file: string, limit: number): string | undefined {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return undefined;
  if (st.size > limit) throw new Error('metadata file too large');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(st.size);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } finally { fs.closeSync(fd); }
}

export class SaveIgnore {
  private readonly cache = new Map<string, Rule[]>();
  private cachedRules = 0;

  clear(): void { this.cache.clear(); this.cachedRules = 0; }

  /** Called for each component in order. Nothing can be re-included below an excluded parent. */
  ignored(root: string, names: string[], directory: boolean): boolean {
    let folder = root, excluded = false;
    for (let i = 0; i < names.length; i++) {
      let rules = this.cache.get(folder);
      if (!rules) {
        const text = smallFile(path.join(folder, '.gitignore'), 128 * 1024);
        rules = text ? text.split(/\r?\n/).flatMap(ruleOf) : [];
        if (rules.length > 4096 || rules.some((r) => r.parts.length > 128)) throw new Error('too many ignore rules');
        if (this.cache.size >= 256 || this.cachedRules + rules.length > 8192) this.clear();
        this.cachedRules += rules.length;
        this.cache.set(folder, rules);
      }
      for (const r of rules) {
        if ((!r.directory || directory) && applies(r, names, i)) excluded = !r.negate;
      }
      folder = path.join(folder, names[i]);
    }
    return excluded;
  }
}
