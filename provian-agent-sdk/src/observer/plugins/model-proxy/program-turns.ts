/** One completed tool-calling model response, witnessed by the proxy alone. */
import path from 'path';
import os from 'os';
import fs from 'fs';
import type { PluginPE } from '../../types';
import type { ModelTurnObservation, RequestToolSchemas } from './parse';
import type { OriginWitness } from '../../../input-origins';
import { hash, writeLocal } from '../../program-witness';
import { classifyModelTurn } from './turn-pe';
import { ledgerBeside, responseClaimKeys, type TurnLedger } from '../../turn-ledger';
import { turnLineageMarkers } from '../../turn-lineage';
import { hostName } from '../transcript/provider-formats';

/**
 * The program that hosted a request, as the request names it, the same name the program's session
 * store gives (kept on this machine only): Claude Code's user agent carries its entrypoint
 * (`claude-cli/<version> (external, claude-desktop, …)`), Codex's `originator` header its originator.
 * The desktop-chat lane reads it, so an exchange in a provider's desktop app mints as its tool turns or
 * as a chat, never as both. Null when the request names none.
 */
export function requestHost(headers: Readonly<Record<string, string | readonly string[] | undefined>>): string | null {
  const one = (v: string | readonly string[] | undefined): string | null => typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null;
  const ua = one(headers['user-agent']);
  const m = ua ? /^claude-cli\/\S+ \(external, ([^,)]+)/.exec(ua) : null;
  if (m) return hostName(m[1].trim());
  return hostName(one(headers['originator']));
}

interface Journal { serial: number; pending: Record<string, PluginPE>; responses: Record<string, boolean> }
export class ProgramProxyTurns {
  private state: Journal;
  private queue: PluginPE[];
  constructor(private readonly file = path.join(os.homedir(), '.provian', 'program-proxy-responses.json'), private readonly ledger: () => TurnLedger = ledgerBeside(file)) {
    this.state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Journal : { serial: 0, pending: {}, responses: {} };
    this.queue = Object.values(this.state.pending);
  }
  private save(): void { writeLocal(this.file, this.state); }
  observe(program: string, obs: ModelTurnObservation, ctx: { start: number; end: number; witness: OriginWitness | null; schemas?: RequestToolSchemas; digest: string; host?: string | null }): void {
    const response = obs.responseId ? hash(program + ':' + obs.provider + ':' + obs.responseId) : null;
    if (response && this.state.responses[response]) return;
    const cls = classifyModelTurn(obs, { witness: ctx.witness, toolSchemas: ctx.schemas, responseDigest: ctx.digest,
      windowStart: ctx.start, windowEnd: Math.max(ctx.end, ctx.start + 1), durationMs: Math.max(1, ctx.end - ctx.start) });
    if (cls.kind !== 'tool_pe') return;
    // ID-less network responses are distinct occurrences. Durable pending state owns retries of delivery.
    const key = 'pr_' + (response ?? hash(program + ':' + ++this.state.serial + ':' + ctx.start));
    // One response mints once on this machine, whichever lane sees it: a response a session-file lane
    // already claimed is not emitted again. The relay turn id is the cross-lane call-id anchor when the
    // response carries call ids, so the relay's per-actor turn mint-once catches the rest.
    const callIds = obs.toolCalls.map(c => c.id).filter((id): id is string => !!id);
    const claimKeys = responseClaimKeys(obs.provider, obs.responseId, callIds);
    const turnId = callIds.length ? cls.turnId : key;
    if (!this.ledger().claim(claimKeys.length ? claimKeys : ['p:' + key], { turn_id: turnId, at: ctx.end, provider: obs.provider, host: ctx.host ?? null, ...turnLineageMarkers(obs.toolCalls, null) })) {
      if (response) { this.state.responses[response] = true; this.save(); }
      return;
    }
    const pe: PluginPE = { ...cls.pe, idempotencyKey: key, identityDecided: true,
      metadata: { ...cls.pe.metadata, program, turn_id: turnId, capture_unit: 'model_response' }, occurredAtMs: ctx.end };
    if (response) this.state.responses[response] = true;
    this.state.pending[key] = pe; this.save(); this.queue.push(pe);
    this.ledger().settle(turnId);
  }
  drain(): PluginPE[] { const q = this.queue; this.queue = []; return q; }
  commit(pe: PluginPE, failed: boolean): void {
    if (failed) { this.queue.push(pe); return; }
    if (pe.idempotencyKey) delete this.state.pending[pe.idempotencyKey]; this.save();
  }
}
