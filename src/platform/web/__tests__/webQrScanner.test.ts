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

import { JSQR_PATH, JSQR_VERSION, qrWorkerSource } from '../webQrScanner';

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
