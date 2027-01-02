/**
 * Connections: the apps a person connected, and what each is sent.
 *
 * The recorder talks to an app directly. Provian's relay is never involved, and every app is met on the
 * same terms: it publishes `/.well-known/provian-recorder`, shows the person a one-time code, and
 * receives signed requests. The format is in docs/RECORDER.md.
 *
 * Each connection has its own Ed25519 key, made here and kept in `~/.provian/recorder/connections/<app>`
 * (0600). Every request is signed with it (RFC 9421) and leaves through the SDK's egress guard.
 *
 * A report states whole days, never differences: a day sent again replaces what the app had. A report is
 * written to disk before it is sent and sent again unchanged until the app acknowledges its number, so
 * a lost reply is never counted twice and never loses a day.
 */
import fs from 'fs';
import path from 'path';
import { atomicReplacePrivateFile } from '../durable-private-file';
import type { HostResolver } from '../egress-guard';
import { guardedFetcher } from '../guarded-fetch';
import { signRequest } from '../http-signature';
import { withFileLockSync, tryAcquireFileLock } from '../meter/file-lock';
import { generateRequestKey, requestKeyFromPrivate, type RequestKey } from '../request-key';
import { SDK_VERSION } from '../version';
import { newSearch, progress, scratch, search, type FoundDay, type Progress, type Search } from './find';
import { heartbeatOf } from './heartbeat';
import { ACTIVE_GAP_MS, ActivityLedger, dailyActivity, type DayActivity } from './activity-ledger';
import { appendLines, recorderDir, utcDay } from './home';
import { proofSince } from './proof';
import { ProjectStore, RecorderInputError } from './projects';
import type { ActionRow } from './session-activity';

export const RECORDER_WELL_KNOWN = '/.well-known/provian-recorder';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 64 * 1024;
/** Most day rows in one report, and most actions in one request. */
export const REPORT_DAYS_MAX = 200;
export const ACTIONS_MAX = 500;
/** Actions an app has not taken after this long are dropped. */
const ACTIONS_KEPT_MS = 30 * 86_400_000;
const ACTIONS_DAY_MAX_BYTES = 20 * 1024 * 1024;
/** Actions held in memory for an app while its folder can't be written. Older ones are dropped, and counted. */
export const ACTIONS_HELD_MAX = 10_000;

/** What is POSTed to an app's `reports_url`. */
export interface RecorderReport {
  readonly v: 1;
  readonly connection_id: string;
  readonly seq: number;
  readonly sent_at_ms: number;
  readonly recorder_version: string;
  /** When this computer started making Provenance Envelopes, or null while it makes none. */
  readonly proof_since_ms: number | null;
  readonly projects: readonly { readonly ref: string; readonly name: string }[];
  readonly days: readonly DayActivity[];
  readonly found?: readonly FoundDay[];
}

interface ConnectionFile {
  readonly v: 1;
  readonly app: string;
  readonly name: string;
  readonly connection_id: string;
  readonly reports_url: string;
  readonly actions_url?: string;
  readonly status_url?: string;
  readonly account?: string;
  readonly connected_at_ms: number;
  readonly private_key_pem: string;
}

interface Pending { readonly found?: number; readonly seq: number; readonly body: string; readonly days: readonly string[]; readonly projects: string }
interface StateFile {
  checked_ms?: number;
  retry_at_ms?: number;
  found?: boolean;
  find_allowed?: boolean;
  terminal_yes?: boolean;
  find_ids?: string[];
  search?: Search;
  results?: FoundDay[];
  finished?: Progress & { days: number };
  hands_since_ms?: number;
  /** Last save by project, so even a long gap closes the right UTC day. */
  last_save?: Record<string, number>;
  withdrawn?: Record<string, number>;
  corrected?: string[];
  seq: number;
  /** How far of each month's ledger was looked at. */
  read: Record<string, number>;
  /** Days with something the app has not acknowledged. */
  due: string[];
  /** The project list and proof start the app last acknowledged. */
  projects: string;
  pending: Pending | null;
  last_ok_ms: number | null;
  last_error: string | null;
  /** Set while the person lets this app see actions. */
  actions: { since_ms: number; seq: number; file: string; offset: number; pending: { seq: number; body: string; file: string; offset: number } | null } | null;
  /** Set while the person lets this app see the recorder's status. */
  status?: { since_ms: number; name?: string; last_ok_ms: number | null; last_error: string | null };
  /** The last status number used. Kept while status is off, so none is used twice. */
  status_seq?: number;
}

export interface ConnectionView {
  readonly app: string;
  readonly name: string;
  readonly account: string | null;
  readonly connected_at_ms: number;
  readonly shares_actions: boolean;
  readonly shares_status: boolean;
  readonly find?: { allowed_from_app: boolean; terminal_yes: boolean; status: 'idle' | 'searching' | 'sending' | 'done'; since_ms?: number; files?: number; unreadable?: number; days?: number };
  readonly retry_at_ms?: number;
  readonly last_report_at_ms: number | null;
  readonly last_error: string | null;
  /** Only while it shares its status. */
  readonly last_status_at_ms?: number | null;
  readonly last_status_error?: string | null;
}

export interface RecorderNet { readonly fetchFn?: typeof fetch; readonly resolveHost?: HostResolver }

/** `app.example.com`, from what the person typed. A host name only: no port, no path. */
export function appHostOf(input: string): string {
  const host = input.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(host)) {
    throw new RecorderInputError(`"${input.slice(0, 80)}" is not an app address. Use the name the app shows you, like app.example.com`);
  }
  return host;
}

/** An https address on the app's own host, or on a name below it. */
function urlOnHost(value: unknown, app: string, field: string): string {
  let u: URL;
  try { u = new URL(String(value)); } catch { throw new RecorderInputError(`${app} does not publish a usable ${field}`, 'APP_INVALID'); }
  const own = u.hostname === app || u.hostname.endsWith(`.${app}`);
  if (typeof value !== 'string' || u.protocol !== 'https:' || u.port !== '' || u.username || u.password || u.hash || !own) {
    throw new RecorderInputError(`${app} names a ${field} that is not an https address on ${app}`, 'APP_INVALID');
  }
  return u.toString();
}

const label = (v: unknown, max: number): string | null => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};

async function answerOf(res: Response): Promise<Record<string, unknown>> {
  const reader = res.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) { void reader.cancel().catch(() => undefined); throw new Error('the answer is too long'); }
    parts.push(value);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the answer is not a JSON object');
  return parsed as Record<string, unknown>;
}

async function post(url: string, body: string, key: RequestKey, net: RecorderNet, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const u = new URL(url);
  const headers = signRequest({
    method: 'POST', authority: u.host, path: u.pathname, query: u.search.replace(/^\?/, ''),
    headers: { 'content-type': 'application/json' }, body,
  }, key);
  return guardedFetcher(net.fetchFn, net.resolveHost)(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
}

/** Read what the app publishes about itself. */
async function discover(app: string, net: RecorderNet): Promise<{ found: boolean; hands: boolean; name: string; connect_url: string; reports_url: string; actions_url?: string; status_url?: string }> {
  let res: Response;
  try {
    res = await guardedFetcher(net.fetchFn, net.resolveHost)(`https://${app}${RECORDER_WELL_KNOWN}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) { throw new RecorderInputError(`Could not reach ${app}: ${(err as Error).message}`, 'APP_UNREACHABLE'); }
  let doc: Record<string, unknown>;
  try {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    doc = await answerOf(res);
  } catch (err) { throw new RecorderInputError(`${app} does not accept a recorder (${(err as Error).message})`, 'APP_INVALID'); }
  if (doc.v !== 1) throw new RecorderInputError(`${app} asks for a recorder version this one does not know`, 'APP_INVALID');
  if (doc.measures !== undefined && (!Array.isArray(doc.measures) || !doc.measures.every((m) => typeof m === 'string'))) {
    throw new RecorderInputError(`${app} does not publish a usable measures list`, 'APP_INVALID');
  }
  return {
    found: doc.found === true,
    hands: Array.isArray(doc.measures) && doc.measures.includes('hands_on_ms'),
    name: label(doc.name, 80) ?? app,
    connect_url: urlOnHost(doc.connect_url, app, 'connect_url'),
    reports_url: urlOnHost(doc.reports_url, app, 'reports_url'),
    ...(doc.actions_url !== undefined ? { actions_url: urlOnHost(doc.actions_url, app, 'actions_url') } : {}),
    ...(doc.status_url !== undefined ? { status_url: urlOnHost(doc.status_url, app, 'status_url') } : {}),
  };
}

export class RecorderConnections {
  private readonly root: string;
  readonly ledger: ActivityLedger;
  readonly projects: ProjectStore;
  private readonly now: () => number;
  private readonly net: RecorderNet;
  private actionApps: { at: number; apps: string[] } | null = null;
  /** For each app that may see actions: since when, as last read, what its folder could not take yet, and the drops not yet written down. */
  private readonly unwritten = new Map<string, { since: number; rows: ActionRow[]; dropped: number }>();

  constructor(private readonly opts: { dir?: string; now?: () => number; net?: RecorderNet; ledger?: ActivityLedger; projects?: ProjectStore } = {}) {
    const dir = opts.dir ?? recorderDir();
    this.now = opts.now ?? Date.now;
    this.net = opts.net ?? {};
    this.root = path.join(dir, 'connections');
    this.ledger = opts.ledger ?? new ActivityLedger(dir, this.now);
    this.projects = opts.projects ?? new ProjectStore(dir, this.now);
  }

  private dirOf(app: string): string { return path.join(this.root, app); }
  private load(app: string): ConnectionFile | null {
    try { return JSON.parse(fs.readFileSync(path.join(this.dirOf(app), 'connection.json'), 'utf8')) as ConnectionFile; } catch { return null; }
  }
  private state(app: string): StateFile {
    return JSON.parse(fs.readFileSync(path.join(this.dirOf(app), 'state.json'), 'utf8')) as StateFile;
  }
  /** Never brings back a connection that was removed meanwhile. */
  private save(c: ConnectionFile, state: StateFile): void {
    if (this.load(c.app)?.connection_id === c.connection_id) atomicReplacePrivateFile(path.join(this.dirOf(c.app), 'state.json'), JSON.stringify(state));
  }

  /** Change a connection's state under its lock. */
  private change(c: ConnectionFile, fn: (s: StateFile) => void): void {
    withFileLockSync(path.join(this.root, `${c.app}.lock`), { timeoutMs: REQUEST_TIMEOUT_MS + 10_000, staleMs: 0, syncOnly: false }, () => {
      const s = this.state(c.app); fn(s); this.save(c, s);
    });
  }

  apps(): string[] {
    try { return fs.readdirSync(this.root, { withFileTypes: true }).filter((e) => e.isDirectory() && this.load(e.name)).map((e) => e.name).sort(); } catch { return []; }
  }

  list(): ConnectionView[] {
    return this.apps().map((app) => {
      const c = this.load(app)!, s = this.state(app);
      return {
        ...(s.retry_at_ms ? { retry_at_ms: s.retry_at_ms } : {}),
        ...(s.found ? { find: {
          allowed_from_app: !!s.find_allowed, terminal_yes: !!s.terminal_yes,
          status: s.search ? 'searching' as const : s.results ? 'sending' as const : s.finished ? 'done' as const : 'idle' as const,
          ...(s.search ? { since_ms: s.search.since_ms, ...progress(this.dirOf(app), s.search) } : s.finished),
        } } : {}),
        app, name: c.name, account: c.account ?? null, connected_at_ms: c.connected_at_ms, shares_actions: s.actions !== null, shares_status: s.status !== undefined, last_report_at_ms: s.last_ok_ms, last_error: s.last_error, ...(s.status ? { last_status_at_ms: s.status.last_ok_ms, last_status_error: s.status.last_error } : {}) };
    });
  }

  async connect(appInput: string, code: string): Promise<ConnectionView> {
    const app = appHostOf(appInput);
    if (!/^[A-Za-z0-9-]{4,64}$/.test(code)) throw new RecorderInputError('That is not a connection code. Copy it again from the app');
    if (this.load(app)) throw new RecorderInputError(`This computer is already connected to ${app}. Disconnect it first to connect again`, 'ALREADY_CONNECTED');
    const about = await discover(app, this.net);
    const key = generateRequestKey();
    const body = JSON.stringify({ v: 1, code, public_key: key.publicJwk, recorder_version: SDK_VERSION, scope: 'activity' });
    let answer: Record<string, unknown> | null = null;
    for (let attempt = 1; answer === null; attempt++) {
      let status = 0;
      try {
        const res = await post(about.connect_url, body, key, this.net);
        status = res.status;
        if (res.ok) { answer = await answerOf(res); break; }
      } catch (err) { if (attempt === 3) throw new RecorderInputError(`${app} did not answer: ${(err as Error).message}`, 'APP_UNREACHABLE'); }
      if (status >= 400 && status < 500 && status !== 429) throw new RecorderInputError(`${app} did not accept that code (HTTP ${status}). Get a new one from the app`, 'CODE_REFUSED');
      if (status && attempt === 3) throw new RecorderInputError(`${app} could not connect this computer (HTTP ${status}). Try again shortly`, 'APP_UNREACHABLE');
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
    const id = answer.connection_id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new RecorderInputError(`${app} answered without a connection id`, 'APP_INVALID');
    const account = label(answer.account, 120);
    const at = this.now();
    const firstApp = this.apps().length === 0;
    const state: StateFile = {
      ...(about.found ? { found: true, find_allowed: answer.find === true } : {}),
      checked_ms: at, ...(about.hands ? { hands_since_ms: at } : {}),
      seq: 0, read: Object.fromEntries(this.ledger.months().map((m) => [m, this.ledger.size(m)])), due: [], projects: '',
      pending: null, last_ok_ms: null, last_error: null, actions: null,
    };
    if (fs.existsSync(this.dirOf(app))) await this.clearFiles(app);
    atomicReplacePrivateFile(path.join(this.dirOf(app), 'state.json'), JSON.stringify(state));
    const file: ConnectionFile = {
      v: 1, app, name: about.name, connection_id: id, reports_url: about.reports_url,
      ...(about.actions_url ? { actions_url: about.actions_url } : {}), ...(about.status_url ? { status_url: about.status_url } : {}), ...(account ? { account } : {}),
      connected_at_ms: at, private_key_pem: key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    atomicReplacePrivateFile(path.join(this.dirOf(app), 'connection.json'), JSON.stringify(file));
    // Projects added before any app was connected go to the first one. A later app gets only what it is given.
    if (firstApp) {
      const unshared = this.projects.list().filter((p) => Object.keys(p.apps).length === 0).map((p) => p.ref);
      if (unshared.length) this.projects.share(unshared, app);
    }
    return this.list().find((c) => c.app === app)!;
  }

  /** The apps a new project goes to when the person names none: the only one connected. */
  appsForProject(named: string | undefined): string[] {
    const apps = this.apps();
    if (named !== undefined) {
      const app = appHostOf(named);
      if (!apps.includes(app)) throw new RecorderInputError(`This computer is not connected to ${app}`, 'NOT_CONNECTED');
      return [app];
    }
    if (apps.length > 1) throw new RecorderInputError(`More than one app is connected (${apps.join(', ')}). Say which one gets this project with --app`, 'APP_NEEDED');
    return apps;
  }

  /** A terminal yes stays with this key. It never lets the app initiate a search. */
  async find(named: string | undefined, since: number, confirm: (app: string) => Promise<boolean>): Promise<ConnectionView> {
    const [app] = this.appsForProject(named);
    const c = app && this.load(app);
    if (!c) throw new RecorderInputError('Connect an app first', 'NOT_CONNECTED');
    const state = this.state(app);
    if (!Number.isSafeInteger(since) || since < 0 || since > this.now()) throw new RecorderInputError('Choose a date no later than today');
    if (!state.found) throw new RecorderInputError(app + ' does not take earlier work', 'APP_INVALID');
    if (!this.projects.list().some(p => p.apps[app] !== undefined && p.folders.length)) throw new RecorderInputError('Give a project folder to ' + app + ' first');
    if (!state.terminal_yes && !await confirm(app)) throw new RecorderInputError('No search was started', 'FIND_DECLINED');
    this.change(c, s => {
      if (this.load(app)?.private_key_pem !== c.private_key_pem || !s.found) throw new RecorderInputError('The connection changed. Try again');
      if (s.search || s.results) throw new RecorderInputError('A search is already under way', 'APP_BUSY');
      s.search = newSearch(this.projects, this.now(), since);
      s.terminal_yes = true;
    });
    return this.list().find(v => v.app === app)!;
  }

  /** Only an acknowledged report can ask. Remember ids across lost replies and restarts. */
  private requested(c: ConnectionFile, s: StateFile, raw: unknown): void {
    if (!s.found || !s.find_allowed || s.search || s.results || !raw || typeof raw !== 'object') return;
    const { id, since_ms } = raw as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || s.find_ids?.includes(id)) return;
    if (typeof since_ms !== 'number' || !Number.isSafeInteger(since_ms) || since_ms < 0 || since_ms > this.now()) return;
    if (!this.projects.list().some(p => p.apps[c.app] !== undefined && p.folders.length)) return;
    (s.find_ids ??= []).push(id);
    s.search = newSearch(this.projects, this.now(), since_ms);
  }

  /** Observer only. No connection lock across a pause or a disk scan. */
  async runSearches(stopped: () => boolean, ready?: (app: string) => Promise<void>): Promise<void> {
    const queued = this.apps().filter(app => this.state(app).search);
    if (!queued.length) return;
    const release = tryAcquireFileLock(path.join(this.root, 'find.lock'), { timeoutMs: 0, staleMs: 0, syncOnly: false });
    if (!release) return;
    try {
      for (const app of queued) {
        const c = this.load(app);
        if (!c || stopped()) return;
        const job = this.state(app).search;
        if (!job) continue;
        const dir = this.dirOf(app);
        const close = this.lockReader(app);
        if (!close) continue;
        let rows: FoundDay[] | null;
        try {
          if (this.load(app)?.private_key_pem !== c.private_key_pem || this.state(app).search?.key !== job.key) continue;
          const marker = path.join(dir, 'reading-' + job.key);
          fs.writeFileSync(marker, '', { mode: 0o600 });
          try {
            rows = await search(dir, app, job, () => !stopped()
              && fs.existsSync(path.join(dir, 'connection.json')) && fs.existsSync(marker));
          } finally { fs.rmSync(marker, { force: true }); }
        } finally { close(); }
        if (!rows || stopped()) return;
        const unlock = tryAcquireFileLock(path.join(this.root, app + '.lock'), { timeoutMs: 0, staleMs: 0, syncOnly: false });
        if (!unlock) continue;
        try {
          if (this.load(app)?.private_key_pem !== c.private_key_pem) continue;
          const s = this.state(app);
          if (s.search?.key !== job.key || !s.found) continue;
          s.results = rows;
          s.finished = { ...progress(dir, job), days: rows.length };
          delete s.search;
          this.save(c, s);
          fs.rmSync(scratch(dir, job), { recursive: true, force: true });
        } finally { unlock(); }
        if (!stopped()) await ready?.(app);
      }
    } finally { release(); }
  }

  /** Stops at once: the key is deleted before the app is told. */
  async disconnect(appInput: string): Promise<{ app: string; app_told: boolean }> {
    const app = appHostOf(appInput);
    const c = this.load(app);
    if (!c) throw new RecorderInputError(`This computer is not connected to ${app}`, 'NOT_CONNECTED');
    let seq = 1;
    try { const s = this.state(app); seq = Math.max(s.seq, s.pending?.seq ?? 0) + 1; } catch { /* a damaged state never keeps a connection */ }
    await this.remove(app);
    try {
      const res = await post(c.reports_url, JSON.stringify({ v: 1, connection_id: c.connection_id, seq, sent_at_ms: this.now(), ended: true }), requestKeyFromPrivate(c.private_key_pem), this.net, 5_000);
      return { app, app_told: res.ok || res.status === 401 || res.status === 410 };
    } catch { return { app, app_told: false }; }
  }

  // The global search lock serializes scans. This one covers just the open
  // files of this app, including when another process disconnects it.
  private lockReader(app: string): (() => void) | null {
    return tryAcquireFileLock(path.join(this.root, app + '.reader.lock'), { timeoutMs: 0, staleMs: 0, syncOnly: false });
  }

  private async clearFiles(app: string, job?: Search): Promise<void> {
    const dir = this.dirOf(app);
    // Revoke first. Give the reader a turn to close its journal and directory
    // handles before removing anything under them, including on Windows.
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    for (;;) {
      const release = this.lockReader(app);
      if (release) {
        try {
          if (!job && this.load(app)) throw new RecorderInputError('The connection changed. Try again', 'APP_BUSY');
          fs.rmSync(job ? scratch(dir, job) : dir, { recursive: true, force: true });
        } finally { release(); }
        return;
      }
      if (job) fs.rmSync(path.join(dir, 'reading-' + job.key), { force: true });
      if (Date.now() >= deadline) throw new RecorderInputError('The previous search is still closing', 'APP_BUSY');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  private async remove(app: string): Promise<void> {
    fs.rmSync(path.join(this.dirOf(app), 'connection.json'), { force: true });
    this.actionApps = null;
    await this.clearFiles(app);
  }

  // ─── actions ─────────────────────────────────────────────────────────────────

  /** Let an app see each action from now on, or stop. Only this makes any action leave, and only for this app. */
  shareActions(appInput: string, on: boolean): ConnectionView {
    const app = appHostOf(appInput);
    const c = this.load(app);
    if (!c) throw new RecorderInputError(`This computer is not connected to ${app}`, 'NOT_CONNECTED');
    if (on && !c.actions_url) throw new RecorderInputError(`${app} does not take actions`, 'APP_INVALID');
    this.change(c, (s) => {
      if (on) s.actions ??= { since_ms: this.now(), seq: this.now(), file: utcDay(this.now()), offset: 0, pending: null };
      else s.actions = null;
    });
    if (!on) fs.rmSync(path.join(this.dirOf(app), 'actions'), { recursive: true, force: true });
    this.actionApps = null;
    return this.list().find((x) => x.app === app)!;
  }

  private appsSeeingActions(): string[] {
    if (!this.actionApps || this.now() - this.actionApps.at > 5_000) {
      // An app whose folder can't be read now may still see what it could before.
      let found: string[] = [];
      try { found = fs.readdirSync(this.root); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') found = [...this.unwritten.keys()]; }
      this.actionApps = { at: this.now(), apps: found.sort().filter((app) => this.actionsSince(app) !== null) };
    }
    return this.actionApps.apps;
  }

  /** Since when this app may see actions, or null when it may not. When that can't be read: as it last was. */
  private actionsSince(app: string): number | null {
    let since: number | null;
    try {
      JSON.parse(fs.readFileSync(path.join(this.dirOf(app), 'connection.json'), 'utf8'));
      since = this.state(app).actions?.since_ms ?? null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      since = code === 'ENOENT' || code === 'ENOTDIR' ? null : this.unwritten.get(app)?.since ?? null;
    }
    const known = this.unwritten.get(app);
    if (since === null) this.unwritten.delete(app);
    else if (known?.since !== since) this.unwritten.set(app, { since, rows: [], dropped: 0 });
    return since;
  }

  wantsActions(): boolean { return this.appsSeeingActions().length > 0; }

  /**
   * Keep actions for the apps that may see them, until each has taken them. False: a folder could not be
   * written, and what it was to get is held here for the next call.
   */
  queueActions(rows: readonly ActionRow[]): boolean {
    let kept = true;
    for (const app of this.appsSeeingActions()) {
      const waiting = this.unwritten.get(app);
      if (!rows.length && !waiting?.rows.length && !waiting?.dropped) continue;
      const since = this.actionsSince(app), own = this.unwritten.get(app);
      if (since === null || !own) continue;
      for (const r of rows) if (r.at_ms >= since) own.rows.push(r);
      const over = own.rows.length - ACTIONS_HELD_MAX;
      try {
        const dir = path.join(this.dirOf(app), 'actions');
        const file = path.join(dir, `${utcDay(this.now())}.jsonl`);
        if (own.rows.length) {
          let full = false;
          try { full = fs.statSync(file).size > ACTIONS_DAY_MAX_BYTES; } catch { /* the day's first */ }
          if (full) own.dropped += own.rows.length;
          else {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            appendLines(file, own.rows.map((r) => JSON.stringify(r)));
          }
          own.rows = [];
        }
        this.writeDropped(app);
      } catch {
        kept = false;
        if (over > 0 && own.rows.length) { own.rows = own.rows.slice(over); own.dropped += over; }
      }
    }
    return kept;
  }

  private droppedFile(app: string): string { return path.join(this.dirOf(app), 'actions', 'dropped.json'); }
  /** How many actions this app was to get and never will. Turning actions off forgets it with the rest. */
  private dropped(app: string): number {
    try { const n: unknown = JSON.parse(fs.readFileSync(this.droppedFile(app), 'utf8')); return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0; } catch { return 0; }
  }
  /** Add the drops counted in memory to the file. They stay counted here while it can't be written. */
  private writeDropped(app: string): void {
    const own = this.unwritten.get(app);
    if (!own?.dropped) return;
    const file = this.droppedFile(app);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    withFileLockSync(`${file}.lock`, { timeoutMs: 5_000, staleMs: 0, syncOnly: true }, () => atomicReplacePrivateFile(file, JSON.stringify(this.dropped(app) + own.dropped)));
    own.dropped = 0;
  }
  private noteDropped(app: string, n: number): void {
    if (n <= 0 || this.actionsSince(app) === null) return;
    this.unwritten.get(app)!.dropped += n;
    try { this.writeDropped(app); } catch { /* counted here until it can be written */ }
  }

  // ─── status ──────────────────────────────────────────────────────────────────

  /** Let an app see whether this computer is recording, every few minutes, or stop. `name` is what the person calls this computer. */
  async shareStatus(appInput: string, on: boolean, name?: string): Promise<{ connection: ConnectionView; app_told?: boolean }> {
    const app = appHostOf(appInput);
    const c = this.load(app);
    if (!c) throw new RecorderInputError(`This computer is not connected to ${app}`, 'NOT_CONNECTED');
    const view = (): ConnectionView => {
      const v = this.list().find((x) => x.app === app);
      if (!v) throw new RecorderInputError(`This computer is not connected to ${app}`, 'NOT_CONNECTED');
      return v;
    };
    if (on) {
      // An app may have begun to take it after this computer was connected.
      if (!c.status_url) {
        const release = tryAcquireFileLock(path.join(this.root, `${app}.lock`), { timeoutMs: 0, staleMs: 10 * 60_000, syncOnly: false });
        if (!release) throw new RecorderInputError(`${app} is busy. Try again shortly`, 'APP_BUSY');
        try { await this.refresh(c, this.state(app), true); } finally { release(); }
        if (!this.load(app)?.status_url) throw new RecorderInputError(`${app} does not take the recorder's status`, 'APP_INVALID');
      }
      const called = name === undefined ? undefined : label(name, 80);
      if (called === null) throw new RecorderInputError('That name has nothing in it that can be shown');
      this.change(c, (s) => {
        if (this.load(app)?.connection_id !== c.connection_id) return;
        s.status ??= { since_ms: this.now(), last_ok_ms: null, last_error: null };
        if (called) s.status.name = called;
      });
      return { connection: view() };
    }
    let seq = 0;
    this.change(c, (s) => { if (s.status) { seq = (s.status_seq ?? 0) + 1; s.status_seq = seq; } delete s.status; });
    if (!seq || !c.status_url) return { connection: view() };
    const connection = view();
    // Said once, so the app does not take the silence for a computer that is off.
    const told = await this.deliver(c, c.status_url, { seq, body: JSON.stringify({ v: 1, connection_id: c.connection_id, seq, sent_at_ms: this.now(), ended: true }) });
    if (told === 'ended') await this.remove(app);
    return { connection, app_told: told === 'ok' || told === 'ended' };
  }

  /**
   * Send one app how the recorder is doing now. Unlike a report it is never sent again: a late one would
   * say something that is no longer so. The next one has the next number.
   */
  async sendStatus(app: string, recording: { on: boolean; since_ms: number | null }): Promise<{ app: string; status: 'sent' | 'off' | 'ended' | 'busy' | 'failed'; detail?: string }> {
    try { if (!this.load(app)?.status_url || !this.state(app).status) return { app, status: 'off' }; } catch { return { app, status: 'off' }; }
    const release = tryAcquireFileLock(path.join(this.root, `${app}.lock`), { timeoutMs: 0, staleMs: 10 * 60_000, syncOnly: false });
    if (!release) return { app, status: 'busy' };
    try {
      const c = this.load(app);
      if (!c) return { app, status: 'ended' };
      const s = this.state(app);
      if (!s.status || !c.status_url) return { app, status: 'off' };
      const seq = (s.status_seq ?? 0) + 1;
      s.status_seq = seq;
      this.save(c, s);
      const body = JSON.stringify(heartbeatOf({
        app, connectionId: c.connection_id, connectionKey: requestKeyFromPrivate(c.private_key_pem).thumbprint, seq, at: this.now(), version: SDK_VERSION,
        ...(s.status.name ? { name: s.status.name } : {}), recording, droppedActions: this.dropped(app) + (this.actionsSince(app) === null ? 0 : this.unwritten.get(app)?.dropped ?? 0), dir: path.dirname(this.root),
      }));
      const outcome = await this.deliver(c, c.status_url, { seq, body });
      if (outcome === 'ended') { await this.remove(app); return { app, status: 'ended', detail: `${app} ended the connection` }; }
      if (outcome === 'ok') { s.status.last_ok_ms = this.now(); s.status.last_error = null; } else s.status.last_error = outcome.detail;
      this.save(c, s);
      return outcome === 'ok' ? { app, status: 'sent' } : { app, status: 'failed', detail: outcome.detail };
    } finally { release(); }
  }

  // ─── sending ─────────────────────────────────────────────────────────────────

  /** Keep the approved destinations. A new document must pass all the original checks, even
   * for addresses we won't use. Remember failed attempts too, across restarts and CLI calls. */
  private async refresh(c: ConnectionFile, s: StateFile, requestedStatus = false): Promise<void> {
    const now = this.now();
    if (s.checked_ms !== undefined && now - s.checked_ms < 86_400_000) return;
    s.checked_ms = now;
    this.save(c, s);
    let about: Awaited<ReturnType<typeof discover>>;
    try { about = await discover(c.app, this.net); }
    catch (err) { if (requestedStatus) throw err; return; }
    if (this.load(c.app)?.connection_id !== c.connection_id) return;
    if (!c.status_url && about.status_url) {
      atomicReplacePrivateFile(path.join(this.dirOf(c.app), 'connection.json'), JSON.stringify({ ...c, status_url: about.status_url }));
    }
    if (about.found !== !!s.found) {
      s.found = about.found;
      const cancelled = !about.found && s.search;
      if (!about.found) {
        delete s.search;
        delete s.results;
        if (s.pending?.found !== undefined) { s.seq = s.pending.seq; s.pending = null; }
      }
      this.save(c, s);
      if (cancelled) await this.clearFiles(c.app, cancelled);
    }
    if (about.hands === (s.hands_since_ms !== undefined)) return;
    if (about.hands) {
      s.hands_since_ms = this.now();
      const today = utcDay(s.hands_since_ms);
      if (!s.due.includes(today)) s.due.push(today);
    } else {
      delete s.hands_since_ms;
      delete s.last_save;
      delete s.corrected;
    }
    // A sequence may already have been accepted. Never change its body in flight.
    // Rebuild outstanding days under a fresh number with the new set of fields.
    if (s.pending) { s.seq = s.pending.seq; s.pending = null; }
    this.save(c, s);
  }

  /** Send one app everything it has not acknowledged. */
  async send(app: string): Promise<{ app: string; status: 'sent' | 'paused' | 'nothing_new' | 'ended' | 'busy' | 'failed'; detail?: string }> {
    let sent = false;
    for (let n = 0; n < 50; n++) {
      // Held for one request at a time, so a command that changes the connection never waits long.
      const release = tryAcquireFileLock(path.join(this.root, `${app}.lock`), { timeoutMs: 0, staleMs: 10 * 60_000, syncOnly: false });
      if (!release) return { app, status: 'busy' };
      try {
        const c = this.load(app);
        if (!c) return { app, status: 'ended' };
        const s = this.state(app);
        if (s.retry_at_ms) {
          if (this.now() < s.retry_at_ms) return { app, status: 'paused', detail: s.last_error ?? undefined };
          // Retain the hourly limit even if a retry itself loses its reply.
          s.retry_at_ms = this.now() + 3_600_000;
          this.save(c, s);
        }
        if (!n) {
          await this.refresh(c, s);
          if (this.load(app)?.connection_id !== c.connection_id) return { app, status: 'ended' };
        }
        const report = this.dueReport(c, s);
        const actions = report ? null : this.dueActions(c, s);
        if (!report && !actions) return { app, status: sent ? 'sent' : 'nothing_new' };
        const pending = (report ?? actions)!;
        let request: unknown;
        const outcome = await this.deliver(c, report ? c.reports_url : c.actions_url!, pending, report ? value => { request = value; } : undefined);
        if (outcome === 'ended') { await this.remove(app); return { app, status: 'ended', detail: `${app} ended the connection` }; }
        if (outcome !== 'ok') {
          if (outcome.paused) s.retry_at_ms = this.now() + 3_600_000;
          s.last_error = s.retry_at_ms ? app + ' paused reports. Days are kept here and tried again once an hour.' : outcome.detail;
          // Refused as it stands: what is due is put together afresh, under the next number.
          if (outcome.refused && !s.retry_at_ms) {
            if (report) { s.seq = report.seq; s.pending = null; } else if (s.actions) { s.actions.seq = pending.seq; s.actions.pending = null; }
          }
          this.save(c, s);
          return { app, status: s.retry_at_ms ? 'paused' : 'failed', detail: s.last_error };
        }
        if (report) {
          s.seq = report.seq; s.pending = null; s.projects = report.projects;
          s.due = s.due.filter((d) => !report.days.includes(d));
          if (s.corrected) s.corrected = s.corrected.filter((key) => !report.days.includes(key.slice(0, 10)));
          delete s.retry_at_ms;
          if (report.found !== undefined && s.results) {
            s.results.splice(0, report.found);
            if (!s.results.length) delete s.results;
          }
          s.last_ok_ms = this.now();
          this.requested(c, s, request);
        } else if (s.actions?.pending) {
          const p = s.actions.pending;
          Object.assign(s.actions, { seq: p.seq, file: p.file, offset: p.offset, pending: null });
        }
        s.last_error = null;
        this.save(c, s);
        sent = true;
      } finally { release(); }
    }
    return { app, status: 'sent' };
  }

  private async deliver(c: ConnectionFile, url: string, pending: { seq: number; body: string }, report?: (value: unknown) => void): Promise<'ok' | 'ended' | { detail: string; refused: boolean; paused?: boolean }> {
    let res: Response;
    try { res = await post(url, pending.body, requestKeyFromPrivate(c.private_key_pem), this.net); } catch (err) { return { detail: `could not reach ${c.app}: ${(err as Error).message}`, refused: false }; }
    if (res.status === 401 || res.status === 410) return 'ended';
    if (report && res.status === 402) {
      try {
        if ((await answerOf(res)).error === 'ended') return { paused: true, refused: false, detail: 'Reports paused' };
      } catch { /* another refusal */ }
    }
    if (!res.ok) return { detail: `${c.app} answered HTTP ${res.status}`, refused: res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429 };
    try {
      const { last_seq: last, find } = await answerOf(res);
      if (typeof last === 'number' && last >= pending.seq) { report?.(find); return 'ok'; }
      return { detail: `${c.app} did not acknowledge number ${pending.seq}`, refused: false };
    } catch (err) { return { detail: `${c.app}: ${(err as Error).message}`, refused: false }; }
  }

  /** The report to send now: the one still unacknowledged, or a new one, written down before it is sent. */
  private dueReport(c: ConnectionFile, s: StateFile): Pending | null {
    if (s.pending) return s.pending;

    const mine = this.projects.list().filter((p) => p.apps[c.app] !== undefined);
    const projects = mine.map((p) => ({ ref: p.ref, name: p.name }));
    const proof = proofSince(path.dirname(this.root));
    const projectsText = JSON.stringify([projects, proof]);
    const since = new Map(mine.map((p) => [p.ref, Math.max(p.apps[c.app], c.connected_at_ms)]));
    this.lookForWork(s, since);
    // Whole days until the report is full. A single day is never split.
    const days: string[] = [], rows: DayActivity[] = [];
    const all = dailyActivity(this.ledger, new Set(s.due), since, s.hands_since_ms, new Set(s.corrected));
    for (const day of [...s.due].sort()) {
      const of = all.filter((r) => r.day === day);
      if (days.length && rows.length + of.length > REPORT_DAYS_MAX) break;
      days.push(day); rows.push(...of);
    }
    const found = s.found && s.results && rows.length < REPORT_DAYS_MAX ? s.results.slice(0, REPORT_DAYS_MAX - rows.length) : undefined;
    // Give a permitted app a chance to answer even on a quiet computer.
    const poll = s.found && s.find_allowed && !s.search && mine.length && this.now() - (s.last_ok_ms ?? 0) >= 300_000;
    if (!rows.length && projectsText === s.projects && !found && !poll && !s.retry_at_ms) {
      s.due = s.due.filter((d) => !days.includes(d));
      this.save(c, s);
      return null;
    }
    const seq = s.seq + 1;
    const report: RecorderReport = {
      v: 1, connection_id: c.connection_id, seq, sent_at_ms: this.now(), recorder_version: SDK_VERSION,
      proof_since_ms: proof, projects, days: rows, ...(found ? { found } : {}),
    };
    s.pending = { seq, body: JSON.stringify(report), days, projects: projectsText, ...(found ? { found: found.length } : {}) };
    this.save(c, s);
    return s.pending;
  }

  /** Only what was written since the last look is read, to learn which days changed. */
  private lookForWork(s: StateFile, since: ReadonlyMap<string, number>): void {
    const due = new Set(s.due);
    for (const month of this.ledger.months()) {
      let at = s.read[month] ?? 0;
      if (this.ledger.size(month) > at) for (const { row, end } of this.ledger.read(month, at)) {
        at = end;
        if (!row) continue;
        if (row.k === 'f') {
          if (s.hands_since_ms === undefined || !since.has(row.p) || row.at < Math.max(s.hands_since_ms, since.get(row.p)!)) continue;
          const last = s.last_save ??= {};
          const prev = last[row.p];
          if (prev !== undefined) {
            due.add(utcDay(prev));
            due.add(utcDay(Math.min(row.at, prev + ACTIVE_GAP_MS)));
          }
          last[row.p] = Math.max(row.at, prev ?? 0);
          continue;
        }
        if (s.hands_since_ms !== undefined && row.k !== 'c' && row.p && since.has(row.p)) {
          for (const ms of [row.at, row.e ?? row.at]) {
            for (const edge of [ms - ACTIVE_GAP_MS, ms + ACTIVE_GAP_MS]) {
              if (edge >= s.hands_since_ms) due.add(utcDay(edge));
            }
          }
        }
        due.add(utcDay(row.at));
        // Work just after midnight also ends the active time of the day before.
        due.add(utcDay(row.at - ACTIVE_GAP_MS));
      }
      s.read[month] = at;
      if (s.hands_since_ms === undefined) continue;
      for (const { p, prev, at: save, end } of this.ledger.withdrawals(month, s.withdrawn?.[month])) {
        (s.withdrawn ??= {})[month] = end;
        const start = Math.max(s.hands_since_ms, since.get(p) ?? Infinity);
        if (save < start) continue;
        if (s.last_save?.[p] === save) delete s.last_save[p];
        if (prev === null || prev < start) continue;
        for (const day of [utcDay(prev), utcDay(Math.min(save, prev + ACTIVE_GAP_MS))]) {
          due.add(day);
          const key = day + ' ' + p;
          if (!(s.corrected ??= []).includes(key)) s.corrected.push(key);
        }
      }
    }
    s.due = [...due].sort();
  }

  private dueActions(c: ConnectionFile, s: StateFile): { seq: number; body: string } | null {
    const a = s.actions;
    if (!a || !c.actions_url) return null;
    if (a.pending) return a.pending;
    const dir = path.join(this.dirOf(c.app), 'actions');
    let days: string[] = [];
    try { days = fs.readdirSync(dir).map((n) => /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n)?.[1]).filter((d): d is string => !!d).sort(); } catch { return null; }
    const today = utcDay(this.now()), yesterday = utcDay(this.now() - 86_400_000), oldest = utcDay(this.now() - ACTIONS_KEPT_MS);
    for (const day of days) {
      const file = path.join(dir, `${day}.jsonl`);
      if (day < oldest || day < a.file) {
        // What was not sent of a day this old is lost to the app. A day before the place reached was sent.
        let lost = 0;
        if (day >= a.file) { try { lost = fs.readFileSync(file).subarray(day === a.file ? a.offset : 0).toString('utf8').split('\n').length - 1; } catch { /* gone */ } }
        fs.rmSync(file, { force: true });
        this.noteDropped(c.app, lost);
        continue;
      }
      const from = day === a.file ? a.offset : 0;
      const text = fs.readFileSync(file).subarray(from);
      const rows: unknown[] = [];
      let used = 0, nl: number;
      while (rows.length < ACTIONS_MAX && (nl = text.indexOf(10, used)) >= 0) {
        try { rows.push(JSON.parse(text.toString('utf8', used, nl))); } catch { /* a line cut short by a crash */ }
        used = nl + 1;
      }
      if (!rows.length) { if (day !== today && day !== yesterday) fs.rmSync(file, { force: true }); continue; }
      const seq = a.seq + 1;
      a.pending = { seq, body: JSON.stringify({ v: 1, connection_id: c.connection_id, seq, sent_at_ms: this.now(), actions: rows }), file: day, offset: from + used };
      this.save(c, s);
      return a.pending;
    }
    return null;
  }
}
