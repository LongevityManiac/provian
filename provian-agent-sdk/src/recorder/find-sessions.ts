/** Read old sessions without starting a witness, advancing a cursor or asking which programs ran. */
import { createHash, type Hash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { aiToolsForStore, KNOWN_AI_TOOLS } from '../observer/ai-tools';
import { ProgramWitnessRegistry } from '../observer/program-witness';
import {
  defaultSessionRoots, grokBuildAgentHostSessionsDir, grokBuildDesktopStores, PROVIDER_SESSION_MAX_RECORD_BYTES,
  recordTime, RESPONSE_SETTLE_MS, SKIP_DIRS, storeNamedFor,
} from '../observer/plugins/transcript/ProviderSessionPlugin';
import { readProviderRecord, type ProviderFormat } from '../observer/plugins/transcript/provider-formats';
import { withReadOnlyDb } from '../observer/plugins/transcript/record-store';
import { runningTotal } from './codex-file';
import type { SessionActivity } from './session-activity';

type Store = { file: string; label: string; table?: 'desktop' | 'host' };
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
function parse(text: string): Obj | null {
  try { const o: unknown = JSON.parse(text); return object(o) ? o : null; } catch { return null; }
}

/** Yield during discovery too, including in folders with no sessions. Never follow a directory link. */
export function* sessionStores(home: string, unreadable: () => void): Generator<Store | null> {
  const env = home === os.homedir() ? process.env : { APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') };
  const roots = defaultSessionRoots(home, process.platform, env);
  const host = grokBuildAgentHostSessionsDir(home);
  const seen = new Set<string>();
  // Only the program directory names the tool. A Windows home can itself be
  // under AppData (for example in a temporary profile).
  const labelOf = (name: string) => name.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  function* walk(dir: string, depth: number, label?: string): Generator<Store | null> {
    let folder: fs.Dir;
    try { folder = fs.opendirSync(dir); } catch { unreadable(); return; }
    try {
      for (;;) {
        let e;
        try { e = folder.readSync(); } catch { unreadable(); return; }
        if (!e) break;
        yield null;
        const file = path.join(dir, e.name);
        if (e.isDirectory() && depth < 7 && !SKIP_DIRS.has(e.name)) {
          if (!label && path.basename(dir) === '.local') {
            if (e.name === 'state' || e.name === 'share') yield* walk(file, depth + 1);
            continue;
          }
          const name = label ?? labelOf(e.name);
          if (aiToolsForStore([name]).length) yield* walk(file, depth + 1, name);
        } else if (e.isFile() && !seen.has(file)) {
          if (file.endsWith('.jsonl') && label) { seen.add(file); yield { file, label }; }
          if (e.name === 'session.sqlite' && path.relative(host, path.dirname(dir)) === '') yield { file, label: 'grok-build', table: 'host' };
        }
      }
    } finally { folder.closeSync(); }
  }
  for (const file of grokBuildDesktopStores(home, process.platform, env)) {
    try {
      if (fs.existsSync(file) && fs.lstatSync(file).isFile()) yield { file, label: 'grok-build', table: 'desktop' };
    } catch { unreadable(); }
  }
  for (const root of roots) {
    const top = path.basename(root);
    if (!top.startsWith('.') || path.dirname(root) !== home || top === '.config' || top === '.local') {
      if (fs.existsSync(root)) yield* walk(root, 0);
    } else {
      const label = labelOf(top);
      if (aiToolsForStore([label]).length) yield* walk(root, 0, label);
    }
  }
  const registry = new ProgramWitnessRegistry(path.join(home, '.provian', 'program-witnesses.json'));
  let programs: ReturnType<ProgramWitnessRegistry['programs']>;
  try { programs = registry.programs(); } catch { unreadable(); return; }
  for (const p of programs) {
    if (!p.session) continue;
    const names = [p.program, ...(p.processNames ?? [])].map(n => n.toLowerCase().replace(/[^a-z0-9_-]+/g, '-'));
    const tool = KNOWN_AI_TOOLS.find(t => storeNamedFor(t.stores, names));
    if (tool) yield* walk(p.session.root, 0, tool.stores[0]);
  }
}

const MAX = PROVIDER_SESSION_MAX_RECORD_BYTES;
/** Fixed reads, including while skipping an oversized line. A file may still be growing. */
function* lines(fd: number, size: number): Generator<{ text: string; pos: number; end: number } | null> {
  const chunks: Buffer[] = [];
  let pos = 0;
  for (let base = 0; base < size;) {
    const buf = Buffer.allocUnsafe(Math.min(size - base, 64 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, base);
    if (!n) break;
    for (let i = 0; i < n;) {
      const nl = buf.subarray(0, n).indexOf(10, i);
      const stop = nl < 0 ? n : nl;
      if (base + stop - pos <= MAX) chunks.push(buf.subarray(i, stop));
      if (nl < 0 && base + n < size) break;
      const end = base + stop + (nl < 0 ? 0 : 1);
      if (base + stop - pos <= MAX) yield { text: (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString(), pos, end };
      chunks.length = 0;
      pos = end;
      i = stop + 1;
    }
    base += n;
    yield null;
  }
}

/** Codex can copy a whole parent under new times. Find the child's own settings in slices. */
function* forkStart(fd: number, size: number, id: string): Generator<void, number> {
  let previous: number | null = null, pause = Infinity;
  for (const line of lines(fd, size)) {
    yield;
    if (!line) continue;
    const record = parse(line.text), at = recordTime(record);
    if (at !== null) {
      if (previous !== null && at - previous >= 1000) pause = Math.min(line.pos, pause);
      previous = at;
    }
    const p = record?.payload;
    if (object(p) && p.type === 'thread_settings_applied' && p.thread_id === id) return line.end;
  }
  return pause;
}

interface ResponseParts {
  format: ProviderFormat; provider: string; item: boolean; responseId: string | null;
  input: number | null; output: number | null; model: string | null; cwd: string | null;
  position: number; start: number; end: number; hash: Hash;
}

function* readFile({ file, label }: Store, activity: SessionActivity, since: number, until: number): Generator<void> {
  const source = createHash('sha256').update(file).digest('hex');
  const fd = fs.openSync(file, 'r');
  let open: ResponseParts | undefined, model: string | null = null, cwd: string | null = null;
  const close = (): void => {
    if (open) activity.response(source, { ...open, digest: open.hash.digest('hex') });
    open = undefined;
  };
  const history = { meta: null as Obj | null, ownFrom: 0, usage: { byId: false, total: null as string | null } };
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    const size = stat.size;
    for (const line of lines(fd, size)) {
      yield;
      if (!line) continue;
      const record = parse(line.text);
      if (!record) continue;
      if (line.pos === 0 && label === 'codex' && record.type === 'session_meta') {
        history.meta = record;
        const p = record.payload;
        if (object(p) && typeof p.id === 'string' && (p.forked_from_id || typeof p.subagent_history_start_ordinal === 'number')) {
          history.ownFrom = yield* forkStart(fd, size, p.id);
        }
      }
      if (line.pos < history.ownFrom) continue;
      const reading = readProviderRecord(record);
      const at = recordTime(record);
      // Only the session's metadata can place work. A path in a tool call or its output cannot.
      const meta = object(record.payload) && (record.type === 'session_meta' || record.type === 'turn_context') ? record.payload : record;
      if (typeof meta.cwd === 'string' && meta.cwd !== cwd) {
        close();
        cwd = meta.cwd;
      }
      if (reading.kind === 'other') model = reading.model ?? model;
      if (reading.kind === 'response') model = reading.response.model ?? model;
      if (at === null || at >= until) continue;
      if (at < since) {
        // A Codex rate-limit update can repeat the last total from before the search.
        if (label === 'codex') {
          if (record.type === 'token_usage_record') history.usage.byId = true;
          history.usage.total = runningTotal(record) ?? history.usage.total;
        }
        continue;
      }
      if (reading.kind === 'response' && open) {
        const r = reading.response;
        if (open.format !== r.format || (r.responseId ? r.responseId !== open.responseId : !r.item || !open.item || open.responseId !== null)) close();
      }
      activity.record({ source, file, label, position: line.pos, record, at, again: false, calls: [], cwd, model, history });
      if (reading.kind === 'other') {
        if (reading.boundary && open?.item) close();
        continue;
      }
      if (reading.kind === 'usage') {
        if (open && open.input === null && open.output === null) { open.input = reading.inputTokens; open.output = reading.outputTokens; }
        continue;
      }
      const r = reading.response;
      open ??= {
        format: r.format, provider: r.provider, responseId: r.responseId, item: r.item, position: line.pos,
        start: at, end: at, cwd, model, input: null, output: null, hash: createHash('sha256').update(r.provider + '\0' + r.format + '\0'),
      };
      open.hash.update(line.text).update('\n');
      open.end = Math.max(open.end, at);
      open.model = r.model ?? open.model ?? model;
      open.input = r.inputTokens ?? open.input;
      if (r.outputTokens !== null) open.output = Math.max(r.outputTokens, open.output ?? 0);
      if (!r.item && !r.responseId) close();
    }
    close();
  } finally { fs.closeSync(fd); }
}

function valueText(value: unknown): string {
  return typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString() : '';
}

/** Page by rowid, closing SQLite before yielding. The agent host points to messages by blob id. */
function* readTable({ file, table }: Store, activity: SessionActivity, since: number, until: number): Generator<void> {
  const desktop = table === 'desktop';
  let after = 0;
  const updated = desktop ? null : withReadOnlyDb(file, h => {
    const row = h.prepare("SELECT value FROM ItemTable WHERE key = 'agentHost:listingProjection' AND length(value) <= 262144").all()[0];
    return object(row) ? parse(valueText(row.value))?.updatedAtMs : null;
  });
  for (;;) {
    const rows = withReadOnlyDb(file, h => {
      const page = h.prepare('SELECT rowid AS n, key, CASE WHEN length(value) <= ? AND key LIKE ? THEN value END AS v FROM cursorDiskKV WHERE rowid > ? ORDER BY rowid LIMIT 8')
        .all(desktop ? MAX : 64, desktop ? 'bubbleId:%' : 'agentHost:prompt:%', after).filter(object);
      if (!desktop) {
        const blob = h.prepare('SELECT value FROM cursorDiskKV WHERE key = ? AND length(value) <= ?');
        for (const row of page) {
          if (!String(row.key).startsWith('agentHost:prompt:')) continue;
          const ref = row.v instanceof Uint8Array && row.v.length === 32 ? Buffer.from(row.v).toString('hex') : row.v;
          if (typeof ref !== 'string' || !/^[a-f0-9]{64}$/i.test(ref)) continue;
          const data = blob.all('agentKv:blob:' + ref.toLowerCase(), MAX)[0];
          row.v = object(data) ? data.value : null;
        }
      }
      return page;
    });
    if (!rows.length) break;
    for (const row of rows) {
      yield;
      after = Number(row.n);
      if (typeof row.key !== 'string' || !row.key.startsWith(desktop ? 'bubbleId:' : 'agentHost:prompt:')) continue;
      const record = parse(valueText(row.v));
      if (!record) continue;
      if (!desktop && typeof updated === 'number') record.agentHostUpdatedAtMs = updated;
      activity.desktop({ db: file, bubbleKey: desktop ? row.key : undefined, record, reading: readProviderRecord(record),
        own: recordTime(record), live: at => at >= since && at < until, settleMs: RESPONSE_SETTLE_MS });
    }
  }
}

export function* readStore(store: Store, activity: SessionActivity, since: number, until: number): Generator<void> {
  let n = 0;
  for (const _ of (store.table ? readTable : readFile)(store, activity, since, until)) {
    if (++n % 128 === 0) activity.flush(true);
    yield;
  }
  activity.flush(true);
}
