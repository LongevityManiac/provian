/**
 * The global hooks directory never changes how a repo's own git hooks run.
 *
 * Real git, real commits and a real push, in an isolated global config
 * (GIT_CONFIG_GLOBAL in a temp dir, system config off, HOME in the temp dir), so
 * nothing here reads or writes the machine's own git settings.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DISPATCH_MARKER,
  GIT_HOOK_NAMES,
  HOOK_END_MARKER,
  HOOK_START_MARKER,
  composePostCommit,
  healGlobalHook,
  installGlobal,
  KEPT_HOOKS_SUBDIR,
  withoutProvianSection,
  uninstallGlobal,
  type GitConfigIO,
} from './hook-install';

const hasGit = spawnSync('git', ['--version']).status === 0;

let tmp: string;
let env: NodeJS.ProcessEnv;
let repo: string;
let target: string;
let prevFile: string;
let captureLog: string;

function git(args: string[], opts: { cwd?: string; input?: string } = {}): { status: number; out: string; err: string } {
  const r = spawnSync('git', args, { cwd: opts.cwd ?? repo, env, encoding: 'utf-8', input: opts.input });
  return { status: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function realScopedGit(): GitConfigIO {
  return {
    get: (scope, key) => {
      if (scope === 'system') return null; // GIT_CONFIG_NOSYSTEM
      const r = git(['config', `--${scope}`, key], { cwd: tmp });
      return r.status === 0 && r.out.trim() ? r.out.trim() : null;
    },
    set: (scope, key, value) => { git(['config', `--${scope}`, key, value], { cwd: tmp }); },
    unset: (scope, key) => { git(['config', `--${scope}`, '--unset', key], { cwd: tmp }); },
    repoRoot: () => repo,
  };
}

function hook(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function commit(msg: string): { status: number; out: string; err: string } {
  fs.appendFileSync(path.join(repo, 'f.txt'), `${msg}\n`);
  git(['add', 'f.txt']);
  return git(['commit', '-q', '-m', msg]);
}

function commitCount(): number {
  const r = git(['rev-list', '--count', 'HEAD']);
  return r.status === 0 ? Number(r.out.trim()) : 0;
}

const SECTION = () => `${HOOK_START_MARKER}\necho captured >> '${captureLog}'\n${HOOK_END_MARKER}`;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-dispatch-')));
  env = {
    PATH: process.env.PATH,
    HOME: tmp,
    GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    TMPDIR: tmp,
  };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL as string, '');
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
  target = path.join(tmp, 'provian-hooks');
  prevFile = path.join(tmp, '.prev-hooks-path');
  captureLog = path.join(tmp, 'capture.log');
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function install(): ReturnType<typeof installGlobal> {
  return installGlobal({ git: realScopedGit(), section: SECTION(), targetDir: target, prevFile });
}

describe.skipIf(!hasGit)('global hooks dispatcher — a repo\'s own hooks run exactly as without Provian', { timeout: 60_000 }, () => {
  it('writes a dispatcher for every hook name git looks up', () => {
    install();
    for (const name of GIT_HOOK_NAMES) {
      expect(fs.readFileSync(path.join(target, name), 'utf-8')).toContain(DISPATCH_MARKER);
    }
    expect(git(['config', '--global', 'core.hooksPath'], { cwd: tmp }).out.trim()).toBe(target);
  });

  it('a failing repo pre-commit still blocks the commit', () => {
    expect(commit('first').status).toBe(0);
    hook(path.join(repo, '.git', 'hooks', 'pre-commit'), 'echo refused >&2\nexit 1');
    install();
    const r = commit('second');
    expect(r.status).not.toBe(0);
    expect(r.err).toContain('refused');
    expect(commitCount()).toBe(1);
  });

  it('RED CONTROL: with only a post-commit in the global dir (the old install), the failing pre-commit is silently skipped', () => {
    expect(commit('first').status).toBe(0);
    hook(path.join(repo, '.git', 'hooks', 'pre-commit'), 'exit 1');
    install();
    for (const name of GIT_HOOK_NAMES) if (name !== 'post-commit') fs.unlinkSync(path.join(target, name));
    expect(commit('second').status).toBe(0);
    expect(commitCount()).toBe(2);
  });

  it('commit-msg runs with its argument and can rewrite the message; post-commit captures once and runs the repo hook', () => {
    hook(path.join(repo, '.git', 'hooks', 'commit-msg'), 'echo "Signed-off-by: hook" >> "$1"');
    hook(path.join(repo, '.git', 'hooks', 'post-commit'), `echo repo-post-commit >> '${path.join(tmp, 'repo-post.log')}'`);
    install();
    expect(commit('hello').status).toBe(0);
    expect(git(['log', '-1', '--format=%B']).out).toContain('Signed-off-by: hook');
    expect(fs.readFileSync(captureLog, 'utf-8')).toBe('captured\n');
    expect(fs.readFileSync(path.join(tmp, 'repo-post.log'), 'utf-8')).toBe('repo-post-commit\n');
  });

  it('pre-push receives its arguments and standard input, and a failure blocks the push', () => {
    const remote = path.join(tmp, 'remote.git');
    git(['init', '-q', '--bare', remote], { cwd: tmp });
    git(['remote', 'add', 'origin', remote]);
    expect(commit('one').status).toBe(0);
    const seen = path.join(tmp, 'pre-push.seen');
    hook(path.join(repo, '.git', 'hooks', 'pre-push'), `echo "args:$1 $2" > '${seen}'\ncat >> '${seen}'\n[ -f '${path.join(tmp, 'deny')}' ] && exit 1\nexit 0`);
    install();
    expect(git(['push', '-q', 'origin', 'main']).status).toBe(0);
    const head = git(['rev-parse', 'HEAD']).out.trim();
    const got = fs.readFileSync(seen, 'utf-8');
    expect(got).toContain(`args:origin ${remote}`);
    expect(got).toContain(`refs/heads/main ${head} refs/heads/main`);

    fs.writeFileSync(path.join(tmp, 'deny'), '');
    expect(commit('two').status).toBe(0);
    expect(git(['push', '-q', 'origin', 'main']).status).not.toBe(0);
  });

  it('a hook in a linked worktree resolves to the repo\'s shared hooks directory', () => {
    expect(commit('first').status).toBe(0);
    hook(path.join(repo, '.git', 'hooks', 'pre-commit'), 'exit 1');
    install();
    const wt = path.join(tmp, 'wt');
    expect(git(['worktree', 'add', '-q', '-b', 'side', wt]).status).toBe(0);
    fs.appendFileSync(path.join(wt, 'f.txt'), 'x\n');
    git(['add', 'f.txt'], { cwd: wt });
    expect(git(['commit', '-q', '-m', 'wt'], { cwd: wt }).status).not.toBe(0);
  });

  it('a prior global hooksPath still runs (and the repo\'s .git/hooks stays as unused as before)', () => {
    const prior = path.join(tmp, 'prior-hooks');
    hook(path.join(prior, 'pre-commit'), `echo prior >> '${path.join(tmp, 'prior.log')}'`);
    hook(path.join(repo, '.git', 'hooks', 'pre-commit'), 'exit 1');
    git(['config', '--global', 'core.hooksPath', prior], { cwd: tmp });
    // Before Provian: the prior path runs, the repo's .git/hooks does not.
    expect(commit('before').status).toBe(0);
    install();
    expect(commit('after').status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'prior.log'), 'utf-8')).toBe('prior\nprior\n');
    expect(fs.readFileSync(captureLog, 'utf-8')).toBe('captured\n');
    expect(fs.readFileSync(prevFile, 'utf-8')).toBe(prior);
  });

  it('uninstall restores the prior global value, or unsets when there was none', () => {
    const prior = path.join(tmp, 'prior-hooks');
    fs.mkdirSync(prior);
    git(['config', '--global', 'core.hooksPath', prior], { cwd: tmp });
    install();
    install(); // a reinstall keeps the remembered prior value, not our own path
    const res = uninstallGlobal({ git: realScopedGit(), targetDir: target, prevFile });
    expect(res.restored).toBe(prior);
    expect(git(['config', '--global', 'core.hooksPath'], { cwd: tmp }).out.trim()).toBe(prior);
    expect(fs.existsSync(path.join(target, 'pre-commit'))).toBe(false);

    git(['config', '--global', '--unset', 'core.hooksPath'], { cwd: tmp });
    install();
    const res2 = uninstallGlobal({ git: realScopedGit(), targetDir: target, prevFile });
    expect(res2.unset).toBe(true);
    expect(git(['config', '--global', 'core.hooksPath'], { cwd: tmp }).status).not.toBe(0);
  });

  it('an older install (lone post-commit + copied prior hooks) is migrated at observer start without running anything twice', () => {
    const prior = path.join(tmp, 'prior-hooks');
    hook(path.join(prior, 'pre-commit'), `echo prior >> '${path.join(tmp, 'prior.log')}'`);
    // The old layout: the prior hook copied in, a lone post-commit, hooksPath -> ours.
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(prior, 'pre-commit'), path.join(target, 'pre-commit'));
    fs.chmodSync(path.join(target, 'pre-commit'), 0o755);
    hook(path.join(target, 'post-commit'), `\n${SECTION()}`);
    // A hook the user added to the global dir themselves is kept and still runs.
    hook(path.join(target, 'commit-msg'), `echo user-own >> '${path.join(tmp, 'own.log')}'`);
    fs.writeFileSync(prevFile, prior);
    git(['config', '--global', 'core.hooksPath', target], { cwd: tmp });
    hook(path.join(repo, '.git', 'hooks', 'pre-commit'), 'exit 1');

    const healed = healGlobalHook({ hooksDir: target, git: realScopedGit(), prevFile, exists: () => true, section: SECTION() });
    expect(healed).toBe('healed');
    expect(commit('x').status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'prior.log'), 'utf-8')).toBe('prior\n');
    expect(fs.readFileSync(path.join(tmp, 'own.log'), 'utf-8')).toBe('user-own\n');
    expect(fs.readFileSync(captureLog, 'utf-8')).toBe('captured\n');
  });

  /**
   * The exact bytes the install before the dispatcher wrote: it copied the prior global hooks in
   * (never over an existing file), then composed the old template's section into post-commit.
   */
  function oldInstall(prior: string | null): void {
    const oldTemplate = fs.readFileSync(path.join(__dirname, '__test-helpers__', 'post-commit-template-before-dispatch.txt'), 'utf-8');
    const reportCmd = `PROVIAN_NODE=sh; sh -c 'echo captured >> "$0"' '${captureLog}'`;
    const section = oldTemplate.replace('{{REPORT_PE_CMD}}', reportCmd);
    fs.mkdirSync(target, { recursive: true });
    if (prior) {
      for (const f of fs.readdirSync(prior)) {
        const dest = path.join(target, f);
        if (fs.existsSync(dest)) continue;
        fs.copyFileSync(path.join(prior, f), dest);
        fs.chmodSync(dest, fs.statSync(path.join(prior, f)).mode);
      }
      fs.writeFileSync(prevFile, prior);
    }
    const file = path.join(target, 'post-commit');
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
    fs.writeFileSync(file, composePostCommit(existing, section), { mode: 0o755 });
    git(['config', '--global', 'core.hooksPath', target], { cwd: tmp });
  }
  const waitFor = async (file: string, want: string): Promise<string> => {
    for (let i = 0; i < 100; i++) {
      const got = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
      if (got === want) return got;
      await new Promise((r) => setTimeout(r, 30));
    }
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  };

  it('migrating the exact bytes an older install wrote over a prior global post-commit: the prior post-commit runs once, and nothing is kept twice', async () => {
    const prior = path.join(tmp, 'prior-hooks');
    hook(path.join(prior, 'post-commit'), `echo prior-post >> '${path.join(tmp, 'prior-post.log')}'`);
    hook(path.join(prior, 'pre-commit'), `echo prior-pre >> '${path.join(tmp, 'prior-pre.log')}'`);
    oldInstall(prior);
    expect(fs.readFileSync(path.join(target, 'post-commit'), 'utf-8')).toMatch(/prior-post[\s\S]*\n#!\/bin\/sh\n# --- Provian PE Hook Start ---/);
    expect(healGlobalHook({ hooksDir: target, git: realScopedGit(), prevFile, exists: () => true, section: SECTION() })).toBe('healed');
    expect(fs.existsSync(path.join(target, KEPT_HOOKS_SUBDIR))).toBe(false);
    expect(commit('x').status).toBe(0);
    expect(fs.readFileSync(path.join(tmp, 'prior-post.log'), 'utf-8')).toBe('prior-post\n');
    expect(fs.readFileSync(path.join(tmp, 'prior-pre.log'), 'utf-8')).toBe('prior-pre\n');
    expect(await waitFor(captureLog, 'captured\n')).toBe('captured\n');
  });

  it('migrating the exact bytes an older install wrote with no prior post-commit keeps no bogus hook', async () => {
    oldInstall(null);
    expect(fs.readFileSync(path.join(target, 'post-commit'), 'utf-8').startsWith('#!/bin/sh\n\n#!/bin/sh\n# --- Provian PE Hook Start ---')).toBe(true);
    expect(healGlobalHook({ hooksDir: target, git: realScopedGit(), prevFile, exists: () => true, section: SECTION() })).toBe('healed');
    expect(fs.existsSync(path.join(target, KEPT_HOOKS_SUBDIR))).toBe(false);
    expect(commit('x').status).toBe(0);
    expect(await waitFor(captureLog, 'captured\n')).toBe('captured\n');
  });

  it('withoutProvianSection: the old section goes with its own shebang; a hook of shebangs and blank lines is nothing', () => {
    const block = `${HOOK_START_MARKER}\necho x\n${HOOK_END_MARKER}`;
    expect(withoutProvianSection(`#!/bin/sh\n\n#!/bin/sh\n${block}\n\n`)).toBeNull();
    expect(withoutProvianSection(`#!/bin/bash\necho mine\n\n#!/bin/sh\n${block}\n\n`)).toBe('#!/bin/bash\necho mine\n');
  });

  /** The exact bytes an older `setup-hook --global` wrote on a re-run: it replaced only between the
   *  markers, and the section's own `#!/bin/sh` stacked one more shebang before them each time. */
  function oldSetupHookRerun(file: string, section: string): void {
    const existing = fs.readFileSync(file, 'utf-8');
    const s = existing.indexOf(HOOK_START_MARKER);
    const e = existing.indexOf(HOOK_END_MARKER);
    const before = existing.substring(0, s).replace(/\n+$/, '');
    const after = existing.substring(e + HOOK_END_MARKER.length).replace(/^\n+/, '');
    fs.writeFileSync(file, [before, section, after].filter(Boolean).join('\n'), { mode: 0o755 });
  }

  for (const runs of [1, 2, 3]) {
    it(`migrating an older setup-hook install run ${runs} time(s) (${runs} stacked shebang(s)): the prior post-commit runs once, nothing is kept`, async () => {
      const prior = path.join(tmp, 'prior-hooks');
      hook(path.join(prior, 'post-commit'), `echo USER >> '${path.join(tmp, 'user.log')}'`);
      oldInstall(prior);
      const file = path.join(target, 'post-commit');
      const oldTemplate = fs.readFileSync(path.join(__dirname, '__test-helpers__', 'post-commit-template-before-dispatch.txt'), 'utf-8');
      const section = oldTemplate.replace('{{REPORT_PE_CMD}}', `PROVIAN_NODE=sh; sh -c 'echo captured >> "$0"' '${captureLog}'`);
      for (let i = 1; i < runs; i++) oldSetupHookRerun(file, section);
      const stacked = fs.readFileSync(file, 'utf-8');
      expect(stacked.slice(0, stacked.indexOf(HOOK_START_MARKER)).match(/#!\/bin\/sh/g)?.length).toBe(runs + 1); // the user's own, plus one per run
      expect(healGlobalHook({ hooksDir: target, git: realScopedGit(), prevFile, exists: () => true, section: SECTION() })).toBe('healed');
      expect(fs.existsSync(path.join(target, KEPT_HOOKS_SUBDIR))).toBe(false);
      expect(commit('x').status).toBe(0);
      expect(fs.readFileSync(path.join(tmp, 'user.log'), 'utf-8')).toBe('USER\n');
      expect(await waitFor(captureLog, 'captured\n')).toBe('captured\n');
    });
  }

  it('withoutProvianSection drops every stacked shebang before the section, keeping the user\'s lines', () => {
    const block = `${HOOK_START_MARKER}\necho x\n${HOOK_END_MARKER}`;
    expect(withoutProvianSection(`#!/bin/sh\necho USER\n\n#!/bin/sh\n#!/bin/sh\n${block}\n`)).toBe('#!/bin/sh\necho USER\n');
    expect(withoutProvianSection(`#!/bin/sh\n\n#!/bin/sh\n#!/bin/sh\n#!/bin/sh\n${block}\n`)).toBeNull();
  });
});
