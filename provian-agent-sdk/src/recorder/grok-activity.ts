/** Desktop chats share a provider store. Only the recorder groups them by composer, including
 * matching messages seen in the agent host. Nothing here feeds the provider's response builder. */
import path from 'path';
import { modelIdOrNull } from '../observer/model-usage';
import { readGrokBuildBubble, type RecordReading } from '../observer/plugins/transcript/provider-formats';
import { rowId, type NewRow, type SessionRow } from './activity-ledger';
import { agentHostFolder, desktopFolder } from './grok-folder';
import { modelLabel } from './labels';
import type { ProjectStore } from './projects';

type Row = Omit<SessionRow, 'w'>;
interface Chat {
  id: string;
  desktop?: string;
  host?: string;
  folder?: string | null;
  model?: string;
  turnStart?: number;
  item?: { id: string; at: number };
}
export interface DesktopRecord {
  db: string;
  /** Absent for the agent host, where each chat has a file of its own. */
  bubbleKey?: string;
  record: unknown;
  reading: RecordReading;
  own: number | null;
  live: (time: number) => boolean;
  settleMs: number;
}
const MAX_CHATS = 5_000, MAX_HELD = 20_000, WAIT_MS = 60_000;
const ms = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export class GrokActivity {
  private readonly chats = new Map<string, Chat>();
  private readonly held = new Map<string, { chat: Chat; until: number; row: Row }>();

  record(input: DesktopRecord, now: number, actions: (at: number, calls: { id: string | null; name: string }[]) => void): void {
    const { db, bubbleKey, own, live } = input;
    if (!input.record || typeof input.record !== 'object' || Array.isArray(input.record)) return;
    const rec = input.record as Record<string, unknown>;
    const desktop = bubbleKey !== undefined;
    // Only require a nonempty suffix. A tool step's key can span several lines.
    const id = desktop ? /^bubbleId:([^:]{1,256}):[\s\S]/.exec(bubbleKey)?.[1] : path.basename(path.dirname(db));
    if (!id) return;
    const fallback = ms(rec.startedAtMs) ? rec.startedAtMs : rec.completedAtMs;
    const at = own ?? (desktop && ms(fallback) ? fallback : null);
    if (at === null || !live(at)) return;
    const chat: Chat = this.chats.get(id) ?? { id };
    this.chats.delete(id);
    this.chats.set(id, chat);
    if (this.chats.size > MAX_CHATS) this.chats.delete(this.chats.keys().next().value!);
    if (desktop && !chat.desktop) { chat.desktop = db; delete chat.folder; }
    if (!desktop) chat.host = db;

    // Some versions put the bubble id only in the key. Decode that shape here alone.
    let reading = input.reading;
    if (desktop && (rec.type === 1 || rec.type === 2) && (typeof rec.bubbleId !== 'string' || typeof rec._v !== 'number')) {
      reading = readGrokBuildBubble(rec);
    }
    const info = rec.modelInfo as { modelName?: unknown } | undefined;
    const model = modelIdOrNull(info?.modelName) ?? (reading.kind === 'response' ? reading.response.model : reading.kind === 'other' ? reading.model : null);
    if (model) chat.model = modelLabel(model);
    const s = rowId('s', 'grok-build', id);
    const where = { s, t: 'grok-build', ...(chat.model ? { m: chat.model } : {}) };
    const keep = (row: Row): void => {
      if (this.held.has(row.id)) return;
      this.held.set(row.id, { chat, row, until: now + WAIT_MS });
      if (this.held.size > MAX_HELD) this.held.delete(this.held.keys().next().value!);
    };

    // The host's listing time stands for a response only. It is not a new step in a mirrored chat.
    if (desktop) {
      const times = [at];
      const created = typeof rec.createdAt === 'string' ? Date.parse(rec.createdAt) : null;
      for (const time of [created, rec.startedAtMs, rec.completedAtMs]) if (ms(time) && live(time)) times.push(time);
      if (rec.type === 1) chat.turnStart = Math.min(...times);
      const start = ms(rec.startedAtMs) ? rec.startedAtMs : at;
      if (!ms(rec.completedAtMs) && ms(rec.thinkingDurationMs) && live(start) && live(start + rec.thinkingDurationMs)) times.push(start + rec.thinkingDurationMs);
      if (ms(rec.turnDurationMs) && chat.turnStart !== undefined && live(chat.turnStart + rec.turnDurationMs)) times.push(chat.turnStart + rec.turnDurationMs);
      // Keep intermediate moments too. They matter when a gap is longer than five minutes.
      for (const time of new Set(times)) keep({ k: 'e', id: rowId('step', s, time), at: time, ...where });
    }
    if (reading.kind !== 'response') {
      if (reading.kind === 'other' && (reading.boundary || rec.type === 1)) delete chat.item;
      return;
    }
    const r = reading.response;
    if (r.calls.length) actions(at, r.calls);
    // The two stores name the same response by the same provider id. Calls saved one at
    // a time without that id belong together until a boundary in this chat or a quiet gap.
    let response = r.responseId ? rowId('r', r.provider, r.responseId) : rowId('grok-call', s, r.calls[0]?.id ?? bubbleKey ?? at);
    if (r.item && !r.responseId) {
      if (chat.item && now - chat.item.at < input.settleMs) response = chat.item.id;
      chat.item = { id: response, at: now };
    } else delete chat.item;
    keep({ k: 'r', id: response, at, ...where });
  }

  /** Retry only while there are rows waiting on a missing header. Never retain a raw message. */
  flush(rows: NewRow[], projects: Pick<ProjectStore, 'match'>, now: number, all: boolean): void {
    if (!this.held.size) return;
    const projectsByChat = new Map<Chat, string | null>();
    for (const [id, { chat, row, until }] of this.held) {
      if (!projectsByChat.has(chat)) {
        if (chat.folder === undefined && chat.desktop) chat.folder = desktopFolder(chat.desktop, chat.id);
        if (chat.folder === undefined && chat.host) chat.folder = agentHostFolder(chat.host, chat.id);
        projectsByChat.set(chat, projects.match(chat.folder ?? null));
      }
      if (chat.folder === undefined && !all && now < until) continue;
      const p = projectsByChat.get(chat);
      rows.push(p ? { ...row, p } : row);
      this.held.delete(id);
    }
  }
}
