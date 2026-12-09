/** A minimal Chrome DevTools Protocol driver (Node 22+: global WebSocket and fetch). */
import { spawn, type ChildProcess } from 'node:child_process';

export const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface Browser { proc: ChildProcess; port: number; close(): Promise<void> }

export async function launchChrome(opts: { profile: string; headless: boolean; fakeAudioWav?: string; audible?: boolean }): Promise<Browser> {
  const port = 9400 + Math.floor(Math.random() * 500);
  const args = [
    `--user-data-dir=${opts.profile}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check',
    // One --disable-features switch only (a second would replace the first). The audio service's
    // sandbox cannot open the fake microphone's file, which then plays silence.
    '--disable-features=Translate,AudioServiceSandbox', '--autoplay-policy=no-user-gesture-required',
    // The microphone is a fake device playing a spoken question (the voice exchange); its prompt is answered yes.
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    ...(opts.fakeAudioWav ? [`--use-file-for-fake-audio-capture=${opts.fakeAudioWav}`] : []),
    // Nothing the pages play reaches the speakers: a provider answering a voice check aloud on the
    // operator's Mac at dawn is a voice from nowhere. The microphone side is unaffected.
    ...(opts.audible ? [] : ['--mute-audio']),
    ...(opts.headless ? ['--headless=new'] : ['--window-size=430,932']),
    'about:blank',
  ];
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`http://localhost:${port}/json/version`)).ok) break; } catch { /* starting */ }
    await sleep(100);
  }
  return {
    proc, port,
    async close() {
      try { const pg = await openPage(port); await pg.send('Browser.close'); } catch { /* gone */ }
      await sleep(500); try { proc.kill(); } catch { /* gone */ }
    },
  };
}

export interface CdpEvent { method: string; params: Record<string, unknown> }
export interface Page {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  on(fn: (e: CdpEvent) => void): void;
  close(): void;
}

export async function openPage(port: number): Promise<Page> {
  const target = await (await fetch(`http://localhost:${port}/json/new?about:blank`, { method: 'PUT' })).json() as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('devtools socket failed')); });
  let id = 0;
  const pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  const listeners: Array<(e: CdpEvent) => void> = [];
  ws.onmessage = (ev: MessageEvent) => {
    const m = JSON.parse(String(ev.data)) as { id?: number; error?: { message: string }; result?: unknown; method?: string; params?: Record<string, unknown> };
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id)!; pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
    } else if (m.method) for (const l of listeners) l({ method: m.method, params: m.params ?? {} });
  };
  const send = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => new Promise<T>((res, rej) => {
    const i = ++id; pending.set(i, { res: res as (v: unknown) => void, rej }); ws.send(JSON.stringify({ id: i, method, params }));
  });
  return {
    send,
    async evaluate<T>(expression: string): Promise<T> {
      const r = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.text ?? 'exception'}`);
      return r.result?.value as T;
    },
    on: (fn) => { listeners.push(fn); },
    close: () => ws.close(),
  };
}
