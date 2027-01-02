/**
 * The status message: sent only where the person allowed it, every few minutes, signed, never repeated,
 * and true. The agent's proof is checked the way an app would, from the published directory alone.
 */
import { createPublicKey, generateKeyPairSync, verify } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderSessionPlugin, PROVIDER_SESSION_DISCOVERY_MS, RESPONSE_SETTLE_MS } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { verifySignedRequest } from '../http-signature';
import { jwkThumbprint, loadOrCreateRequestKey, requestKeyPath, type Ed25519PublicJwk } from '../request-key';
import { runRecorderCommand, startRecorderObserver, type ObserverStart } from './cli';
import { RecorderConnections } from './connections';
import { agentProofText, localAgent, recorderSources, type RecorderHeartbeat } from './heartbeat';
import { addRecorderProject, connectRecorder, recorderStatus, shareRecorderActions, shareRecorderStatus } from './index';
import { createRecorder } from './reporter';

const APP = 'app.example.com', MIN = 60_000;
let home: string, dir: string, clock: number;
const now = (): number => clock;
beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-recorder-status-')));
  dir = path.join(home, '.provian', 'recorder');
  clock = Date.parse('2026-12-10T12:00:00Z');
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

interface Sent { url: string; body: string; headers: Record<string, string> }
function fakeApp(over: { answer?: (s: Sent) => Response | null | Promise<Response | null>; status?: string | null } = {}) {
  const sent: Sent[] = [], about: Record<string, unknown> = { v: 1, name: 'Work', connect_url: `https://${APP}/c`, reports_url: `https://${APP}/r`, actions_url: `https://${APP}/a` };
  if (over.status !== null) about.status_url = over.status ?? `https://${APP}/s`;
  const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  const net = {
    resolveHost: async () => ['93.184.216.34'],
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/provian-recorder')) return ok(about);
      const s = { url, body: String(init?.body), headers: init?.headers as Record<string, string> };
      sent.push(s);
      const custom = await over.answer?.(s);
      return custom ?? ok(url.endsWith('/c') ? { connection_id: 'con_1' } : { last_seq: (JSON.parse(s.body) as { seq: number }).seq });
    }) as typeof fetch,
  };
  return { about, sent, net, status: () => sent.filter((s) => s.url.endsWith('/s')).map((s) => JSON.parse(s.body) as RecorderHeartbeat & { ended?: true }) };
}
type App = ReturnType<typeof fakeApp>;
const opts = (app: App) => ({ dir, now, net: app.net });
/** One pass of a session reader that could read everything and keep it. */
const pass = (r: ReturnType<typeof createRecorder>, reader = 'all') => r.activity.passed(reader, { kept: true, read: 1, unreadable: 0 });
const recorderFor = (app: App, proof = false, log: (l: string) => void = () => undefined) => createRecorder({ proof, ...opts(app), log });
async function sharing(app: App, name?: string) {
  await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts(app));
  await shareRecorderStatus(APP, true, name ? { name } : {}, opts(app));
}

it('an app that may see both status and actions gets both on every turn of the observer', async () => {
  const app = fakeApp();
  await sharing(app);
  shareRecorderActions(APP, true, opts(app));
  const r = recorderFor(app);
  for (let turn = 1; turn <= 2; turn++) {
    clock += 5 * MIN;
    const before = app.sent.length;
    new RecorderConnections(opts(app)).queueActions([{ at_ms: clock, type: 'command', tool: 'Bash', result: 'ok', agent: 'claude-code' }]);
    r.start(); // one turn: the status and the report set out together
    await vi.waitFor(() => { expect(app.sent.slice(before).map((s) => s.url.at(-1))).toEqual(expect.arrayContaining(['s', 'a'])); }, { timeout: 4_000 });
    r.stop();
  }
}, 15_000);

describe('who gets it', () => {
  it('nothing goes until the person turns it on, and an app that takes none never gets one', async () => {
    const app = fakeApp();
    await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts(app));
    const r = recorderFor(app);
    pass(r);
    await r.sendStatus();
    expect(app.status()).toEqual([]);
    expect(recorderStatus(opts(app)).apps[0]).toMatchObject({ shares_status: false });
    await shareRecorderStatus(APP, true, {}, opts(app));
    await r.sendStatus();
    expect(app.status()).toHaveLength(1);
    expect(recorderStatus(opts(app)).apps[0]).toMatchObject({ shares_status: true, last_status_at_ms: clock, last_status_error: null });
  });

  it('turned off while a message was about to go, none goes', async () => {
    const app = fakeApp();
    await sharing(app);
    const c = new RecorderConnections(opts(app)), file = path.join(dir, 'connections', `${APP}`, 'state.json');
    // The person's command finishes between the first look and the lock.
    const inner = c as unknown as { state(app: string): unknown }, look = inner.state.bind(c);
    vi.spyOn(inner, 'state').mockImplementationOnce((a) => {
      const seen = look(a), s = JSON.parse(fs.readFileSync(file, 'utf8')) as { status?: unknown };
      delete s.status; fs.writeFileSync(file, JSON.stringify(s));
      return seen;
    });
    expect(await c.sendStatus(APP, { on: true, since_ms: clock })).toEqual({ app: APP, status: 'off' });
    expect(app.status()).toEqual([]);
  });

  it('an app without status_url is refused, and hears nothing new', async () => {
    const app = fakeApp({ status: null });
    await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts(app));
    await expect(shareRecorderStatus(APP, true, {}, opts(app))).rejects.toThrow(/does not take the recorder's status/);
    await recorderFor(app).sendStatus();
    expect(app.sent.map((s) => s.url)).toEqual([`https://${APP}/c`]);
  });

  it('a computer connected before the app took status can turn it on; an address elsewhere is refused', async () => {
    const app = fakeApp({ status: null });
    await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts(app));
    clock += 86_400_000;
    app.about.status_url = 'https://evil.example/s';
    await expect(shareRecorderStatus(APP, true, {}, opts(app))).rejects.toThrow(/status_url/);
    app.about.status_url = `https://${APP}/s`;
    // Even an explicit status request cannot cause a second discovery on the same day.
    await expect(shareRecorderStatus(APP, true, {}, opts(app))).rejects.toThrow(/does not take/);
    clock += 86_400_000;
    await shareRecorderStatus(APP, true, {}, opts(app));
    await recorderFor(app).sendStatus();
    expect(app.status()).toHaveLength(1);
  });

  it('turned off, it says so once and then nothing; turned on again, its numbers still go up', async () => {
    const app = fakeApp(), r = recorderFor(app);
    await sharing(app);
    await r.sendStatus();
    expect(await shareRecorderStatus(APP, false, {}, opts(app))).toMatchObject({ app_told: true, connection: { shares_status: false } });
    await r.sendStatus();
    await shareRecorderStatus(APP, false, {}, opts(app));
    expect(app.status()).toHaveLength(2);
    expect(app.status()[1]).toEqual({ v: 1, connection_id: 'con_1', seq: expect.any(Number), sent_at_ms: clock, ended: true });
    await shareRecorderStatus(APP, true, {}, opts(app));
    await r.sendStatus();
    const seqs = app.status().map((m) => m.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
  });
});

describe('what it says', () => {
  it('has exactly the documented fields, signed by the connection\'s key', async () => {
    const app = fakeApp(), r = recorderFor(app);
    await sharing(app, '  Front\u202edesk ');
    pass(r);
    await r.sendStatus();
    expect(app.status()[0]).toEqual({
      v: 1, connection_id: 'con_1', seq: expect.any(Number), sent_at_ms: clock, recorder_version: expect.any(String), name: 'Front desk',
      recording: { on: true, since_ms: clock, sources: [] }, dropped: { actions: 0 }, unread: { records: 0 },
    });
    const key = (JSON.parse(app.sent[0].body) as { public_key: Ed25519PublicJwk }).public_key, s = app.sent.at(-1)!;
    const req = { method: 'POST', authority: APP, path: '/s', headers: s.headers, body: s.body };
    expect(verifySignedRequest(req, key)).toBe(true);
    expect(verifySignedRequest({ ...req, body: s.body.replace('true', 'false') }, key)).toBe(false);
  });

  it('recording is on only while sessions are being read, and since when starts again after a break', async () => {
    const app = fakeApp(), r = recorderFor(app);
    await sharing(app);
    const say = async () => { await r.sendStatus(); const { on, since_ms } = app.status().at(-1)!.recording; return { on, since_ms }; };
    expect(await say()).toEqual({ on: false, since_ms: null });
    const start = clock;
    pass(r); clock += MIN; pass(r);
    expect(await say()).toEqual({ on: true, since_ms: start });
    clock += 6 * MIN; // the reader stopped, and this process still runs
    expect(await say()).toEqual({ on: false, since_ms: null });
    pass(r);
    expect(await say()).toEqual({ on: true, since_ms: clock });
  });

  it('with two readers, recording is on only while both keep what they read', async () => {
    const app = fakeApp(), r = recorderFor(app);
    await sharing(app);
    const start = clock;
    pass(r, 'own'); pass(r, 'other_lanes');
    for (let n = 0; n < 10; n++) { clock += MIN; pass(r, 'own'); pass(r, 'other_lanes'); }
    expect(r.activity.recording()).toEqual({ on: true, since_ms: start });
    // One that stopped is not covered up by the other.
    for (let n = 0; n < 6; n++) { clock += MIN; pass(r, 'own'); }
    expect(r.activity.recording().on).toBe(false);
    // One with nothing to read has no say.
    r.activity.passed('other_lanes', null); pass(r, 'own');
    expect(r.activity.recording()).toEqual({ on: true, since_ms: clock });
  });

  it('a record that can\'t be written is not recording', async () => {
    const app = fakeApp(), r = recorderFor(app);
    await sharing(app);
    fs.writeFileSync(path.join(dir, 'activity'), 'not a folder');
    r.activity.record({ source: 's', file: undefined, position: 0, label: 'claude', record: { type: 'user', sessionId: 's', cwd: home, entrypoint: 'cli', timestamp: new Date(clock).toISOString(), message: { role: 'user', content: 'x' } }, at: clock, cwd: home, model: null, calls: [], again: false });
    expect(() => r.activity.flush()).toThrow();
    r.activity.passed('all', { kept: false, read: 1, unreadable: 0 });
    await r.sendStatus();
    expect(app.status()[0].recording.on).toBe(false);
  });

  it('names the tools it reads and the ones it can\'t, and never a name the person made up', () => {
    fs.mkdirSync(dir, { recursive: true });
    const state = (w: object) => fs.writeFileSync(path.join(dir, 'session-state.json'), JSON.stringify({ files: { a: { label: 'claude' }, b: { label: 'grok' }, c: { label: 'some-folder' } }, toolWitness: { grok: w } }));
    const bad = { unread: 25, unreadSince: clock - 11 * MIN, unreadLastAt: clock, lastReadAt: clock };
    state(bad);
    expect(recorderSources(dir, clock)).toEqual({ sources: [{ tool: 'claude-code', covered: true }, { tool: 'grok-build', covered: false }], unread: 25 });
    // A few odd records, or a short while of them, are no gap.
    for (const w of [{ ...bad, unread: 5 }, { ...bad, unreadSince: clock - MIN }]) { state(w); expect(recorderSources(dir, clock)).toMatchObject({ sources: [{ covered: true }, { covered: true }], unread: 0 }); }
    fs.writeFileSync(path.join(home, '.provian', 'program-witnesses.json'), JSON.stringify(['secret-client-bot', 'gemini'].map((program) => ({ program, lane: 'otel', processNames: [`${program}-bin`], setupAtMs: 1, baseline: {} }))));
    expect(recorderSources(dir, clock).sources).toEqual([{ tool: 'claude-code', covered: true }, { tool: 'gemini', covered: false }, { tool: 'grok-build', covered: true }, { tool: 'other', covered: false }]);
  });

  it('counts the actions that were dropped: when a day is full, and when the app was away too long', async () => {
    let down = true;
    const app = fakeApp({ answer: (s) => (down && s.url.endsWith('/a') ? new Response('', { status: 503 }) : null) }), r = recorderFor(app);
    await sharing(app);
    shareRecorderActions(APP, true, opts(app));
    const c = new RecorderConnections(opts(app));
    const act = { at_ms: clock, type: 'command' as const, tool: 'Bash', result: 'ok' as const, agent: 'codex' };
    c.queueActions([act, act]);
    const file = path.join(dir, 'connections', APP, 'actions', `${new Date(clock).toISOString().slice(0, 10)}.jsonl`);
    await r.sendStatus();
    expect(app.status().at(-1)!.dropped).toEqual({ actions: 0 });
    const kept = fs.readFileSync(file);
    fs.truncateSync(file, 21 * 1024 * 1024);
    c.queueActions([act, act, act]);
    fs.writeFileSync(file, kept);
    await r.sendStatus();
    expect(app.status().at(-1)!.dropped).toEqual({ actions: 3 });
    clock += 31 * 86_400_000; down = false;
    while ((await c.send(APP)).status === 'failed') { /* until all is settled */ }
    await r.sendStatus();
    expect(app.status().at(-1)!.dropped).toEqual({ actions: 5 });
    shareRecorderActions(APP, false, opts(app)); shareRecorderActions(APP, true, opts(app));
    await r.sendStatus();
    expect(app.status().at(-1)!.dropped).toEqual({ actions: 0 });
  });
});

describe('when something goes wrong', () => {
  it('a lost message is not sent again; the next has the next number and the time it was sent', async () => {
    let lose = true;
    const log = vi.fn(), app = fakeApp({ answer: (s) => { if (s.url.endsWith('/s') && lose) throw new Error('connection lost'); return null; } }), r = recorderFor(app, false, log);
    await sharing(app);
    await r.sendStatus();
    expect(recorderStatus(opts(app)).apps[0].last_status_error).toMatch(/connection lost/);
    lose = false; clock += 5 * MIN;
    await r.sendStatus();
    const [a, b] = app.status();
    expect([b.seq - a.seq, b.sent_at_ms - a.sent_at_ms]).toEqual([1, 5 * MIN]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(recorderStatus(opts(app)).apps[0].last_status_error).toBeNull();
  });

  it('410 or 401 ends the connection and deletes its key; 400 and 500 do not', async () => {
    for (const [status, ends] of [[400, false], [500, false], [401, true], [410, true]] as const) {
      const app = fakeApp({ answer: (s) => (s.url.endsWith('/s') ? new Response('{}', { status }) : null) });
      await sharing(app);
      await recorderFor(app).sendStatus();
      expect(fs.existsSync(path.join(dir, 'connections', APP, 'connection.json'))).toBe(!ends);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an app that ended the connection meanwhile is heard when the person turns status off', async () => {
    const app = fakeApp({ answer: (s) => (s.url.endsWith('/s') ? new Response('{}', { status: 410 }) : null) });
    await sharing(app);
    expect(await shareRecorderStatus(APP, false, {}, opts(app))).toMatchObject({ app_told: true });
    expect(recorderStatus(opts(app)).apps).toEqual([]);
  });

  it('a report on its way to the app delays a status, and does not lose it', async () => {
    let release = (): void => undefined;
    const app = fakeApp({ answer: async (s) => { if (s.url.endsWith('/r')) await new Promise<void>((done) => { release = done; }); return null; } }), r = recorderFor(app);
    await sharing(app);
    addRecorderProject({ folder: home, name: 'P' }, opts(app));
    const report = new RecorderConnections(opts(app)).send(APP);
    await vi.waitFor(() => expect(app.sent.some((s) => s.url.endsWith('/r'))).toBe(true));
    const status = r.sendStatus();
    await new Promise((done) => setTimeout(done, 100));
    expect(app.status()).toEqual([]);
    release();
    await Promise.all([report, status]);
    expect(app.status()).toHaveLength(1);
  });
});

/** An agent's own computer: its credentials, its request key, and the directory it published. */
function agentComputer(over: { expires?: number; keys?: string[] } = {}) {
  const wallet = 'wallet_aw_0123456789abcdef';
  fs.mkdirSync(path.join(home, '.provian'), { recursive: true });
  const credentials = path.join(home, '.provian', 'agent-credentials.json');
  fs.writeFileSync(credentials, JSON.stringify({ api_key: `pvn_live_${'a1'.repeat(16)}`, api_secret: `pvns_${'b2'.repeat(32)}`, wallet_id: wallet, address: `0x${'c3'.repeat(20)}` }), { mode: 0o600 });
  const key = loadOrCreateRequestKey(wallet, { home });
  fs.writeFileSync(requestKeyPath(wallet, home).replace(/\.json$/, '.directory.json'), JSON.stringify({ v: 1, wallet_id: wallet, host: 'atlas.provian.ai', keys: over.keys ?? [key.thumbprint], expires_at: over.expires ?? clock / 1000 + 86_400 }));
  return { key, wallet };
}

describe('an agent\'s computer', () => {
  /** What an app does: the key comes from the host's directory, and the text from the message and the connection. */
  function provenBy(m: RecorderHeartbeat, connection: { app: string; key: Ed25519PublicJwk }, directory: Ed25519PublicJwk[]): boolean {
    const jwk = directory.find((k) => jwkThumbprint(k) === m.agent_proof?.keyid);
    if (!jwk || !m.agent_proof || !m.agent_host) return false;
    const text = agentProofText({ app: connection.app, connectionId: m.connection_id, connectionKey: jwkThumbprint(connection.key), host: m.agent_host, seq: m.seq, sentAtMs: m.sent_at_ms });
    return verify(null, Buffer.from(text), createPublicKey({ key: { ...jwk }, format: 'jwk' }), Buffer.from(m.agent_proof.signature, 'base64url'));
  }

  it('names the agent with a proof that holds for this connection and this message only', async () => {
    const { key } = agentComputer(), app = fakeApp();
    await sharing(app);
    await recorderFor(app).sendStatus();
    const m = app.status()[0], connection = { app: APP, key: (JSON.parse(app.sent[0].body) as { public_key: Ed25519PublicJwk }).public_key };
    expect(m.agent_host).toBe('atlas.provian.ai');
    expect(provenBy(m, connection, [key.publicJwk])).toBe(true);
    // The example app's own check, which shares no code with this package, agrees.
    const { provenAgent } = await import(path.join(__dirname, '..', '..', '..', 'examples', 'recorder-app', 'agent.mjs')) as { provenAgent: (s: unknown, o: object) => Promise<string | null> };
    const fetchFn = async () => Response.json({ keys: [key.publicJwk] });
    expect(await provenAgent(m, { app: APP, connectionKey: connection.key, fetchFn })).toBe('atlas.provian.ai');
    expect(await provenAgent({ ...m, seq: m.seq + 1 }, { app: APP, connectionKey: connection.key, fetchFn })).toBeNull();
    // RED: another key in the directory, another app, another connection's key, another host, number or time.
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as unknown as Ed25519PublicJwk;
    expect(provenBy(m, connection, [other])).toBe(false);
    expect(provenBy(m, { ...connection, app: 'evil.example.com' }, [key.publicJwk])).toBe(false);
    expect(provenBy(m, { ...connection, key: other }, [key.publicJwk])).toBe(false);
    for (const change of [{ agent_host: 'other.provian.ai' }, { connection_id: 'con_2' }, { seq: m.seq + 1 }, { sent_at_ms: m.sent_at_ms + 1 }]) expect(provenBy({ ...m, ...change }, connection, [key.publicJwk])).toBe(false);
    expect(app.sent.map((s) => s.body).join('')).not.toMatch(/PRIVATE|pvn_live|pvns_|wallet_aw/);
  });

  it('names none when the published key is not the one here, the directory ran out, or no key was made', () => {
    agentComputer({ keys: ['x'.repeat(43)] });
    expect(localAgent(dir, clock)).toBeNull();
    agentComputer({ expires: clock / 1000 - 1 });
    expect(localAgent(dir, clock)).toBeNull();
    const { wallet } = agentComputer();
    expect(localAgent(dir, clock)?.host).toBe('atlas.provian.ai');
    fs.rmSync(requestKeyPath(wallet, home));
    expect(localAgent(dir, clock)).toBeNull();
    expect(fs.existsSync(requestKeyPath(wallet, home))).toBe(false); // asking makes none
  });

  it('with no person on it, records the agent\'s sessions beside its envelopes and reports them', async () => {
    agentComputer();
    const app = fakeApp();
    await sharing(app);
    addRecorderProject({ folder: home, name: 'Night shift' }, opts(app));
    const recorder = recorderFor(app, true); // as the full observer makes it on any registered computer
    let born = 0;
    const lane = new ProviderSessionPlugin({ home, now, birthMs: () => born, tableStores: () => [], processes: () => [], statePath: path.join(home, '.provian', 'provider-session-state.json'), activity: recorder.activity });
    await lane.start();
    clock += 1_000; born = clock;
    const file = path.join(home, '.claude', 'projects', 'x', 's.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ sessionId: 's', cwd: home, entrypoint: 'sdk-cli', isSidechain: false, type: 'assistant', timestamp: new Date(clock).toISOString(), message: { id: 'm1', type: 'message', role: 'assistant', model: 'model-x', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n`);
    fs.utimesSync(file, clock / 1000, clock / 1000);
    clock += PROVIDER_SESSION_DISCOVERY_MS; await lane.rescan();
    clock += RESPONSE_SETTLE_MS; await lane.rescan();
    await recorder.sendDue(); await recorder.sendStatus();
    const report = app.sent.filter((s) => s.url.endsWith('/r')).map((s) => JSON.parse(s.body) as { proof_since_ms: number; days: Array<{ measures: object; person_unknown: string[] }> }).at(-1)!;
    expect(report.proof_since_ms).toEqual(expect.any(Number));
    expect(report.days[0].measures).toMatchObject({ model_responses: 1 });
    // Nobody is guessed to have directed it.
    expect(report.days[0].person_unknown).toEqual(['claude-code']);
    expect(app.status()[0]).toMatchObject({ agent_host: 'atlas.provian.ai', recording: { on: true, sources: [{ tool: 'claude-code', covered: true }] } });
    await lane.stop();
  });

  it('starts its observer with OpenTelemetry on; a person\'s starts without', async () => {
    const start = async (ownerType: string | null, running = false) => {
      let pid: number | null = running ? 7 : null;
      const installService = vi.fn((_: { env: Record<string, string> }) => { pid = 7; return {}; });
      const io: ObserverStart = { ensureNode: async () => undefined, installHook: () => undefined, installService, restartService: vi.fn(() => ({})), isObserverRunning: () => pid, loadCredentials: () => (ownerType ? { ownerType } : null), requestUpdateCheck: vi.fn(), otlpPort: 4318 };
      return { result: await startRecorderObserver(io), env: installService.mock.calls[0]?.[0].env };
    };
    expect(await start('agent')).toEqual({ result: { running: true, detail: 'recording' }, env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' } });
    expect((await start('human')).env).toEqual({});
    expect((await start(null)).env).toEqual({});
    expect((await start('agent', true)).env).toBeUndefined();
  });
});

describe('the command', () => {
  const run = (positionals: string[], flags: Record<string, string | boolean>, app: App) => runRecorderCommand({ positionals, flags }, { ...opts(app), env: {} });
  it('turns it on with a name, and off', async () => {
    const app = fakeApp();
    await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts(app));
    expect(await run(['share-status', APP], { name: 'Studio Mac' }, app)).toMatchObject({ connection: { shares_status: true }, never_sends: expect.stringContaining('prompts') });
    // Said again without a name, the name stays.
    await run(['share-status', APP], {}, app);
    await recorderFor(app).sendStatus();
    expect(app.status()[0].name).toBe('Studio Mac');
    expect(await run(['share-status', APP], { off: true }, app)).toMatchObject({ stopped: true, app_told: true, connection: { shares_status: false } });
  });
  it('refuses a name with nothing in it, and an app that is not connected', async () => {
    const app = fakeApp();
    await connectRecorder({ app: APP, code: 'AAAA-BBBB' }, opts(app));
    for (const flags of [{ name: true }, { name: 'x', off: true }] as Array<Record<string, string | boolean>>) await expect(run(['share-status', APP], flags, app)).rejects.toThrow(/Usage/);
    await expect(run(['share-status', APP], { name: '\u200b' }, app)).rejects.toThrow(/nothing in it/);
    await expect(run(['share-status', 'two.example.com'], {}, app)).rejects.toThrow(/not connected/);
    expect(recorderStatus(opts(app)).apps[0].shares_status).toBe(false);
  });
});
