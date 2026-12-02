/**
 * The machine's ONE record of the model responses its lanes have witnessed.
 *
 * Every lane that mints a tool-calling model response — the session-file lanes (described and
 * provider-format), the model proxy, OTel — claims the response here before it emits, under every
 * identity the response carries: the provider's response id and each tool-call id. A response
 * another lane already claimed is not emitted again, so one response mints once on this machine
 * whichever lanes see it (the relay's per-actor turn mint-once is the second net).
 *
 * The same record is what a commit's lineage and the desktop-chat lane read: each claimed turn keeps
 * its time, provider, and private (device-keyed MAC) markers of the files its tools touched and the
 * directory it ran in. Nothing here leaves the machine.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { writeLocal } from './program-witness';

export interface TurnRecord {
  turn_id: string;
  at: number;
  provider: string | null;
  /** Device-keyed MACs of the files this turn's tools named. */
  files: string[];
  /** Device-keyed MACs of the turn's working directory and each of its ancestors. */
  dirs: string[];
  /** The program that hosted the session, as its store names it (`claude-desktop`, `cli`, `codex-desktop`, …); kept on this machine only. */
  host?: string | null;
}
interface LedgerState {
  claims: Record<string, number>;
  /** The turn id each claim was made for. */
  owners: Record<string, string>;
  /** Turns whose PE their lane has persisted (time persisted). */
  settled: Record<string, number>;
  turns: TurnRecord[];
}

/** Claims and turns are kept this long; a re-read older than this cannot reach a mint (lanes start at their setup time). */
export const TURN_LEDGER_RETENTION_MS = 40 * 24 * 60 * 60 * 1000;
/** Turns kept for lineage and desktop-chat checks. */
export const TURN_LEDGER_MAX_TURNS = 5000;

export const turnLedgerPath = (home = os.homedir()): string => path.join(home, '.provian', 'model-response-ledger.json');

export function responseClaimKeys(provider: string | null, responseId: string | null, callIds: readonly (string | null | undefined)[]): string[] {
  const keys: string[] = [];
  if (responseId) keys.push(`r:${provider ?? ''}:${responseId}`);
  for (const id of callIds) if (typeof id === 'string' && id.trim()) keys.push(`c:${id.trim()}`);
  return keys;
}

export class TurnLedger {
  private state: LedgerState;
  private dirty = false;
  constructor(private readonly file = turnLedgerPath(), private readonly now: () => number = Date.now) {
    this.state = TurnLedger.load(file);
  }
  private static load(file: string): LedgerState {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LedgerState>;
      const obj = <T>(v: unknown): Record<string, T> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, T> : {});
      return { claims: obj<number>(raw.claims), owners: obj<string>(raw.owners), settled: obj<number>(raw.settled), turns: Array.isArray(raw.turns) ? raw.turns : [] };
    } catch { return { claims: {}, owners: {}, settled: {}, turns: [] }; }
  }
  /** Re-read the file: another process on this machine (the commit hook) may read it, never write it. */
  reload(): void { this.state = TurnLedger.load(this.file); }
  /** True when any of these identities was already claimed. */
  claimed(keys: readonly string[]): boolean { return keys.some(k => this.state.claims[k] !== undefined); }
  /** True when any of these identities was claimed in [fromMs, toMs]. */
  claimedBetween(keys: readonly string[], fromMs: number, toMs: number): boolean {
    return keys.some(k => { const t = this.state.claims[k]; return t !== undefined && t >= fromMs && t <= toMs; });
  }
  /**
   * Claim a response under every identity it carries. Returns false (and claims nothing) when any is
   * already claimed by another turn, or by this turn once its PE was persisted (`settle`): that
   * response was witnessed by another lane or an earlier read. A claim this same turn made and never
   * settled (the lane stopped between claiming and persisting its PE) is the lane's own unfinished
   * work, so it is granted again and the response is not lost.
   */
  claim(keys: readonly string[], turn: TurnRecord): boolean {
    if (!keys.length) return false;
    const held = keys.filter(k => this.state.claims[k] !== undefined);
    if (held.length && (this.state.settled[turn.turn_id] !== undefined || held.some(k => this.state.owners[k] !== turn.turn_id))) return false;
    const at = this.now();
    for (const k of keys) { this.state.claims[k] ??= at; this.state.owners[k] = turn.turn_id; }
    if (!this.state.turns.some(t => t.turn_id === turn.turn_id)) this.state.turns.push(turn);
    this.prune(at);
    this.save();
    return true;
  }
  /** The lane persisted this turn's PE: a later claim of the same response is refused. */
  settle(turnId: string): void {
    this.state.settled[turnId] = this.now();
    this.dirty = true;
    this.save();
  }
  /** Record a turn whose identity a lane decides without claim keys (no response or call id). */
  record(turn: TurnRecord): void { this.state.turns.push(turn); this.prune(this.now()); this.save(); }
  turns(): readonly TurnRecord[] { return this.state.turns; }
  private prune(at: number): void {
    const floor = at - TURN_LEDGER_RETENTION_MS;
    for (const [k, t] of Object.entries(this.state.claims)) if (t < floor) { delete this.state.claims[k]; delete this.state.owners[k]; }
    for (const [k, t] of Object.entries(this.state.settled)) if (t < floor) delete this.state.settled[k];
    this.state.turns = this.state.turns.filter(t => t.at >= floor).slice(-TURN_LEDGER_MAX_TURNS);
    this.dirty = true;
  }
  private save(): void { if (!this.dirty) return; writeLocal(this.file, this.state); this.dirty = false; }
}

let shared: TurnLedger | null = null;
const beside = new Map<string, TurnLedger>();
/** A ledger kept in the same directory as a lane's own state file (one instance per directory). */
export function ledgerBeside(stateFile: string): () => TurnLedger {
  const file = path.join(path.dirname(stateFile), 'model-response-ledger.json');
  // The daemon's own state directory: the one shared instance, never a second copy of the same file.
  if (path.resolve(file) === path.resolve(turnLedgerPath())) return sharedTurnLedger;
  return () => { let l = beside.get(file); if (!l) { l = new TurnLedger(file); beside.set(file, l); } return l; };
}
/** The daemon's one ledger instance (every lane in the process shares it). */
export function sharedTurnLedger(): TurnLedger { return shared ??= new TurnLedger(); }
/** Tests: point the shared ledger at a file. */
export function setSharedTurnLedgerForTests(ledger: TurnLedger | null): void { shared = ledger; }
