/**
 * hook-install — the ONE place that installs the Provian git post-commit hook,
 * composing with whatever hook system a repo already uses instead of clobbering
 * it.
 *
 * WHY THIS EXISTS. Before this module the installer had three composition holes:
 * (A) `setup-hook --global`/`register-device` set `core.hooksPath` to
 * `~/.provian/hooks` but never merged the user's PRIOR global hooks into
 * it, so a global pre-commit/post-merge silently stopped running.
 * (B) a repo with its OWN `core.hooksPath` (Husky's `.husky`, lefthook, a
 * hand-set `.githooks`) is git-PREFERRED over the global one, so the
 * Provian global hook never fired there at all — and `--local` installed
 * into `.git/hooks`, which git also ignores when `core.hooksPath` is set.
 * (C) the agent bootstrap started the observer but never installed the hook.
 * (D) the Provian hook did not run the repo's OWN post-commit that
 * `core.hooksPath` had diverted git away from.
 *
 * THE MODEL. Provian ADDS its capture without REMOVING or CHANGING any hook git
 * would otherwise run:
 * - Default repo (no core.hooksPath): append into `.git/hooks/post-commit`.
 * - Global capture (global core.hooksPath -> ~/.provian/hooks): that directory
 * holds a dispatcher for EVERY hook name git runs. Each one passes the call on,
 * with the same arguments, standard input and exit status, to the hook git would
 * have run without Provian: the earlier global (or system) core.hooksPath when
 * one was set, otherwise the repo's own hooks directory. A failing pre-commit
 * still blocks, commit-msg still edits the message, git-lfs pre-push still
 * uploads. Only post-commit adds the Provian capture, in a subshell, first.
 * - Repo with its own core.hooksPath: git never reads the global directory
 * there; append into THAT path's post-commit, preserving the file's content.
 *
 * The pure decisions (`resolveActiveHooksDir`, `composePostCommit`) carry their
 * own RED negative controls (hook-install.test.ts,).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { extractScriptPaths, realProbe, resolveRuntimeTarget, SourceTreeRefusal } from './observer/runtime-install';
import { POST_COMMIT_TEMPLATE } from './post-commit-template.generated';
import { execFileSync } from './quiet-child';

/**
 * The last-resort hook command when neither a bundle nor an installed package resolves (a source
 * checkout). Joined at runtime so the hosted bundle — which always resolves its own bundle and never
 * reaches this — carries no npx command literal.
 */
const NPX_REPORT_PE_FALLBACK = ['npx', '@provian/agent-sdk@1.21.14', 'report-pe'].join(' ');

export const HOOK_START_MARKER = '# --- Provian PE Hook Start ---';
export const HOOK_END_MARKER = '# --- Provian PE Hook End ---';
export const GLOBAL_HOOKS_DIR = path.join(os.homedir(), '.provian', 'hooks');
export const PREV_HOOKS_PATH_FILE = path.join(os.homedir(), '.provian', '.prev-hooks-path');

// ---------------------------------------------------------------------------
// git config (thin, injectable for tests)
// ---------------------------------------------------------------------------

export interface GitConfigIO {
  get(scope: 'global' | 'local' | 'system', key: string, cwd?: string): string | null;
  set(scope: 'global' | 'local', key: string, value: string, cwd?: string): void;
  unset(scope: 'global' | 'local', key: string, cwd?: string): void;
  repoRoot(cwd: string): string | null;
}

/**
 * A value git may be handed as one configuration argument: non-empty, of path
 * length, free of control characters, and not shaped like a command-line option.
 * git is always run with an argument array and no shell, so nothing in a value is
 * ever interpreted; this refuses the values that are not a usable path at all.
 */
export function isUsableGitConfigPath(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value) && !value.startsWith('-');
}

export const realGit: GitConfigIO = {
  get(scope, key, cwd) {
    try {
      return execFileSync('git', ['config', `--${scope}`, key], {
        encoding: 'utf-8', cwd,
      }).trim() || null;
    } catch {
      return null;
    }
  },
  set(scope, key, value, cwd) {
    if (!isUsableGitConfigPath(value)) throw new Error(`Refusing to set git ${key}: the value is not a usable path`);
    execFileSync('git', ['config', `--${scope}`, key, value], { cwd });
  },
  unset(scope, key, cwd) {
    try {
      execFileSync('git', ['config', `--${scope}`, '--unset', key], { cwd });
    } catch {
      /* already unset */
    }
  },
  repoRoot(cwd) {
    try {
      return execFileSync('git', ['rev-parse', '--show-toplevel'], {
        encoding: 'utf-8', cwd,
      }).trim() || null;
    } catch {
      return null;
    }
  },
};

// ---------------------------------------------------------------------------
// Pure decisions (RED-controlled)
// ---------------------------------------------------------------------------

/**
 * The directory git will ACTUALLY read this repo's post-commit from.
 *
 * Precedence mirrors git exactly: a repo-local `core.hooksPath` wins over a
 * global one, which wins over the default `.git/hooks`. A relative hooksPath is
 * resolved against the repo root (git resolves it against the repo working dir),
 * an absolute one is taken as-is. This is the fix for holes (B) and the
 * `--local`-into-`.git/hooks` bug: installing anywhere but here is installing
 * where git will not look.
 */
export function resolveActiveHooksDir(input: {
  readonly repoRoot: string;
  readonly localHooksPath: string | null;
  readonly globalHooksPath: string | null;
}): string {
  const pick = input.localHooksPath ?? input.globalHooksPath ?? path.join('.git', 'hooks');
  return path.isAbsolute(pick) ? pick : path.join(input.repoRoot, pick);
}

/**
 * The active hooks dir for a repo, resolved through git config — the symmetric
 * companion to `installIntoRepo`/`installLocal`, so `--remove` looks where the
 * install actually wrote (a repo-local `core.hooksPath` such as `.githooks`),
 * not the always-wrong `.git/hooks`. Null when `cwd` is not inside a repo.
 */
export function repoActiveHooksDir(cwd: string, git: GitConfigIO = realGit): string | null {
  const repoRoot = git.repoRoot(cwd);
  if (repoRoot === null) return null;
  return resolveActiveHooksDir({
    repoRoot,
    localHooksPath: git.get('local', 'core.hooksPath', cwd),
    globalHooksPath: git.get('global', 'core.hooksPath', cwd),
  });
}

/**
 * Merge the Provian section into an existing post-commit file WITHOUT dropping
 * anything already there. Three cases, each preserving the user's bytes:
 *   - no file yet            -> a fresh `#!/bin/sh` + our section
 *   - our markers present    -> replace ONLY between the markers (idempotent update)
 *   - a foreign post-commit  -> keep it verbatim, append our section after it
 */
export function composePostCommit(existing: string | null, section: string): string {
  if (existing === null || existing.trim() === '') {
    return `#!/bin/sh\n\n${section}\n`;
  }
  const s = existing.indexOf(HOOK_START_MARKER);
  const e = existing.indexOf(HOOK_END_MARKER);
  if (s !== -1 && e !== -1 && e > s) {
    const before = existing.slice(0, s).replace(/\n+$/, '');
    const after = existing.slice(e + HOOK_END_MARKER.length).replace(/^\n+/, '');
    // Replace marker block with marker block: the section's own leading
    // `#!/bin/sh` must not stack a new shebang on every reinstall.
    return [before, markerBlock(section) ?? section, after].filter((p) => p.length > 0).join('\n') + '\n';
  }
  return existing.trimEnd() + '\n\n' + section + '\n';
}

/** True when the post-commit content already carries the Provian section. */
export function hasProvianSection(content: string): boolean {
  return content.includes(HOOK_START_MARKER) && content.includes(HOOK_END_MARKER);
}

// ---------------------------------------------------------------------------
// Template + section
// ---------------------------------------------------------------------------

/**
 * The hook body.
 *
 * Returned from a compiled-in constant, NOT read off disk. A `__dirname`-relative
 * read of a packaged data file works from an npm install and silently fails
 * inside the single-file bundle — which is how bundle-installed devices ended up
 * with a running observer and no commit hook at all. The on-disk
 * `hooks/post-commit.template` is still the editable source and is pinned to the
 * constant by a parity test.
 */
export function loadTemplate(): string {
  return POST_COMMIT_TEMPLATE;
}

/**
 * The command the global post-commit hook bakes.
 *
 * Goes through the same runtime resolver as the observer service, for the same
 * reason: this string is written into a file that outlives the install, and a
 * source-tree path in it fails SILENTLY — a commit hook that cannot find its
 * script simply reports nothing, forever, with no error anyone reads.
 */
export function resolveReportPeCmd(
  opts: { nodeBin?: string; moduleDir?: string; hostedBundle?: string } = {},
): string {
  const nodeBin = opts.nodeBin ?? process.execPath;
  try {
    const target = resolveRuntimeTarget({
      bundlePath: process.env.PROVIAN_BUNDLE_PATH,
      // resolvePackageRoot climbs two levels (it assumes dist/observer); this
      // module compiles to dist/, so hand it a dist/observer-shaped dir — the
      // bare `__dirname` resolved to <pkg>/.., a path that does not exist.
      moduleDir: path.join(opts.moduleDir ?? __dirname, 'observer'),
      ...(opts.hostedBundle !== undefined ? { hostedBundle: opts.hostedBundle } : {}),
    });
    return `${hookNodeInvocation(nodeBin)} ${target.reportPeArgs.map((a) => shellQuote(a)).join(' ')}`;
  } catch (err) {
    if (!(err instanceof SourceTreeRefusal)) throw err;
    // Never bake the checkout path. npx is wrong-but-visible (it prints an
    // error); a dead absolute path is wrong-and-silent.
    return NPX_REPORT_PE_FALLBACK;
  }
}

/**
 * How the hook starts Node. A bare `node` is wrong on exactly the boxes
 * the hosted `curl | sh` line exists for: no system Node, so the installer put a
 * private runtime in `~/.provian/node` that is on nobody's PATH — the hook ran
 * `node: not found` into hook.log and every commit PE was lost. So the hook bakes
 * the ABSOLUTE node the installer ran under, and falls back to PATH `node` only
 * if that binary is later removed (an nvm version dropped), which is the one case
 * where PATH is the better guess. The result is spliced into the template's
 * `(… &)` subshell, so the assignments never leak into the hook's own scope.
 */
export function hookNodeInvocation(nodeBin: string): string {
  return `PROVIAN_NODE=${shellQuote(nodeBin)}; [ -x "$PROVIAN_NODE" ] || PROVIAN_NODE=node; "$PROVIAN_NODE"`;
}

/**
 * POSIX single-quoting: every byte is literal inside single quotes except the quote itself, which
 * is closed, backslash-escaped and reopened. The baked paths used to ride in DOUBLE quotes, where
 * `$`, a backtick and a backslash are still live (2026-10-17 bug check).
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Repair a BROKEN global hook at daemon start — never re-target a
 * working one. A hook is broken when its Provian block starts a bare `node`
 * (pre-fix: `node: not found` on a private-runtime box) or bakes a script that
 * no longer exists. Only then is the block (between its markers; foreign content
 * preserved) rewritten, and only with a section whose own script EXISTS — never
 * the `npx` fallback, never a path this process merely computed. A hook the user
 * did not install is never created; a repo-local hook is never touched.
 *
 * A global directory written before every hook had a dispatcher (a lone
 * post-commit, sometimes beside copies of the user's earlier global hooks) is
 * rewritten into the full dispatcher set here too (while the global
 * `core.hooksPath` points at it), so an installed box stops
 * silencing its repos' own hooks on the next observer start.
 */
export function healGlobalHook(
  opts: {
    hooksDir?: string;
    section?: string;
    exists?: (p: string) => boolean;
    git?: GitConfigIO;
    prevFile?: string;
  } = {},
): 'healed' | 'current' | 'absent' | 'skipped' {
  const exists = opts.exists ?? realProbe.exists;
  const hooksDir = opts.hooksDir ?? GLOBAL_HOOKS_DIR;
  const hookPath = path.join(hooksDir, 'post-commit');
  let existing: string;
  try { existing = fs.readFileSync(hookPath, 'utf-8'); } catch { return 'absent'; }
  const have = markerBlock(existing);
  if (have === null) return 'absent';
  const git = opts.git ?? realGit;
  const active = git.get('global', 'core.hooksPath');
  const needsDispatchers = !existing.includes(DISPATCH_MARKER) && active !== null && samePath(active, hooksDir);
  const haveScripts = extractScriptPaths(have);
  const broken = !have.includes('PROVIAN_NODE=') || haveScripts.length === 0 || !haveScripts.every(exists);
  let block = have;
  let outcome: 'healed' | 'current' | 'skipped' = 'current';
  if (broken) {
    const section = opts.section ?? buildSection();
    // Compare and replace ONLY the marker block: the template carries its own
    // `#!/bin/sh` ahead of the start marker, so a whole-section compare would call
    // every hook stale and each heal would stack another shebang line.
    const want = section.includes(NPX_REPORT_PE_FALLBACK) ? null : markerBlock(section);
    const wantScripts = want === null ? [] : extractScriptPaths(want);
    if (want === null || wantScripts.length === 0 || !wantScripts.every(exists)) outcome = 'skipped';
    else if (want !== have) { block = want; outcome = 'healed'; }
  }
  if (needsDispatchers) {
    const prior = readPrevHooksPath(opts.prevFile ?? PREV_HOOKS_PATH_FILE);
    const usablePrior = prior !== null && isUsableGitConfigPath(prior) && !samePath(prior, hooksDir) ? prior : null;
    const system = usablePrior === null ? git.get('system', 'core.hooksPath') : null;
    const chainBase = usablePrior ?? (system !== null && isUsableGitConfigPath(system) && !samePath(system, hooksDir) ? system : null);
    writeGlobalDispatchers(hooksDir, block, chainBase);
    return 'healed';
  }
  if (outcome === 'healed') writeHook(hookPath, composePostCommit(existing, block));
  return outcome;
}

function markerBlock(text: string): string | null {
  const s = text.indexOf(HOOK_START_MARKER);
  const e = text.indexOf(HOOK_END_MARKER);
  return s !== -1 && e > s ? text.slice(s, e + HOOK_END_MARKER.length) : null;
}

export function buildSection(reportCmd?: string): string {
  return loadTemplate().replace('{{REPORT_PE_CMD}}', reportCmd ?? resolveReportPeCmd());
}

// ---------------------------------------------------------------------------
// Install actions
// ---------------------------------------------------------------------------

function writeHook(hookPath: string, content: string): void {
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, content, { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);
}

export type InstallAction = 'created' | 'updated' | 'appended';

/** Compose the Provian section into the post-commit at `hooksDir`. */
export function installIntoHooksDir(hooksDir: string, section: string): {
  hookPath: string;
  action: InstallAction;
} {
  const hookPath = path.join(hooksDir, 'post-commit');
  const existing = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, 'utf-8') : null;
  const action: InstallAction = existing === null
    ? 'created'
    : hasProvianSection(existing) ? 'updated' : 'appended';
  writeHook(hookPath, composePostCommit(existing, section));
  return { hookPath, action };
}

/**
 * Install so THIS repo captures commits, wherever git actually reads hooks from.
 * The fix for holes (B) and the `--local`→`.git/hooks` bug: resolve the active
 * hooks dir (respecting a repo-local or global `core.hooksPath`) and compose
 * there, so a Husky/lefthook/`.githooks` repo fires Provian AND keeps its own
 * hooks (a foreign post-commit is preserved; sibling hook types like `pre-commit`
 * are never touched).
 */
export function installIntoRepo(
  cwd: string,
  opts: { git?: GitConfigIO; section?: string } = {},
): { hookPath: string; action: InstallAction; hooksDir: string } {
  const git = opts.git ?? realGit;
  const repoRoot = git.repoRoot(cwd);
  if (repoRoot === null) throw new Error('Not inside a git repository.');
  const hooksDir = resolveActiveHooksDir({
    repoRoot,
    localHooksPath: git.get('local', 'core.hooksPath', cwd),
    globalHooksPath: git.get('global', 'core.hooksPath', cwd),
  });
  const { hookPath, action } = installIntoHooksDir(hooksDir, opts.section ?? buildSection());
  return { hookPath, action, hooksDir };
}

// ---------------------------------------------------------------------------
// Global capture: a faithful dispatcher for every git hook
// ---------------------------------------------------------------------------

/**
 * Every hook name git looks up in the hooks directory (githooks(5)). While the
 * global `core.hooksPath` points at Provian's directory, git reads ALL of these
 * from there and nowhere else, so each one must exist and pass the call on, or a
 * repo's own hook silently stops running. `fsmonitor-watchman` is absent on
 * purpose: git runs it only from the path `core.fsmonitor` names, never by lookup.
 */
export const GIT_HOOK_NAMES: readonly string[] = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch',
  'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'post-merge', 'pre-push',
  'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update',
  'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite',
  'sendemail-validate', 'post-index-change',
  'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit',
];

/** The first line after the shebang of every dispatcher Provian writes. */
export const DISPATCH_MARKER = '# --- Provian hook dispatcher ---';

/** Hooks found in Provian's directory that Provian did not write are kept here and still run. */
export const KEPT_HOOKS_SUBDIR = '.user-hooks';

/**
 * What git does for a hook name when the repo has no such hook. For almost every
 * name that is nothing. Two names change git's behavior by merely existing:
 * `push-to-checkout` replaces git's built-in "update the checked-out branch if the
 * tree is clean" step, so without a repo hook the dispatcher performs that step
 * itself; `proc-receive` is required whenever git calls it, so without a repo hook
 * it fails just as git would.
 */
function noHookDefault(name: string): string {
  if (name === 'push-to-checkout') {
    return [
      'git update-index -q --ignore-submodules --refresh || { echo "Up-to-date check failed" >&2; exit 1; }',
      'git diff-files --quiet --ignore-submodules -- || { echo "Working directory has unstaged changes" >&2; exit 1; }',
      'if git rev-parse -q --verify HEAD >/dev/null 2>&1; then',
      '  git diff-index --quiet --cached --ignore-submodules HEAD -- || { echo "Working directory has staged changes" >&2; exit 1; }',
      '  git read-tree -u -m HEAD "$1" || { echo "Could not update working tree to new HEAD" >&2; exit 1; }',
      'else',
      '  git read-tree -u -m "$1" || { echo "Could not update working tree to new HEAD" >&2; exit 1; }',
      'fi',
      'exit 0',
    ].join('\n');
  }
  if (name === 'proc-receive') return 'echo "fail to run proc-receive hook" >&2\nexit 1';
  return 'exit 0';
}

/**
 * The dispatcher git runs for `name`. `chainBase` is the hooks path git used
 * before Provian (the earlier global, else system, `core.hooksPath`), or null when
 * git used each repo's own hooks directory. `capture` (post-commit only) is the
 * Provian marker block; it runs in a subshell so its early exits never skip the
 * repo's hook.
 */
export function buildDispatcher(name: string, chainBase: string | null, capture?: string): string {
  const base = chainBase === null ? '' : (process.platform === 'win32' ? chainBase.replace(/\\/g, '/') : chainBase);
  const lines: string[] = [
    '#!/bin/sh',
    DISPATCH_MARKER,
    '# Git reads every hook from this directory while the global core.hooksPath',
    '# points here. Each hook is passed on, with the same arguments, standard input',
    '# and exit status, to the hook git would have run without Provian: the earlier',
    '# hooks path when one was set, otherwise the repo\'s own hooks directory.',
    `provian_hook_name=${shellQuote(name)}`,
    `provian_previous=${shellQuote(base)}`,
  ];
  if (capture !== undefined) {
    lines.push('(', capture, ')');
  }
  lines.push(
    'provian_hooks_home=$(cd "$(dirname "$0")" 2>/dev/null && pwd)',
    'provian_dir=',
    'if [ -n "$provian_previous" ]; then',
    '  provian_dir=$provian_previous',
    '  case $provian_dir in "~/"*) provian_dir="$HOME/${provian_dir#"~/"}" ;; esac',
    'elif [ -n "$GIT_COMMON_DIR" ]; then',
    '  provian_dir="$GIT_COMMON_DIR/hooks"',
    'elif [ -n "$GIT_DIR" ] && [ -d "$GIT_DIR" ]; then',
    '  provian_common=$GIT_DIR',
    '  if [ -f "$GIT_DIR/commondir" ]; then',
    '    IFS= read -r provian_rel < "$GIT_DIR/commondir"',
    '    case $provian_rel in /*|[A-Za-z]:*) provian_common=$provian_rel ;; *) provian_common="$GIT_DIR/$provian_rel" ;; esac',
    '  fi',
    '  provian_dir="$provian_common/hooks"',
    'else',
    '  provian_common=$(git rev-parse --git-common-dir 2>/dev/null) && [ -n "$provian_common" ] && provian_dir="$provian_common/hooks"',
    'fi',
    'provian_target=',
    'if [ -n "$provian_dir" ] && [ -f "$provian_dir/$provian_hook_name" ] && [ -x "$provian_dir/$provian_hook_name" ]; then',
    `  grep -qF ${shellQuote(DISPATCH_MARKER)} "$provian_dir/$provian_hook_name" 2>/dev/null || provian_target="$provian_dir/$provian_hook_name"`,
    'fi',
    `provian_own="$provian_hooks_home/${KEPT_HOOKS_SUBDIR}/$provian_hook_name"`,
    '{ [ -f "$provian_own" ] && [ -x "$provian_own" ]; } || provian_own=',
  );
  if (capture !== undefined) {
    // The capture above already reported this commit: a chained post-commit that
    // carries a Provian section runs everything else it holds, without reporting twice.
    lines.push(
      'for provian_hook in "$provian_own" "$provian_target"; do',
      `  [ -n "$provian_hook" ] && grep -qF ${shellQuote(HOOK_START_MARKER)} "$provian_hook" 2>/dev/null && { PROVIAN_DISABLE_HOOK=1; export PROVIAN_DISABLE_HOOK; }`,
      'done',
    );
  }
  lines.push(
    'if [ -n "$provian_own" ] && [ -n "$provian_target" ]; then',
    '  provian_stdin=$(mktemp "${TMPDIR:-/tmp}/provian-hook.XXXXXX") || exit 1',
    '  cat > "$provian_stdin"',
    '  "$provian_own" "$@" < "$provian_stdin"',
    '  provian_status=$?',
    '  if [ "$provian_status" -eq 0 ]; then',
    '    "$provian_target" "$@" < "$provian_stdin"',
    '    provian_status=$?',
    '  fi',
    '  rm -f "$provian_stdin"',
    '  exit "$provian_status"',
    'fi',
    '[ -n "$provian_own" ] && exec "$provian_own" "$@"',
    '[ -n "$provian_target" ] && exec "$provian_target" "$@"',
    noHookDefault(name),
    '',
  );
  return lines.join('\n');
}

function expandHome(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(expandHome(a)) === path.resolve(expandHome(b));
}

function readOrNull(file: string): string | null {
  try { return fs.readFileSync(file, 'utf-8'); } catch { return null; }
}

function readPrevHooksPath(prevFile: string): string | null {
  const v = readOrNull(prevFile)?.trim() ?? '';
  return v.length > 0 ? v : null;
}

/** A hook's content as it runs: no blank lines, no trailing spaces (how two copies are compared). */
function hookBody(content: string): string {
  return content.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/[ \t]+$/, '')).filter((l) => l !== '').join('\n');
}

/**
 * A post-commit an older install wrote, without the Provian section it appended — the section came
 * with its own `#!/bin/sh` line, which goes with it (and every shebang a re-run stacked before it). Null when nothing but shebangs and blank lines
 * remains (the install had no earlier post-commit to keep).
 */
export function withoutProvianSection(content: string): string | null {
  const block = markerBlock(content);
  if (block === null) return content;
  const at = content.indexOf(block);
  // Every shebang and blank line right before the section goes with it: an older `setup-hook --global`
  // stacked one more `#!/bin/sh` there on each re-run.
  const lines = content.slice(0, at).split('\n');
  while (lines.length > 0 && (lines[lines.length - 1].trim() === '' || /^#!\/bin\/sh[ \t]*$/.test(lines[lines.length - 1]))) lines.pop();
  const before = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  const rest = (before + content.slice(at + block.length)).replace(/\s+$/, '');
  const meaningful = rest.split('\n').some((l) => l.trim() !== '' && !l.startsWith('#!'));
  return meaningful ? `${rest}\n` : null;
}

/**
 * Write the dispatcher for every hook name into `targetDir`. A hook already there
 * that Provian did not write (an older install copied the user's earlier global
 * hooks in, or the user added one) is dropped only when it is byte-for-byte the
 * hook the dispatcher now chains to; otherwise it is kept in `.user-hooks/` and
 * the dispatcher runs it too. Returns the names kept.
 */
export function writeGlobalDispatchers(targetDir: string, capture: string, chainBase: string | null): string[] {
  fs.mkdirSync(targetDir, { recursive: true });
  const keptDir = path.join(targetDir, KEPT_HOOKS_SUBDIR);
  const chainDir = chainBase !== null && path.isAbsolute(expandHome(chainBase)) ? expandHome(chainBase) : null;
  const kept: string[] = [];
  for (const name of GIT_HOOK_NAMES) {
    const file = path.join(targetDir, name);
    let content = readOrNull(file);
    let mode = 0o755;
    try { mode = fs.statSync(file).mode & 0o777; } catch { /* absent */ }
    if (content !== null && !content.includes(DISPATCH_MARKER)) {
      if (name === 'post-commit' && hasProvianSection(content)) {
        // An older global post-commit: whatever sits outside the Provian section (and its own shebang).
        content = withoutProvianSection(content);
      }
      if (content !== null) {
        const chained = chainDir === null ? null : readOrNull(path.join(chainDir, name));
        if (chained === null || hookBody(chained) !== hookBody(content)) {
          const keptFile = path.join(keptDir, name);
          if (!fs.existsSync(keptFile)) {
            fs.mkdirSync(keptDir, { recursive: true });
            fs.writeFileSync(keptFile, content, { mode: mode | 0o700 });
            fs.chmodSync(keptFile, mode | 0o700);
          }
          kept.push(name);
        }
      }
    }
    writeHook(file, buildDispatcher(name, chainBase, name === 'post-commit' ? capture : undefined));
  }
  return kept;
}

/**
 * Global install: set global `core.hooksPath` -> ~/.provian/hooks, with a
 * dispatcher for every hook name there, so every repo's own hooks (or the user's
 * earlier global hooks path) keep running exactly as before, and post-commit adds
 * the Provian capture. The earlier global value is remembered for uninstall.
 * Non-interactive by construction — used by `--yes`, `register-device`, `repair`
 * and the agent bootstrap alike.
 */
export function installGlobal(
  opts: {
    git?: GitConfigIO;
    section?: string;
    /** Overridable for tests so they never touch the real ~/.provian/hooks. */
    targetDir?: string;
    prevFile?: string;
  } = {},
): { hookPath: string; action: InstallAction; merged: string[] } {
  const git = opts.git ?? realGit;
  const targetDir = opts.targetDir ?? GLOBAL_HOOKS_DIR;
  const prevFile = opts.prevFile ?? PREV_HOOKS_PATH_FILE;
  const current = git.get('global', 'core.hooksPath');
  let prior: string | null;
  if (current !== null && samePath(current, targetDir)) {
    prior = readPrevHooksPath(prevFile);
  } else {
    prior = current;
    if (prior !== null) {
      fs.mkdirSync(path.dirname(prevFile), { recursive: true });
      fs.writeFileSync(prevFile, prior, 'utf-8');
    } else {
      try { fs.unlinkSync(prevFile); } catch { /* none */ }
    }
  }
  const usablePrior = prior !== null && isUsableGitConfigPath(prior) && !samePath(prior, targetDir) ? prior : null;
  const system = usablePrior === null ? git.get('system', 'core.hooksPath') : null;
  const chainBase = usablePrior ?? (system !== null && isUsableGitConfigPath(system) && !samePath(system, targetDir) ? system : null);

  const hookPath = path.join(targetDir, 'post-commit');
  const existing = readOrNull(hookPath);
  const action: InstallAction = existing === null ? 'created' : hasProvianSection(existing) ? 'updated' : 'appended';
  const section = opts.section ?? buildSection();
  const merged = writeGlobalDispatchers(targetDir, markerBlock(section) ?? section, chainBase);
  git.set('global', 'core.hooksPath', targetDir);
  return { hookPath, action, merged };
}

/**
 * Undo the global install: the global `core.hooksPath` goes back to the value it
 * had before Provian (or is unset when there was none), but only while it still
 * points at Provian's directory; every dispatcher Provian wrote is removed.
 * Hooks kept in `.user-hooks/` are left where they are and named in the result.
 */
export function uninstallGlobal(
  opts: { git?: GitConfigIO; targetDir?: string; prevFile?: string } = {},
): { restored: string | null; unset: boolean; removed: string[]; kept: string[]; unusablePrior: boolean } {
  const git = opts.git ?? realGit;
  const targetDir = opts.targetDir ?? GLOBAL_HOOKS_DIR;
  const prevFile = opts.prevFile ?? PREV_HOOKS_PATH_FILE;
  const removed: string[] = [];
  let entries: string[] = [];
  try { entries = fs.readdirSync(targetDir); } catch { /* none */ }
  for (const name of entries) {
    const file = path.join(targetDir, name);
    const content = readOrNull(file);
    if (content === null) continue;
    if (content.includes(DISPATCH_MARKER)) {
      fs.unlinkSync(file);
      removed.push(name);
    } else if (name === 'post-commit' && hasProvianSection(content)) {
      const rest = withoutProvianSection(content);
      if (rest === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, rest, { mode: 0o755 });
      removed.push(name);
    }
  }
  let kept: string[] = [];
  try { kept = fs.readdirSync(path.join(targetDir, KEPT_HOOKS_SUBDIR)); } catch { /* none */ }

  const prior = readPrevHooksPath(prevFile);
  const current = git.get('global', 'core.hooksPath');
  let restored: string | null = null;
  let unset = false;
  const unusablePrior = prior !== null && !isUsableGitConfigPath(prior);
  if (current !== null && samePath(current, targetDir)) {
    if (prior !== null && isUsableGitConfigPath(prior) && !samePath(prior, targetDir)) {
      git.set('global', 'core.hooksPath', prior);
      restored = prior;
    } else {
      git.unset('global', 'core.hooksPath');
      unset = true;
    }
  }
  try { fs.unlinkSync(prevFile); } catch { /* none */ }
  return { restored, unset, removed, kept, unusablePrior };
}
