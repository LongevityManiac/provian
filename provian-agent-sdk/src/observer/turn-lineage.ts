/**
 * Commit lineage: which witnessed AI turns produced a commit.
 *
 * A turn is in a commit's lineage when it happened after the repository's previous commit (at most
 * LINEAGE_MAX_LOOKBACK_MS back) and up to the commit, and either one of its tools named a file the
 * commit changed or it ran inside the repository. Both tests compare device-keyed MACs, so the
 * ledger never holds a plaintext path; the commit's PE carries only the turn ids.
 */
import path from 'path';
import { privateIdentifierMac } from './origin-privacy';
import type { TurnLedger, TurnRecord } from './turn-ledger';

export const LINEAGE_FILE_TAG = 'lineage_file';
export const LINEAGE_DIR_TAG = 'lineage_dir';
export const LINEAGE_MAX_TURNS = 64;
export const LINEAGE_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const FILE_KEYS = ['file_path', 'notebook_path', 'path', 'filename', 'file', 'target_file', 'filePath', 'absolute_path'];
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

function mac(tag: string, value: string): string | null {
  try { return privateIdentifierMac(tag, value); } catch { return null; }
}
const resolveFrom = (cwd: string | null, p: string): string | null =>
  path.isAbsolute(p) ? path.normalize(p) : cwd && path.isAbsolute(cwd) ? path.resolve(cwd, p) : null;

/** Plain file paths a tool call's arguments name (read locally, never stored or sent). */
export function toolCallFilePaths(input: unknown): string[] {
  const out: string[] = [];
  if (typeof input === 'string') {
    for (const m of input.matchAll(PATCH_FILE_RE)) out.push(m[1].trim());
    return out;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const args = input as Record<string, unknown>;
  for (const k of FILE_KEYS) if (typeof args[k] === 'string' && (args[k] as string).length < 4096) out.push(args[k] as string);
  for (const k of ['input', 'patch']) if (typeof args[k] === 'string') for (const m of (args[k] as string).matchAll(PATCH_FILE_RE)) out.push(m[1].trim());
  return out;
}

/** The ledger markers of one turn: its files and its working directory with every ancestor. */
export function turnLineageMarkers(calls: ReadonlyArray<{ input: unknown }>, cwd: string | null): { files: string[]; dirs: string[] } {
  const files = new Set<string>(), dirs = new Set<string>();
  for (const call of calls) for (const p of toolCallFilePaths(call.input)) {
    const abs = resolveFrom(cwd, p); const m = abs ? mac(LINEAGE_FILE_TAG, abs) : null;
    if (m) files.add(m);
  }
  if (cwd && path.isAbsolute(cwd)) {
    let dir = path.normalize(cwd);
    for (let i = 0; i < 64; i++) {
      const m = mac(LINEAGE_DIR_TAG, dir); if (m) dirs.add(m);
      const up = path.dirname(dir); if (up === dir) break; dir = up;
    }
  }
  return { files: [...files].slice(0, 200), dirs: [...dirs] };
}

/** The ids of the ledger's turns that produced this commit, newest first, at most LINEAGE_MAX_TURNS. */
export function commitLineage(
  turns: readonly TurnRecord[],
  commit: { repoRoot: string; changedFiles: readonly string[]; sinceMs: number | null; atMs: number },
): string[] {
  const floor = Math.max(commit.sinceMs ?? -Infinity, commit.atMs - LINEAGE_MAX_LOOKBACK_MS);
  const root = path.normalize(commit.repoRoot);
  const repoMac = mac(LINEAGE_DIR_TAG, root);
  const fileMacs = new Set(commit.changedFiles.map(f => mac(LINEAGE_FILE_TAG, path.join(root, f))).filter((m): m is string => !!m));
  const out: string[] = [];
  for (const t of [...turns].reverse()) {
    if (t.at <= floor || t.at > commit.atMs + 60_000) continue;
    if ((repoMac && t.dirs.includes(repoMac)) || t.files.some(f => fileMacs.has(f))) {
      if (!out.includes(t.turn_id)) out.push(t.turn_id);
      if (out.length >= LINEAGE_MAX_TURNS) break;
    }
  }
  return out;
}

/** The lineage metadata for a commit PE, read from the machine's ledger (empty when no turn produced it). */
export function commitLineageMetadata(ledger: TurnLedger, commit: Parameters<typeof commitLineage>[1]): { lineage_turn_ids: string[] } | Record<string, never> {
  ledger.reload();
  const ids = commitLineage(ledger.turns(), commit);
  return ids.length ? { lineage_turn_ids: ids } : {};
}

const HEX_SHA = /^[0-9a-fA-F]{7,64}$/;
/**
 * A commit's lineage read straight from git and the machine's ledger: its changed files, its time
 * and its parent's time. Git runs as argv (no shell) and only on hex object names. Never throws.
 */
export function gitCommitLineage(ledger: TurnLedger, repoRoot: string, commitSha: string): { lineage_turn_ids: string[] } | Record<string, never> {
  try {
    if (!HEX_SHA.test(commitSha) || !path.isAbsolute(repoRoot)) return {};
    // Lazy import keeps this module free of child_process for its pure callers.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { execFileSync } = require('../quiet-child') as typeof import('../quiet-child');
    const git = (...args: string[]): string => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const atMs = Number(git('log', '-1', '--format=%ct', commitSha)) * 1000;
    if (!Number.isFinite(atMs) || atMs <= 0) return {};
    let sinceMs: number | null = null, changed: string[] = [];
    try {
      const parent = git('rev-parse', `${commitSha}^`);
      if (HEX_SHA.test(parent)) {
        const t = Number(git('log', '-1', '--format=%ct', parent)) * 1000;
        if (Number.isFinite(t) && t > 0) sinceMs = t;
        changed = git('diff', '--name-only', parent, commitSha).split('\n').filter(Boolean);
      }
    } catch {
      changed = git('show', '--name-only', '--format=', commitSha).split('\n').filter(Boolean);
    }
    return commitLineageMetadata(ledger, { repoRoot, changedFiles: changed.slice(0, 500), sinceMs, atMs });
  } catch { return {}; }
}
