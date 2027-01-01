/**
 * The recorder inside the session lane that also mints: what mints never changes, a restart neither
 * loses nor repeats, and what was recorded before proof can never mint. And the whole way to the
 * example app in examples/recorder-app.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProvianObserver } from '../observer/ProvianObserver';
import { registerBuiltInLane } from '../observer/built-in-lanes';
import { CapturingPeStore } from '../meter/capturing-store.test-support';
import { noteProjectActs } from './acts';
import type { PluginPE } from '../observer/types';
import { ProviderSessionPlugin, PROVIDER_SESSION_DISCOVERY_MS, RESPONSE_SETTLE_MS } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { TurnLedger } from '../observer/turn-ledger';
import { addRecorderProject, connectRecorder, disconnectRecorder, recorderMeasures, recorderProjectActs, recorderProjects, reportRecorderNow, shareRecorderActions, shareRecorderStatus } from './index';
import { createRecorder } from './reporter';

let home: string, dir: string, clock: number, born: number, file: string;
const now = () => clock;
const iso = (at: number) => new Date(at).toISOString();
const claudeProcess = () => [{ pid: 9, comm: 'claude', realExe: '/h/.local/share/claude/versions/2.1.0', exe: '/h/.local/share/claude/versions/2.1.0', argv: ['claude'], startMs: 1 }];

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-recorder-lane-')));
  dir = path.join(home, '.provian', 'recorder');
  clock = born = Date.parse('2026-12-10T12:00:00Z');
  file = path.join(home, '.claude', 'projects', 'x', 's.jsonl');
  fs.mkdirSync(dir, { recursive: true });
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function lane(opts: { recorder?: boolean; recordOnly?: boolean; state?: string } = {}) {
  const recorder = opts.recorder === false ? null : createRecorder({ proof: !opts.recordOnly, dir, now, log: () => undefined });
  const p = new ProviderSessionPlugin({
    home, now, birthMs: () => born, tableStores: () => [], processes: claudeProcess,
    statePath: opts.recordOnly ? path.join(dir, 'session-state.json') : path.join(home, '.provian', opts.state ?? 'full.json'),
    ledger: (() => { const l = new TurnLedger(path.join(home, `${opts.state ?? 'full'}-turns.json`)); return () => l; })(),
    ...(recorder ? { activity: recorder.activity } : {}), ...(opts.recordOnly ? { recordOnly: true } : {}),
  });
  void p.init({ log: vi.fn(), observerDeviceWitness: () => null } as unknown as ProvianObserver);
  return p;
}
const base = () => ({ sessionId: 's', cwd: home, entrypoint: 'cli', isSidechain: false });
const user = (at: number) => JSON.stringify({ ...base(), type: 'user', timestamp: iso(at), message: { role: 'user', content: 'hello' } }) + '\n';
const answer = (id: string, at: number, call?: string) => JSON.stringify({ ...base(), type: 'assistant', timestamp: iso(at), message: { id, type: 'message', role: 'assistant', model: 'model-x', content: call ? [{ type: 'tool_use', id: call, name: 'Bash', input: {} }] : [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n';
const append = (text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, text); fs.utimesSync(file, clock / 1000, clock / 1000); };
async function pass(p: ProviderSessionPlugin, wait = PROVIDER_SESSION_DISCOVERY_MS): Promise<PluginPE[]> { clock += wait; await p.rescan(); return p.drainPEs(); }
const counted = () => recorderMeasures({ fromMs: 0, toMs: clock }, { dir, now }).measures;

describe('the recorder beside the minting lane', () => {
  it('the same work mints the same, with the recorder and without it', async () => {
    const withIt = lane({ state: 'a' }), without = lane({ recorder: false, state: 'b' });
    for (const p of [withIt, without]) await p.start();
    clock += 1_000; born = clock;
    append(user(clock) + answer('m1', clock + 10, 'toolu_1') + answer('m2', clock + 20) + answer('m3', clock + 30, 'toolu_3'));
    const pes: PluginPE[][] = [[], []];
    for (let i = 0; i < 2; i++) { clock += i === 0 ? PROVIDER_SESSION_DISCOVERY_MS : RESPONSE_SETTLE_MS; for (const [n, p] of [withIt, without].entries()) { await p.rescan(); pes[n].push(...p.drainPEs()); } }
    expect(pes[0]).toHaveLength(2);
    expect(pes[0]).toEqual(pes[1]);
    // The recorder also counted the response that called no tool.
    expect(counted()).toMatchObject({ model_responses: 3, person_messages: 1 });
  });

  it('a restart in the middle of a response counts it once, and still knows a person wrote just before', async () => {
    let p = lane({ recordOnly: true });
    await p.start();
    clock += 1_000; born = clock;
    append(user(clock) + answer('m1', clock + 10));
    await pass(p); // m1 is still open
    await p.stop();
    p = lane({ recordOnly: true });
    await p.start();
    append(answer('m2', clock));
    await pass(p, 5_000); await pass(p, RESPONSE_SETTLE_MS); await pass(p, RESPONSE_SETTLE_MS);
    await p.stop();
    expect(counted()).toMatchObject({ model_responses: 2, person_messages: 1, directed_share_bps: 10_000 });
  });

  it('work recorded before proof was turned on never mints; work after it does', async () => {
    const before = lane({ recordOnly: true });
    await before.start();
    clock += 1_000; born = clock;
    append(user(clock) + answer('m1', clock + 10, 'toolu_1'));
    expect(await pass(before)).toEqual([]);
    expect(await pass(before, RESPONSE_SETTLE_MS)).toEqual([]);
    await before.stop();
    expect(fs.readdirSync(path.join(home, '.provian'))).toEqual(['recorder']);
    // Nothing was even put up for a decision: every byte is done with.
    const read = Object.values((JSON.parse(fs.readFileSync(path.join(dir, 'session-state.json'), 'utf8')) as { files: Record<string, { cursor: number }> }).files);
    expect(read.map((f) => f.cursor)).toEqual([fs.statSync(file).size]);
    // The person's wallet is made and the full observer starts.
    clock += 60_000;
    const after = lane();
    await after.start();
    append(answer('m2', clock + 10, 'toolu_2'));
    const pes = [...await pass(after, 5_000), ...await pass(after, RESPONSE_SETTLE_MS)];
    expect(pes.map((x) => x.metadata?.tool_count)).toEqual([1]);
    expect(pes[0].occurredAtMs).toBe(Date.parse(iso(clock)) - 25_000 + 10);
    expect(counted().model_responses).toBe(2);
  });

  it('a fault in the recorder never stops a mint', async () => {
    const p = lane();
    fs.writeFileSync(path.join(dir, 'activity'), 'not a folder');
    await p.start();
    clock += 1_000; born = clock;
    append(answer('m1', clock + 10, 'toolu_1'));
    expect([...await pass(p), ...await pass(p, RESPONSE_SETTLE_MS)]).toHaveLength(1);
  });
});

describe('which envelopes belong to a project', () => {
  const observerWith = (store: CapturingPeStore) => new ProvianObserver({
    idleThresholdMs: 30_000, maxSessionMs: 900_000, tickIntervalMs: 1000, plugins: [], relayUrl: 'https://relay.test', logLevel: 'error', peStore: store,
    credentials: { deviceKey: 'pdk_test', deviceSecret: 'pds_test', relayUrl: 'https://relay.test' },
    onProjectAct: (id, refs, at) => noteProjectActs(id, refs, at, dir),
  });

  it('an act in an assigned folder is noted here by its envelope\'s id, and the envelope says nothing of the project', async () => {
    const p = lane(), store = new CapturingPeStore();
    await p.start();
    clock += 1_000; born = clock;
    append(answer('m1', clock + 10, 'toolu_1'));
    const pes = [...await pass(p), ...await pass(p, RESPONSE_SETTLE_MS)];
    const project = addRecorderProject({ folder: home, name: 'Shop' }, { dir, now });
    append(answer('m2', clock + 10, 'toolu_2'));
    pes.push(...await pass(p, 5_000), ...await pass(p, RESPONSE_SETTLE_MS));
    // The first act came before the folder was assigned. It is not added later.
    expect(pes.map((x) => x.projectRefs)).toEqual([undefined, [project.ref]]);

    const observer = observerWith(store) as unknown as { submitPluginPE(plugin: object, pe: PluginPE, session: null): Promise<string> };
    registerBuiltInLane(observer as unknown as ProvianObserver, p);
    for (const pe of pes) expect(await observer.submitPluginPE(p, pe, null)).toBe('submitted');
    const ids = store.bodies.map((b) => b.pe_id);
    expect(ids).toHaveLength(2);
    expect(JSON.stringify(store.bodies)).not.toContain(project.ref);

    const at = pes[1].occurredAtMs!;
    expect(recorderProjectActs({ projectRef: project.ref }, { dir })).toEqual([ids[1]]);
    expect(recorderProjectActs({ projectRef: project.ref, fromMs: at, toMs: at }, { dir })).toEqual([ids[1]]);
    expect(recorderProjectActs({ projectRef: project.ref, fromMs: at + 1 }, { dir })).toEqual([]);
    expect(recorderProjectActs({ projectRef: `prj_${'0'.repeat(32)}` }, { dir })).toEqual([]);
    expect(recorderProjects({ dir })).toEqual([{ project_ref: project.ref, name: 'Shop', paths: [home] }]);
    // Sent again after a restart, an act is still listed once.
    noteProjectActs(String(ids[1]), [project.ref], at, dir);
    expect(recorderProjectActs({ projectRef: project.ref }, { dir })).toEqual([ids[1]]);
  });
});

describe('with the example app', () => {
  it('a person signed in by email connects, is shown their project, and disconnects', async () => {
    const example = path.join(__dirname, '..', '..', '..', 'examples', 'recorder-app');
    const { createApp } = await import(path.join(example, 'server.mjs')) as { createApp: (o: object) => (req: unknown, res: unknown) => void };
    const { fileStore } = await import(path.join(example, 'store.mjs')) as { fileStore: (d: string) => object };
    const { createServer } = await import('http');
    const mail: Array<{ text: string }> = [];
    const server = createServer(createApp({ origin: 'https://work.example.com', name: 'Work', store: fileStore(path.join(home, 'app')), now, mailer: async (m: { text: string }) => { mail.push(m); } }));
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // The SDK's guard resolves and approves the public name; only the last hop goes to this machine.
    const opts = { dir, now, net: { resolveHost: async () => ['93.184.216.34'], fetchFn: ((u: string | URL | Request, i?: RequestInit) => {
      const { dispatcher: _pinned, ...init } = i as RequestInit & { dispatcher?: unknown };
      return fetch(String(u).replace('https://work.example.com', local), init);
    }) as typeof fetch } };
    // The recorder signs by the system's clock, and the app checks by this test's.
    vi.useFakeTimers({ now: clock, toFake: ['Date'] });
    try {
      let cookie = '';
      const form = async (p: string, fields: Record<string, string>) => {
        const res = await fetch(local + p, { method: 'POST', redirect: 'manual', headers: { origin: 'https://work.example.com', cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
        cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return res.text();
      };
      const page = async () => (await fetch(local, { headers: { cookie } })).text();
      await form('/sign-in', { email: 'ana@example.com' });
      await form('/sign-in/code', { email: 'ana@example.com', code: /\d{6}/.exec(mail[0].text)![0] });
      const code = /PROVIAN_RECORDER_CODE=(\S+) sh/.exec(await form('/connect-code', {}))![1];
      expect(await connectRecorder({ app: 'work.example.com', code: 'WRNG-CODE' }, opts).catch((e: Error) => e.message)).toMatch(/did not accept that code \(HTTP 403\)/);
      expect(await connectRecorder({ app: 'work.example.com', code }, opts)).toMatchObject({ name: 'Work', account: 'ana@example.com' });
      addRecorderProject({ folder: home, name: 'Shop' }, opts);
      shareRecorderActions('work.example.com', true, opts);
      await shareRecorderStatus('work.example.com', true, { name: 'Studio Mac' }, opts);
      const recorder = createRecorder({ proof: false, ...opts, log: () => undefined });
      const p = new ProviderSessionPlugin({ home, now, birthMs: () => born, tableStores: () => [], recordOnly: true, activity: recorder.activity, statePath: path.join(dir, 'session-state.json') });
      await p.start();
      clock += 1_000; born = clock;
      append(user(clock) + answer('m1', clock + 10, 'toolu_1') + answer('m2', clock + 120_000));
      await pass(p); await pass(p, RESPONSE_SETTLE_MS); await p.stop();
      vi.setSystemTime(clock);
      expect(await reportRecorderNow(opts)).toEqual([{ app: 'work.example.com', status: 'sent' }]);
      await recorder.sendStatus();
      const html = await page();
      for (const part of ['Studio Mac', 'Recording since', 'Shop', 'claude-code', 'model-x', '<dd>2 min</dd>', '<td>Bash</td>']) expect(html).toContain(part);
      expect(await disconnectRecorder('work.example.com', opts)).toEqual({ app: 'work.example.com', app_told: true });
      expect(await page()).not.toContain('Disconnect');
    } finally { vi.useRealTimers(); server.close(); }
  });
});
