#!/usr/bin/env node
/**
 * setup-hook - Install a git post-commit hook for automatic PE generation
 *
 * Installs a post-commit hook that reports every commit as a Provenance
 * Envelope. Commit work mints PVT once at its best-supported value.
 *
 * Usage:
 *   npx @provian/agent-sdk@latest setup-hook              # Interactive (recommends global)
 *   npx @provian/agent-sdk@latest setup-hook --global      # Global install (all repos)
 *   npx @provian/agent-sdk@latest setup-hook --local       # This repo only
 *   npx @provian/agent-sdk@latest setup-hook --yes         # Non-interactive (defaults to global)
 *   npx @provian/agent-sdk@latest setup-hook --remove       # Uninstall (auto-detects mode)
 *   npx @provian/agent-sdk@latest setup-hook --remove --global  # Remove global hook
 *   npx @provian/agent-sdk@latest setup-hook --remove --local   # Remove per-repo hook
 */

import { isDirectCliEntry } from './cli-entry';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as os from 'os';
// One shared, tested composer that installs into the repo's ACTIVE
// hooks path (respecting a repo-local/global core.hooksPath) instead of the
// always-wrong `.git/hooks`.
import { loadCredentials, getCredentialsPath } from './credentials';
import { hookNodeInvocation, installGlobal as sharedInstallGlobal, installIntoRepo, loadTemplate as loadHookTemplate, realGit, repoActiveHooksDir, uninstallGlobal } from '../hook-install';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const START_MARKER = '# --- Provian PE Hook Start ---';
const END_MARKER = '# --- Provian PE Hook End ---';
const GLOBAL_HOOKS_DIR = path.join(os.homedir(), '.provian', 'hooks');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findGitDir(startDir: string): string | null {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;

  while (dir !== root) {
    const gitPath = path.join(dir, '.git');
    try {
      const stat = fs.statSync(gitPath);
      if (stat.isDirectory()) return gitPath;
    } catch {
      // not found, keep walking
    }
    dir = path.dirname(dir);
  }
  return null;
}

function resolveReportPeCmd(): string {
  // Prefer local build (same package), fall back to npx
  const localScript = path.resolve(__dirname, 'report-pe.js');
  if (fs.existsSync(localScript)) {
    return `${hookNodeInvocation(process.execPath)} "${localScript}"`;
  }
  return 'npx @provian/agent-sdk@latest report-pe';
}

function buildHookSection(): string {
  const template = loadHookTemplate();
  const reportCmd = resolveReportPeCmd();
  return template.replace('{{REPORT_PE_CMD}}', reportCmd);
}

function extractProvianSection(content: string): { before: string; after: string; found: boolean } {
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);

  if (startIdx === -1 || endIdx === -1) {
    return { before: content, after: '', found: false };
  }

  const before = content.substring(0, startIdx).replace(/\n+$/, '');
  const after = content.substring(endIdx + END_MARKER.length).replace(/^\n+/, '');
  return { before, after, found: true };
}

function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function confirm(question: string): Promise<boolean> {
  return prompt(question).then(answer =>
    answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes'
  );
}

// git runs with an argument array and no shell: a configuration value, such as a hooks
// path read back from git or from disk, is passed as data and never interpreted.
function getGitConfig(key: string): string | null {
  return realGit.get('global', key);
}

function printEnvHint(): void {
  // The hook reads the device credentials from ~/.provian/credentials (0600), never a shell export.
  if (!loadCredentials()) {
    console.log(`  Note: no device credentials in ${getCredentialsPath()} yet, so the hook has nothing to report with.`);
    console.log("  Register your device first if you haven't:");
    console.log('    npx @provian/agent-sdk@latest register-device\n');
  }
}

function printUsage(): void {
  console.log(`
Usage: setup-hook [options]

Options:
  --global          Install globally (recommended) - every repo on this machine
  --local           Install for current repo only
  --yes, -y         Skip confirmation prompt (non-interactive, defaults to global)
  --remove          Remove the Provian hook
  --help, -h        Show this help

When run with no flags, interactively asks which mode to use.

The hook reads the device credentials register-device saved in ~/.provian/credentials
(mode 0600). The device secret never goes in a shell startup file.

  PROVIAN_DISABLE_HOOK=1  Temporarily disable PE reporting

Examples:
  setup-hook              # Interactive install (recommends global)
  setup-hook --global     # Global install (all repos, one-time)
  setup-hook --local      # Per-repo install
  setup-hook --yes        # Non-interactive global install
  setup-hook --remove     # Uninstall (auto-detects mode)
`);
}

// ---------------------------------------------------------------------------
// Install: Global
// ---------------------------------------------------------------------------

async function installGlobal(skipConfirm: boolean): Promise<void> {
  const section = buildHookSection();
  const existingHooksPath = getGitConfig('core.hooksPath');

  if (!skipConfirm) {
    if (existingHooksPath && path.resolve(existingHooksPath) !== path.resolve(GLOBAL_HOOKS_DIR)) {
      console.log(`\n  core.hooksPath is set to: ${existingHooksPath}`);
      console.log('  Those hooks keep running: every hook in ~/.provian/hooks passes the call on to them.\n');
    }
    console.log(`\nWill write the git hooks in: ${GLOBAL_HOOKS_DIR}`);
    console.log('Will set: git config --global core.hooksPath ~/.provian/hooks/');
    console.log('Each repo\'s own hooks keep running exactly as before; post-commit also reports the commit.\n');

    const ok = await confirm('Install? [y/N] ');
    if (!ok) {
      console.log('Cancelled.');
      process.exit(0);
    }
  }

  const res = sharedInstallGlobal({ section });
  if (res.merged.length > 0) {
    console.log(`  Kept your own hooks found in ~/.provian/hooks (still run): ${res.merged.join(', ')}`);
  }

  console.log('\n  Every repo on this machine now generates PEs on commit. No per-repo setup needed.\n');
  printEnvHint();

  console.log('  Disable temporarily: export PROVIAN_DISABLE_HOOK=1');
  console.log('  Uninstall:           npx @provian/agent-sdk@latest setup-hook --remove --global\n');
}

// ---------------------------------------------------------------------------
// Install: Local (per-repo)
// ---------------------------------------------------------------------------

async function installLocal(skipConfirm: boolean): Promise<void> {
  const gitDir = findGitDir(process.cwd());
  if (!gitDir) {
    console.error('Error: No .git directory found. Run this from inside a git repository.');
    process.exit(1);
  }

  const section = buildHookSection();

  if (!skipConfirm) {
    console.log('\n--- Hook content (Provian section) ---');
    console.log(section);
    console.log('--------------------------------------\n');

    const ok = await confirm('Install this hook? [y/N] ');
    if (!ok) {
      console.log('Cancelled.');
      process.exit(0);
    }
  }

  // Install where git ACTUALLY reads this repo's hooks (a repo-local
  // core.hooksPath — Husky / lefthook / .githooks — wins over the default
  // .git/hooks, which git ignores in that case). The shared composer preserves
  // any foreign post-commit and never touches sibling hook types (pre-commit …).
  let res: ReturnType<typeof installIntoRepo>;
  try {
    res = installIntoRepo(process.cwd(), { section });
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  console.log(`\n  Hook ${res.action}: ${res.hookPath}`);
  if (path.resolve(res.hooksDir) !== path.resolve(path.join(gitDir, 'hooks'))) {
    console.log(`  (this repo uses core.hooksPath ${res.hooksDir} — installed there so git runs it)`);
  }
  console.log('\n  Your commits in this repo now create proof and mint PVT once.\n');
  printEnvHint();

  console.log('  Tip: Run with --global to cover every repo on this machine.');
  console.log('');
  console.log('  Disable temporarily: export PROVIAN_DISABLE_HOOK=1');
  console.log('  Uninstall:           npx @provian/agent-sdk@latest setup-hook --remove\n');
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

function removeHookFromDir(hooksDir: string, label: string): boolean {
  const hookPath = path.join(hooksDir, 'post-commit');
  if (!fs.existsSync(hookPath)) {
    console.log(`No post-commit hook found at ${hooksDir}. Nothing to remove.`);
    return false;
  }

  const existing = fs.readFileSync(hookPath, 'utf-8');
  const { before, after, found } = extractProvianSection(existing);

  if (!found) {
    console.log(`No Provian hook section found in ${hookPath}. Nothing to remove.`);
    return false;
  }

  const remaining = (before + '\n' + after).trim();

  if (!remaining || remaining === '#!/bin/sh') {
    fs.unlinkSync(hookPath);
    console.log(`Removed: ${hookPath}`);
  } else {
    fs.writeFileSync(hookPath, remaining + '\n', { mode: 0o755 });
    console.log(`Removed Provian section from: ${hookPath}`);
  }

  console.log(`Provian PE hook uninstalled (${label}).`);
  return true;
}

async function removeGlobal(): Promise<void> {
  const res = uninstallGlobal();
  if (res.removed.length === 0) console.log(`No Provian hooks found in ${GLOBAL_HOOKS_DIR}.`);
  else console.log(`Removed the Provian hooks from ${GLOBAL_HOOKS_DIR}.`);
  if (res.unusablePrior) console.log('The saved previous core.hooksPath is not a usable path; it was not restored.');
  if (res.restored !== null) console.log(`Restored core.hooksPath to: ${res.restored}`);
  else if (res.unset) console.log('Unset git config --global core.hooksPath');
  if (res.kept.length > 0) {
    console.log(`Your own hooks that were in it are still in ${path.join(GLOBAL_HOOKS_DIR, '.user-hooks')}: ${res.kept.join(', ')}`);
  }
  console.log('Provian PE hook uninstalled (global).');
}

async function removeLocal(): Promise<void> {
  const gitDir = findGitDir(process.cwd());
  if (!gitDir) {
    console.error('Error: No .git directory found.');
    process.exit(1);
  }

  // Symmetric with installLocal: remove from the ACTIVE hooks dir git reads
  // for this repo (a repo-local core.hooksPath like `.githooks`), else `.git/hooks`.
  removeHookFromDir(repoActiveHooksDir(process.cwd()) ?? path.join(gitDir, 'hooks'), 'local');
}

async function removeAuto(): Promise<void> {
  // Auto-detect: check global first, then local
  const globalHookPath = path.join(GLOBAL_HOOKS_DIR, 'post-commit');
  const hasGlobal = fs.existsSync(globalHookPath) &&
    fs.readFileSync(globalHookPath, 'utf-8').includes(START_MARKER);

  const gitDir = findGitDir(process.cwd());
  const hasLocal = gitDir && (() => {
    // The ACTIVE hooks dir, not always `.git/hooks` — else a `.githooks`
    // repo's installed hook is invisible to auto-remove.
    const activeDir = repoActiveHooksDir(process.cwd()) ?? path.join(gitDir, 'hooks');
    const localHookPath = path.join(activeDir, 'post-commit');
    return fs.existsSync(localHookPath) &&
      fs.readFileSync(localHookPath, 'utf-8').includes(START_MARKER);
  })();

  if (hasGlobal && hasLocal) {
    console.log('Found Provian hooks in both global and local locations.');
    const answer = await prompt('  Remove [1] Global  [2] Local  [3] Both? ');
    if (answer === '1') await removeGlobal();
    else if (answer === '2') await removeLocal();
    else if (answer === '3') {
      await removeGlobal();
      await removeLocal();
    } else {
      console.log('Cancelled.');
    }
  } else if (hasGlobal) {
    await removeGlobal();
  } else if (hasLocal) {
    await removeLocal();
  } else {
    console.log('No Provian hook found (checked global and local). Nothing to remove.');
  }
}

// ---------------------------------------------------------------------------
// Interactive mode selector
// ---------------------------------------------------------------------------

async function interactiveInstall(): Promise<void> {
  console.log('\n  How would you like to install?\n');
  console.log('    [1] Global (recommended) - every repo on this machine, one-time setup');
  console.log('    [2] This repo only - just the current git repository\n');

  const answer = await prompt('  Choose [1/2]: ');

  if (answer === '1' || answer === '') {
    await installGlobal(false);
  } else if (answer === '2') {
    await installLocal(false);
  } else {
    console.log('Cancelled.');
    process.exit(0);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const hasGlobal = args.includes('--global');
  const hasLocal = args.includes('--local');
  const hasRemove = args.includes('--remove');
  const skipConfirm = args.includes('--yes') || args.includes('-y');

  if (hasRemove) {
    if (hasGlobal) {
      await removeGlobal();
    } else if (hasLocal) {
      await removeLocal();
    } else {
      await removeAuto();
    }
    return;
  }

  if (hasGlobal) {
    await installGlobal(skipConfirm);
  } else if (hasLocal) {
    await installLocal(skipConfirm);
  } else if (skipConfirm) {
    // --yes without explicit mode defaults to global
    await installGlobal(true);
  } else {
    // No flags: interactive mode
    await interactiveInstall();
  }
}

if (isDirectCliEntry(module)) void main().catch(err => {
  console.error(`Unexpected error: ${err}`);
  process.exit(1);
});
