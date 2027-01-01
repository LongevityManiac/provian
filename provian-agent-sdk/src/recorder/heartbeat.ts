/**
 * The status message: what a recorder says every five minutes to an app the person lets see it, so the
 * app can tell a quiet computer from one that is not recording. The format is in docs/RECORDER.md.
 *
 * It holds only what the recorder knows: whether it is reading sessions and since when, which AI tools it
 * found and whether it can read them, and what was dropped or could not be read. A program it does not
 * know by name is `other`: the name a person gave one may be a client's.
 */
import { sign } from 'crypto';
import fs from 'fs';
import path from 'path';
import { KNOWN_AI_TOOLS, aiToolsForStore } from '../observer/ai-tools';
import { UNREAD_MIN_MS, UNREAD_RECORDS_MIN, storeNamedFor } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { TOOL_WITNESS_IDLE_MS } from '../observer/transcript-health';
import { loadOrCreateRequestKey, requestKeyPath, type RequestKey } from '../request-key';
import { loadBoundAgentCredentialsFile } from '../scripts/agent-credentials-file';
import { publishedDirectory } from '../web-bot-auth';
import { proofSince } from './proof';
import { ALL_SESSIONS_STATE, OTHER_LANES_STATE, uncountedPrograms } from './session-reader';
import { toolNameOf } from './session-activity';

export interface RecorderSource {
  /** The AI tool, as reports name it, or `other`. */
  readonly tool: string;
  /** Whether the recorder reads its sessions. */
  readonly covered: boolean;
}

/** What is POSTed to an app's `status_url`. */
export interface RecorderHeartbeat {
  readonly v: 1;
  readonly connection_id: string;
  readonly seq: number;
  readonly sent_at_ms: number;
  readonly recorder_version: string;
  /** What the person calls this computer. */
  readonly name?: string;
  /** The public host name of this computer's own agent. Only with `agent_proof`. */
  readonly agent_host?: string;
  readonly agent_proof?: { readonly keyid: string; readonly signature: string };
  readonly recording: {
    readonly on: boolean;
    /** When the unbroken stretch of recording began, or null while it is off. */
    readonly since_ms: number | null;
    readonly sources: readonly RecorderSource[];
  };
  /** Actions this app was to get and never will, since the person last let it see actions. */
  readonly dropped: { readonly actions: number };
  /** Tool-call records of the tools marked not covered that the recorder could not read. */
  readonly unread: { readonly records: number };
}

interface ReaderState {
  files?: Record<string, { label?: string }>;
  tables?: Record<string, { label?: string }>;
  toolWitness?: Record<string, { lastReadAt?: number; unread?: number; unreadSince?: number; unreadLastAt?: number; skipped?: number; skippedAt?: number }>;
  unreadable?: string[];
  unlistedAt?: number;
}

/** The AI tools found here, and whether their sessions are read, from what the session readers last wrote down. */
export function recorderSources(dir: string, now: number): { sources: RecorderSource[]; unread: number } {
  const provian = path.dirname(dir);
  const files = proofSince(dir) === null
    ? [path.join(dir, ALL_SESSIONS_STATE)]
    : [path.join(provian, 'provider-session-state.json'), path.join(dir, OTHER_LANES_STATE)];
  const covered = new Map<string, boolean>();
  let unread = 0;
  for (const file of files) {
    let s: ReaderState;
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')) as ReaderState; } catch { continue; }
    for (const f of [...Object.values(s.files ?? {}), ...Object.values(s.tables ?? {})]) {
      const tool = typeof f.label === 'string' ? aiToolsForStore([f.label])[0] : undefined;
      if (tool && !covered.has(toolNameOf(tool))) covered.set(toolNameOf(tool), true);
    }
    for (const [tool, w] of Object.entries(s.toolWitness ?? {})) {
      if (w.skipped && w.skippedAt !== undefined && now - w.skippedAt <= TOOL_WITNESS_IDLE_MS) {
        covered.set(toolNameOf(tool), false);
        unread += w.skipped;
      }
      const records = w.unread ?? 0;
      if (records < UNREAD_RECORDS_MIN || w.lastReadAt === undefined || now - w.lastReadAt > TOOL_WITNESS_IDLE_MS) continue;
      if ((w.unreadLastAt ?? 0) - (w.unreadSince ?? Infinity) < UNREAD_MIN_MS) continue;
      covered.set(toolNameOf(tool), false);
      unread += records;
    }
    for (const tool of s.unreadable ?? []) covered.set(toolNameOf(tool), false);
    // Sessions of a program that is no AI tool the recorder knows: seen at work, and not counted.
    if (s.unlistedAt !== undefined && now - s.unlistedAt <= TOOL_WITNESS_IDLE_MS) covered.set('other', false);
  }
  for (const p of uncountedPrograms(dir)) {
    const known = KNOWN_AI_TOOLS.find((t) => t.tool === p.program.toLowerCase() || storeNamedFor(t.stores, [p.program.toLowerCase()]));
    covered.set(known ? toolNameOf(known.tool) : 'other', false);
  }
  return { sources: [...covered].map(([tool, c]) => ({ tool, covered: c })).sort((a, b) => a.tool.localeCompare(b.tool)), unread };
}

/** The text an agent's key signs, so an app can tell that the agent at `host` is behind this connection. */
export function agentProofText(p: { app: string; connectionId: string; connectionKey: string; host: string; seq: number; sentAtMs: number }): string {
  return [
    'provian-recorder-status-v1', `app: ${p.app}`, `connection_id: ${p.connectionId}`, `connection_key: ${p.connectionKey}`,
    `agent_host: ${p.host}`, `seq: ${p.seq}`, `sent_at_ms: ${p.sentAtMs}`,
  ].join('\n');
}

/**
 * This computer's own agent, when it published its request key on its host name and holds that key here.
 * Nothing is made or published by asking, and any doubt means no agent is named.
 */
export function localAgent(dir: string, now: number): { host: string; key: RequestKey } | null {
  try {
    const provian = path.dirname(dir), home = path.dirname(provian);
    const file = path.join(provian, 'agent-credentials.json');
    if (path.basename(provian) !== '.provian' || !fs.existsSync(file)) return null;
    const wallet = loadBoundAgentCredentialsFile(file)?.wallet_id;
    if (!wallet || !fs.existsSync(requestKeyPath(wallet, home))) return null;
    const published = publishedDirectory(wallet, { home });
    if (!published || published.expires_at * 1000 <= now) return null;
    const key = loadOrCreateRequestKey(wallet, { home });
    return published.keys.includes(key.thumbprint) ? { host: published.host, key } : null;
  } catch { return null; }
}

/** One status message. The key that signs the request is the connection's own; `agent` adds its proof. */
export function heartbeatOf(p: {
  app: string; connectionId: string; connectionKey: string; seq: number; at: number; version: string; name?: string;
  recording: { on: boolean; since_ms: number | null }; droppedActions: number; dir: string;
}): RecorderHeartbeat {
  const { sources, unread } = recorderSources(p.dir, p.at);
  const agent = localAgent(p.dir, p.at);
  const text = agent && agentProofText({ app: p.app, connectionId: p.connectionId, connectionKey: p.connectionKey, host: agent.host, seq: p.seq, sentAtMs: p.at });
  return {
    v: 1, connection_id: p.connectionId, seq: p.seq, sent_at_ms: p.at, recorder_version: p.version,
    ...(p.name ? { name: p.name } : {}),
    ...(agent && text ? { agent_host: agent.host, agent_proof: { keyid: agent.key.thumbprint, signature: sign(null, Buffer.from(text, 'utf8'), agent.key.privateKey).toString('base64url') } } : {}),
    recording: { on: p.recording.on, since_ms: p.recording.since_ms, sources },
    dropped: { actions: p.droppedActions }, unread: { records: unread },
  };
}
