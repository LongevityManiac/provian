/**
 * require-origin-master.sh: every deploy script runs it first, and it refuses a HEAD that lacks a
 * commit on origin/master, naming the missing commits.
 *
 * RED controls (in-suite): a clone that has not pulled a commit another clone pushed is refused
 * with that commit named; an unreachable origin is refused. GREEN: a clone level with origin, or
 * ahead of it, passes. A last test binds every deploy script to the guard.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const GUARD = join(here, 'require-origin-master.sh');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();

function commit(cwd, file, subject) {
  writeFileSync(join(cwd, file), subject);
  git(cwd, 'add', file);
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', subject);
}

function runGuard(clone) {
  const r = spawnSync('bash', [join(clone, 'scripts', 'require-origin-master.sh')], { cwd: clone, encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr };
}

let origin, a, b;
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'require-origin-master-'));
  origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'master', origin);
  a = join(root, 'a');
  b = join(root, 'b');
  git(root, 'clone', '-q', origin, a);
  git(a, 'checkout', '-q', '-b', 'master');
  mkdirSync(join(a, 'scripts'));
  copyFileSync(GUARD, join(a, 'scripts', 'require-origin-master.sh'));
  commit(a, 'one.txt', 'first commit');
  git(a, 'push', '-q', 'origin', 'master');
  git(root, 'clone', '-q', origin, b);
});

describe('require-origin-master.sh', () => {
  it('passes when HEAD is level with origin/master', () => {
    expect(runGuard(a)).toMatchObject({ status: 0 });
  });

  it('RED: refuses a HEAD missing commits another clone landed, naming each one', () => {
    commit(b, 'two.txt', 'slow-request job-overlap counter');
    commit(b, 'three.txt', 'latency warning text');
    git(b, 'push', '-q', 'origin', 'master');
    commit(a, 'mine.txt', 'my unpushed work');
    const r = runGuard(a);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is missing 2 commit(s) on origin/master');
    expect(r.stderr).toContain('slow-request job-overlap counter');
    expect(r.stderr).toContain('latency warning text');
    expect(r.stderr).not.toContain('my unpushed work');
  });

  it('passes once the clone has rebased onto origin/master, even ahead of it', () => {
    commit(b, 'two.txt', 'landed elsewhere');
    git(b, 'push', '-q', 'origin', 'master');
    commit(a, 'mine.txt', 'my work');
    git(a, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'pull', '-q', '--rebase', 'origin', 'master');
    expect(runGuard(a)).toMatchObject({ status: 0 });
  });

  it('RED: refuses when origin cannot be fetched', () => {
    git(a, 'remote', 'set-url', 'origin', join(dirname(origin), 'missing.git'));
    const r = runGuard(a);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not fetch origin/master');
  });
});

describe('every deploy script runs the guard first', () => {
  const scripts = [
    'provian-backend/deploy-env.sh',
    'provian-backend/deploy-firestore-indexes.js',
    'provian-backend/scripts/deploy-api-gated.ts',
    'provian-facilitator/scripts/deploy-fee-settler.mjs',
    'provian-website/scripts/deploy-site.sh',
    'provian-website/scripts/publish-android-apk.sh',
    'web-app/scripts/deploy-web-app.sh',
  ];
  it.each(scripts)('%s', (file) => {
    expect(readFileSync(join(repoRoot, file), 'utf8')).toContain('require-origin-master.sh');
  });
  it('the list is not empty', () => {
    expect(scripts.length).toBeGreaterThan(0);
  });
});
