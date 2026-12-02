/**
 * The web app's QR scanner: Metro hands expo-camera's web camera this module's scanner, the
 * worker loads the pinned decoder from the app's own origin (never a CDN), and that worker
 * decodes a real QR image. Each check has a control that shows it can fail.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-camera/build/web/WebCameraUtils', () => ({ captureImageData: vi.fn() }));

import {
  JSQR_PATH, JSQR_VERSION, QR_WORKER_MAX_STARTS, QR_WORKER_RETRY_BASE_MS, QrDecoderUnavailableError,
  createQrDecoder, qrWorkerSource, scanFrame,
} from '../webQrScanner';
import type { QrWorkerLike } from '../webQrScanner';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../../../..');
const cameraWeb = fs.realpathSync(path.join(repoRoot, 'node_modules/expo-camera/build/ExpoCamera.web.js'));
const upstreamHook = path.join(path.dirname(cameraWeb), 'web/useWebQRScanner.js');
const jsqrFile = path.join(repoRoot, 'node_modules/jsqr/dist/jsQR.js');

type WorkerResult = { type: string; data: string; cornerPoints: unknown[] } | null;

/** Runs the worker source the way a browser would: importScripts, then one message. */
function runWorker(source: string, image: { data: Uint8ClampedArray; width: number; height: number }) {
  const imported: string[] = [];
  const posted: WorkerResult[] = [];
  const sandbox: Record<string, unknown> = {};
  sandbox.self = sandbox;
  sandbox.importScripts = (url: string) => {
    imported.push(url);
    vm.runInContext(fs.readFileSync(jsqrFile, 'utf8'), sandbox);
  };
  sandbox.postMessage = (m: WorkerResult) => posted.push(m);
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  (sandbox.onmessage as (e: { data: typeof image }) => void)({ data: image });
  return { imported, posted };
}

/** A real QR code for `text`, rendered as RGBA pixels with a quiet zone. */
function qrImage(text: string) {
  const QRCode = require('qrcode') as { create(t: string): { modules: { size: number; get(r: number, c: number): number } } };
  const { modules } = QRCode.create(text);
  const scale = 6;
  const quiet = 4;
  const side = (modules.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const r = Math.floor(y / scale) - quiet;
      const c = Math.floor(x / scale) - quiet;
      if (r >= 0 && c >= 0 && r < modules.size && c < modules.size && modules.get(r, c)) {
        const i = (y * side + x) * 4;
        data[i] = data[i + 1] = data[i + 2] = 0;
      }
    }
  }
  return { data, width: side, height: side };
}

describe('web QR scanner', () => {
  it('the worker loads the decoder from the given same-origin URL and decodes a real QR code', () => {
    const url = `https://app.provian.ai${JSQR_PATH}`;
    const { imported, posted } = runWorker(qrWorkerSource(url), qrImage('wc:provian-test@2?relay-protocol=irn'));
    expect(imported).toEqual([url]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: 'qr', data: 'wc:provian-test@2?relay-protocol=irn' });
    expect(posted[0]?.cornerPoints).toHaveLength(4);
  });

  it('control: a frame with no QR code yields null, not a result', () => {
    const blank = { data: new Uint8ClampedArray(120 * 120 * 4).fill(255), width: 120, height: 120 };
    expect(runWorker(qrWorkerSource('https://app.provian.ai/x.js'), blank).posted).toEqual([null]);
  });

  it('names no third-party host: the decoder path is on the app origin', () => {
    expect(JSQR_PATH).toBe(`/vendor/jsqr-${JSQR_VERSION}.js`);
    expect(qrWorkerSource(`https://app.provian.ai${JSQR_PATH}`)).not.toMatch(/jsdelivr|unpkg|cdn/i);
  });

  it('serves the exact decoder version pinned in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    expect(pkg.devDependencies.jsqr).toBe(JSQR_VERSION);
    expect((require(path.join(repoRoot, 'node_modules/jsqr/package.json')) as { version: string }).version).toBe(JSQR_VERSION);
  });

  it("expo-camera's web camera still imports the hook Metro replaces (else the redirect would silently stop)", () => {
    expect(fs.readFileSync(cameraWeb, 'utf8')).toContain("from './web/useWebQRScanner'");
    const upstream = fs.readFileSync(upstreamHook, 'utf8');
    expect(upstream).toContain('export function useWebQRScanner(video, { isEnabled, captureOptions, interval, onScanned, onError, })');
    // Upstream still fetches from the CDN; when it stops, this replacement can be retired.
    expect(upstream).toContain('https://cdn.jsdelivr.net/npm/jsqr@');
  });

  describe('Metro redirect', () => {
    const config = require(path.join(repoRoot, 'metro.config.js')) as {
      resolver: { resolveRequest: (ctx: unknown, name: string, platform: string) => { filePath?: string } };
    };
    const fallback = { filePath: 'DEFAULT' };
    const ctx = (originModulePath: string) => ({ originModulePath, resolveRequest: () => fallback });
    const ours = path.join(repoRoot, 'src/platform/web/webQrScanner.ts');

    it("resolves expo-camera's web scanner import to this module on the web", () => {
      expect(config.resolver.resolveRequest(ctx(cameraWeb), './web/useWebQRScanner', 'web').filePath).toBe(ours);
    });

    it('control: iOS and Android, and other importers, resolve normally', () => {
      expect(config.resolver.resolveRequest(ctx(cameraWeb), './web/useWebQRScanner', 'ios')).toBe(fallback);
      expect(config.resolver.resolveRequest(ctx(cameraWeb), './web/useWebQRScanner', 'android')).toBe(fallback);
      const other = path.join(repoRoot, 'node_modules/some-pkg/build/Other.web.js');
      expect(config.resolver.resolveRequest(ctx(other), './web/useWebQRScanner', 'web')).toBe(fallback);
    });
  });
});

/** A worker that fails on its first message, as one whose decoder script is refused does. */
class FailingWorker implements QrWorkerLike {
  onmessage: QrWorkerLike['onmessage'] = null;
  onerror: QrWorkerLike['onerror'] = null;
  terminated = false;
  postMessage(): void {
    queueMicrotask(() => this.onerror?.({ message: 'importScripts failed', preventDefault: () => undefined } as unknown as ErrorEvent));
  }
  terminate(): void { this.terminated = true; }
}

/** A worker that answers every frame with no code. */
class QuietWorker implements QrWorkerLike {
  onmessage: QrWorkerLike['onmessage'] = null;
  onerror: QrWorkerLike['onerror'] = null;
  postMessage(): void {
    queueMicrotask(() => this.onmessage?.({ data: null } as MessageEvent<null>));
  }
  terminate(): void {}
}

const frame = { data: new Uint8ClampedArray(4), width: 1, height: 1 } as unknown as ImageData;

function harness(make: () => QrWorkerLike) {
  const clock = { t: 0 };
  const workers: QrWorkerLike[] = [];
  let released = 0;
  const decode = createQrDecoder({
    startWorker: () => { const w = make(); workers.push(w); return { worker: w, release: () => { released += 1; } }; },
    now: () => clock.t,
  });
  return { decode, clock, workers, released: () => released };
}

/** Scans `frames` frames, 16 ms apart, the way the hook's loop does, until the loop stops. */
async function scanLoop(decode: (i: ImageData) => Promise<unknown>, clock: { t: number }, frames: number) {
  const errors: string[] = [];
  let ran = 0;
  for (; ran < frames; ran++) {
    const keepGoing = await scanFrame(() => frame, decode as never, () => true, {
      onScanned: () => undefined,
      onError: (e) => { errors.push(e.nativeEvent.message); },
    });
    if (!keepGoing) { ran += 1; break; }
    clock.t += 16;
  }
  return { errors, ran };
}

describe('a failing decoder worker is not respawned every frame', () => {
  it('a failed worker is replaced only after the backoff, and at most QR_WORKER_MAX_STARTS are started', async () => {
    const { decode, clock, workers, released } = harness(() => new FailingWorker());
    const { errors, ran } = await scanLoop(decode, clock, 100_000);
    expect(workers).toHaveLength(QR_WORKER_MAX_STARTS);
    expect(workers.every((w) => (w as FailingWorker).terminated)).toBe(true);
    expect(released()).toBe(QR_WORKER_MAX_STARTS);
    // one report per failed worker; the last one is terminal, and the loop stopped there
    expect(errors).toHaveLength(QR_WORKER_MAX_STARTS);
    expect(errors[errors.length - 1]).toMatch(/^QR decoder unavailable: importScripts failed/);
    expect(ran).toBeLessThan(100_000);
    // the waits between restarts: the base, then twice it
    expect(clock.t).toBeGreaterThanOrEqual(QR_WORKER_RETRY_BASE_MS + 2 * QR_WORKER_RETRY_BASE_MS);
  });

  it('terminal: every later call rejects with QrDecoderUnavailableError and starts no worker', async () => {
    const { decode, clock, workers } = harness(() => new FailingWorker());
    await scanLoop(decode, clock, 100_000);
    clock.t += 10 * 60_000;
    await expect(decode(frame)).rejects.toBeInstanceOf(QrDecoderUnavailableError);
    expect(workers).toHaveLength(QR_WORKER_MAX_STARTS);
  });

  it('a worker the browser refuses to start counts as a failure too', async () => {
    const clock = { t: 0 };
    let starts = 0;
    const decode = createQrDecoder({ startWorker: () => { starts += 1; throw new Error('blocked by policy'); }, now: () => clock.t });
    const { errors } = await scanLoop(decode, clock, 100_000);
    expect(starts).toBe(QR_WORKER_MAX_STARTS);
    expect(errors[errors.length - 1]).toMatch(/^QR decoder unavailable: blocked by policy/);
  });

  it('RED control: a healthy worker is started once and the loop keeps scanning', async () => {
    const { decode, clock, workers } = harness(() => new QuietWorker());
    const { errors, ran } = await scanLoop(decode, clock, 500);
    expect(workers).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(ran).toBe(500);
  });

  it('RED control: without the backoff and cap (a fresh decoder per frame), every frame would start a worker', async () => {
    // The shape the bound replaces: a failed worker is dropped and the next frame starts another.
    const clock = { t: 0 };
    const workers: QrWorkerLike[] = [];
    const respawnEveryFrame = (image: ImageData) => createQrDecoder({
      startWorker: () => { const w = new FailingWorker(); workers.push(w); return { worker: w, release: () => undefined }; },
      now: () => clock.t,
    })(image);
    const { ran } = await scanLoop(respawnEveryFrame, clock, 200);
    expect(ran).toBe(200);
    expect(workers).toHaveLength(200);
  });
});
