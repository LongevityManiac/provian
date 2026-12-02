#!/usr/bin/env node
// The published @provian/agent-sdk carries an npm-shrinkwrap.json, so `npx @provian/agent-sdk` and
// `npm install @provian/agent-sdk` install exactly the dependency tree this repository locked
// (every version and its integrity hash), never whatever a ^-range resolves to that day. npm honors
// a dependency's shrinkwrap; it ignores a dependency's package-lock.json.
//
// The shipped file is derived, byte for byte, from the SDK's own lockfile
// (provian-agent-sdk/package-lock.json, which keeps the SDK's development tree for `npm ci`):
// the same tree with the development-only entries removed. npm installs every entry of a
// dependency's shrinkwrap, development ones included, so they must not ship. The derived copy is
// committed at provian-agent-sdk/release/npm-shrinkwrap.json, so a reviewer reads the exact lock
// that ships; it is laid into the package root only while npm packs it (the SDK's prepack and
// postpack), because a shrinkwrap at the root takes over from package-lock.json for every npm
// command run there.
//
//   node scripts/sdk-shrinkwrap.mjs --check      refuse drift (the default)
//   node scripts/sdk-shrinkwrap.mjs --write      rewrite the committed copy from the lockfile
//   node scripts/sdk-shrinkwrap.mjs --stage      check, then lay the copy into the package root (prepack)
//   node scripts/sdk-shrinkwrap.mjs --unstage    remove the root copy again (postpack)
//   node scripts/sdk-shrinkwrap.mjs --self-test  show every check refusing a violating input
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const SDK = path.join(REPO, 'provian-agent-sdk');
const PACKAGE_JSON = path.join(SDK, 'package.json');
const LOCK = path.join(SDK, 'package-lock.json');
const RELEASE = path.join(SDK, 'release', 'npm-shrinkwrap.json');
const STAGED = path.join(SDK, 'npm-shrinkwrap.json');
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

const rel = (p) => path.relative(REPO, p);
const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b))));

/** The shipped shrinkwrap: the locked tree without the entries only development needs. */
export function deriveShrinkwrap(lock) {
  if (!lock || lock.lockfileVersion !== 3 || typeof lock.packages !== 'object') {
    throw new Error('the SDK lockfile must be lockfileVersion 3 with a "packages" map');
  }
  const packages = {};
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === '') {
      const root = { ...entry };
      delete root.devDependencies;
      packages[key] = root;
    } else if (entry.dev !== true) {
      packages[key] = entry;
    }
  }
  return { name: lock.name, version: lock.version, lockfileVersion: lock.lockfileVersion, requires: lock.requires, packages };
}

export const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** x.y.z exactly, or ^x.y.z. Any other range is refused: unknown is not admitted. */
export function satisfies(version, range) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
    return m ? m.slice(1).map(Number) : null;
  };
  const have = parse(version);
  if (!have) return false;
  if (parse(range)) return version === range;
  if (!range.startsWith('^')) return false;
  const want = parse(range.slice(1));
  if (!want) return false;
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (cmp(have, want) < 0) return false;
  if (want[0] > 0) return have[0] === want[0];
  if (want[1] > 0) return have[0] === 0 && have[1] === want[1];
  return have[0] === 0 && have[1] === 0 && have[2] === want[2];
}

/** Every reason the package, its lockfile and the committed shrinkwrap disagree. Empty = in sync. */
export function problems({ pkg, lock, release }) {
  const out = [];
  const root = lock?.packages?.[''];
  if (!root) return ['the lockfile has no root package entry'];
  if (lock.name !== pkg.name || root.name !== pkg.name) out.push(`the lockfile names ${root.name}, package.json ${pkg.name}`);
  if (lock.version !== pkg.version || root.version !== pkg.version) out.push(`the lockfile is for version ${root.version}, package.json is ${pkg.version}`);
  for (const field of DEP_FIELDS) {
    if (sorted(root[field]) !== sorted(pkg[field])) out.push(`package.json ${field} differ from the lockfile's (run npm install in provian-agent-sdk)`);
  }
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    const locked = lock.packages[`node_modules/${name}`];
    if (!locked) out.push(`${name} is a dependency but is not in the lockfile`);
    else if (!satisfies(locked.version, range)) out.push(`${name} is locked at ${locked.version}, which ${range} does not admit`);
  }
  let derived;
  try { derived = deriveShrinkwrap(lock); } catch (e) { return [...out, e.message]; }
  const entries = Object.entries(derived.packages).filter(([key]) => key !== '');
  if (entries.length === 0) out.push('the shrinkwrap would lock no packages');
  for (const [key, entry] of entries) {
    if (entry.dev === true) out.push(`${key} is development-only but would ship`);
    if (entry.link) continue;
    if (typeof entry.version !== 'string' || typeof entry.resolved !== 'string' || typeof entry.integrity !== 'string') {
      out.push(`${key} has no pinned version, resolved URL and integrity`);
    }
  }
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    if (!derived.packages[`node_modules/${name}`]) out.push(`${name} would not be in the shipped shrinkwrap`);
  }
  if (!(pkg.files ?? []).includes('npm-shrinkwrap.json')) out.push('package.json "files" must list npm-shrinkwrap.json');
  if (!/sdk-shrinkwrap\.mjs --stage/.test(pkg.scripts?.prepack ?? '')) out.push('the prepack script must stage the shrinkwrap (scripts/sdk-shrinkwrap.mjs --stage)');
  if (!/sdk-shrinkwrap\.mjs --unstage/.test(pkg.scripts?.postpack ?? '')) out.push('the postpack script must remove the staged shrinkwrap (scripts/sdk-shrinkwrap.mjs --unstage)');
  if (release === null) out.push(`${rel(RELEASE)} is missing (run: node scripts/sdk-shrinkwrap.mjs --write)`);
  else if (release !== serialize(derived)) out.push(`${rel(RELEASE)} is not the shrinkwrap the lockfile derives (run: node scripts/sdk-shrinkwrap.mjs --write)`);
  return out;
}

function load() {
  return {
    pkg: JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')),
    lock: JSON.parse(readFileSync(LOCK, 'utf8')),
    release: existsSync(RELEASE) ? readFileSync(RELEASE, 'utf8') : null,
  };
}

function check({ allowStaged }) {
  const state = load();
  const found = problems(state);
  if (!allowStaged && existsSync(STAGED)) {
    found.push(`${rel(STAGED)} is present outside a pack: npm would use it instead of package-lock.json (run: node scripts/sdk-shrinkwrap.mjs --unstage)`);
  }
  if (found.length) {
    for (const p of found) console.error(`sdk-shrinkwrap: ${p}`);
    process.exit(1);
  }
  const count = Object.keys(deriveShrinkwrap(state.lock).packages).length - 1;
  console.log(`sdk-shrinkwrap: ok (${count} locked packages ship with @provian/agent-sdk ${state.pkg.version})`);
}

function selfTest() {
  const base = load();
  base.release = serialize(deriveShrinkwrap(base.lock));
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const firstDep = Object.keys(base.pkg.dependencies)[0];
  const caretDep = Object.entries(base.pkg.dependencies).find(([, r]) => r.startsWith('^'))?.[0];
  const firstLocked = Object.keys(base.lock.packages).find((k) => k && base.lock.packages[k].dev !== true && !base.lock.packages[k].link);
  const cases = [
    ['a dependency range package.json changed without the lockfile', (s) => { s.pkg.dependencies[firstDep] = '9.9.9'; }],
    ['a dependency the lockfile does not hold', (s) => { s.pkg.dependencies['left-pad-not-locked'] = '1.0.0'; s.lock.packages[''].dependencies['left-pad-not-locked'] = '1.0.0'; }],
    ['a locked version its range does not admit', (s) => { s.lock.packages[`node_modules/${caretDep}`].version = '0.0.1'; }],
    ['a locked package without an integrity hash', (s) => { delete s.lock.packages[firstLocked].integrity; s.release = serialize(deriveShrinkwrap(s.lock)); }],
    ['a committed shrinkwrap edited by hand', (s) => { s.release = s.release.replace(/"version": "\d+\.\d+\.\d+"/, '"version": "0.0.0"'); }],
    ['no committed shrinkwrap', (s) => { s.release = null; }],
    ['package.json files without npm-shrinkwrap.json', (s) => { s.pkg.files = s.pkg.files.filter((f) => f !== 'npm-shrinkwrap.json'); }],
    ['a prepack that does not stage it', (s) => { s.pkg.scripts.prepack = 'npm run build'; }],
    ['a lockfile for another version', (s) => { s.lock.packages[''].version = '0.0.0'; }],
  ];
  if (problems(base).length) {
    console.error('sdk-shrinkwrap self-test: the clean tree must pass first:', problems(base));
    process.exit(1);
  }
  let failed = 0;
  for (const [label, mutate] of cases) {
    const s = clone(base);
    mutate(s);
    if (problems(s).length === 0) { console.error(`sdk-shrinkwrap self-test: NOT refused: ${label}`); failed += 1; }
  }
  const devShipped = deriveShrinkwrap({ ...clone(base.lock), packages: { ...clone(base.lock).packages, 'node_modules/only-for-dev': { version: '1.0.0', resolved: 'x', integrity: 'y', dev: true } } });
  if (devShipped.packages['node_modules/only-for-dev']) { console.error('sdk-shrinkwrap self-test: a development-only entry would ship'); failed += 1; }
  const ranges = [['1.2.3', '1.2.3', true], ['1.2.4', '1.2.3', false], ['1.9.0', '^1.2.3', true], ['2.0.0', '^1.2.3', false], ['1.2.2', '^1.2.3', false], ['0.3.9', '^0.3.1', true], ['0.4.0', '^0.3.1', false], ['1.2.3', '>=1.0.0', false], ['1.2.3', '*', false]];
  for (const [v, r, want] of ranges) if (satisfies(v, r) !== want) { console.error(`sdk-shrinkwrap self-test: satisfies(${v}, ${r}) should be ${want}`); failed += 1; }
  if (failed) process.exit(1);
  console.log(`sdk-shrinkwrap self-test: ok (${cases.length + 1 + ranges.length} violating inputs refused or ranges decided)`);
}

const mode = process.argv[2] ?? '--check';
if (mode === '--self-test') selfTest();
else if (mode === '--check') check({ allowStaged: false });
else if (mode === '--write') {
  const { lock } = load();
  mkdirSync(path.dirname(RELEASE), { recursive: true });
  writeFileSync(RELEASE, serialize(deriveShrinkwrap(lock)));
  console.log(`sdk-shrinkwrap: wrote ${rel(RELEASE)}`);
} else if (mode === '--stage') {
  check({ allowStaged: true });
  copyFileSync(RELEASE, STAGED);
  console.log(`sdk-shrinkwrap: staged ${rel(STAGED)} for the pack`);
} else if (mode === '--unstage') {
  rmSync(STAGED, { force: true });
} else {
  console.error(`sdk-shrinkwrap: unknown mode ${mode}`);
  process.exit(2);
}
