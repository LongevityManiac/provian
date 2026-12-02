/**
 * Web app: the QR scanner behind expo-camera's CameraView, with its decoder served by this app.
 *
 * expo-camera's own web scanner downloads its decoder (jsQR) from a public CDN inside a worker.
 * The web app's content policy loads script only from app.provian.ai, so that download is
 * refused and the camera never recognizes a code. Metro resolves expo-camera's import of its
 * scanner hook to this module on the web (see metro.config.js), and this module loads the same
 * decoder, pinned in package.json, from this app's own origin. The content policy is unchanged.
 *
 * The web deploy copies `node_modules/jsqr/dist/jsQR.js` to `JSQR_PATH` in the exported app.
 */
import * as React from 'react';
import type { BarcodeScanningResult, CameraPictureOptions, MountErrorListener } from 'expo-camera';
import { captureImageData } from 'expo-camera/build/web/WebCameraUtils';

/** Where the web app serves the pinned decoder. The version matches jsqr in package.json. */
export const JSQR_VERSION = '1.2.0';
export const JSQR_PATH = `/vendor/jsqr-${JSQR_VERSION}.js`;

/**
 * The worker's whole source. It is a fixed string rather than a serialized function, so the
 * bundler's transforms can never change what runs in the worker.
 */
export function qrWorkerSource(decoderUrl: string): string {
  return [
    `importScripts(${JSON.stringify(decoderUrl)});`,
    'self.onmessage = function (e) {',
    '  var img = e.data;',
    "  var code = self.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });",
    '  if (!code || typeof code.data !== "string" || code.data === "") { self.postMessage(null); return; }',
    '  var l = code.location;',
    '  self.postMessage({',
    "    type: 'qr',",
    '    data: code.data,',
    '    cornerPoints: l ? [l.topLeftCorner, l.bottomLeftCorner, l.topRightCorner, l.bottomRightCorner] : [],',
    '    bounds: { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } }',
    '  });',
    '};',
  ].join('\n');
}

type Pending = { resolve: (value: BarcodeScanningResult | null) => void; reject: (reason: Error) => void };
type Decode = (image: ImageData) => Promise<BarcodeScanningResult | null>;

/** How many decoder workers a page may start before the scanner gives up. */
export const QR_WORKER_MAX_STARTS = 3;
/** The wait before the first restart after a worker fails; each later restart waits twice as long. */
export const QR_WORKER_RETRY_BASE_MS = 1_000;

/**
 * The scanner's terminal state: every allowed worker failed, so no further worker is started and
 * the scan loop stops. The caller sees it once through `onError`.
 */
export class QrDecoderUnavailableError extends Error {
  constructor(reason: string) {
    super(`QR decoder unavailable: ${reason}. Reload the page to try again.`);
    this.name = 'QrDecoderUnavailableError';
  }
}

/** The part of a Worker the decoder uses. */
export interface QrWorkerLike {
  onmessage: ((e: MessageEvent<BarcodeScanningResult | null>) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  postMessage(image: ImageData): void;
  terminate(): void;
}

export interface QrDecoderDeps {
  /** Starts one worker; throws when the browser refuses it. `release` frees what the start allocated. */
  startWorker: () => { worker: QrWorkerLike; release: () => void };
  now: () => number;
}

/**
 * One worker at a time. A worker that fails rejects the frames it held and is replaced only after a
 * backoff (frames in the wait decode to nothing). After `QR_WORKER_MAX_STARTS` failed workers the
 * decoder is terminal: every call rejects with `QrDecoderUnavailableError` and no worker is started.
 */
export function createQrDecoder(deps: QrDecoderDeps): Decode {
  let active: Decode | null = null;
  let failures = 0;
  let retryAt = 0;
  let lastReason = 'worker error';

  const fail = (reason: string): Error => {
    failures += 1;
    lastReason = reason;
    retryAt = deps.now() + QR_WORKER_RETRY_BASE_MS * 2 ** (failures - 1);
    return failures >= QR_WORKER_MAX_STARTS
      ? new QrDecoderUnavailableError(reason)
      : new Error(`QR decoder failed: ${reason}`);
  };

  const start = (): Decode | Error => {
    let started: { worker: QrWorkerLike; release: () => void };
    try {
      started = deps.startWorker();
    } catch (error) {
      return fail(error instanceof Error && error.message ? error.message : 'worker refused');
    }
    const { worker, release } = started;
    const pending: Pending[] = [];
    worker.onmessage = (e) => {
      pending.shift()?.resolve(e.data);
    };
    const decode: Decode = (image) =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        worker.postMessage(image);
      });
    worker.onerror = (e) => {
      e.preventDefault();
      worker.terminate();
      release();
      if (active === decode) active = null;
      const error = fail(e.message || 'worker error');
      for (const p of pending.splice(0)) p.reject(error);
    };
    return decode;
  };

  return (image) => {
    if (failures >= QR_WORKER_MAX_STARTS) return Promise.reject(new QrDecoderUnavailableError(lastReason));
    if (!active) {
      if (failures > 0 && deps.now() < retryAt) return Promise.resolve(null);
      const started = start();
      if (started instanceof Error) return Promise.reject(started);
      active = started;
    }
    return active(image);
  };
}

let decoder: Decode | null = null;

/** The page's decoder, created on the first frame scanned. */
function getDecoder(): Decode {
  if (decoder) return decoder;
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return async () => {
      throw new QrDecoderUnavailableError('QR scanning needs a browser');
    };
  }
  const source = qrWorkerSource(`${window.location.origin}${JSQR_PATH}`);
  decoder = createQrDecoder({
    startWorker: () => {
      const workerUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      try {
        return { worker: new Worker(workerUrl), release: () => URL.revokeObjectURL(workerUrl) };
      } catch (error) {
        URL.revokeObjectURL(workerUrl);
        throw error;
      }
    },
    now: () => Date.now(),
  });
  return decoder;
}

type ScanCallbacks = {
  onScanned?: (scanningResult: { nativeEvent: BarcodeScanningResult }) => void;
  onError?: MountErrorListener;
};

/**
 * One frame of the scan loop: capture, decode, report. Returns false when the loop must stop: the
 * decoder is terminal (reported once through `onError`) or there is no one to report a code to.
 */
export async function scanFrame(
  capture: () => ImageData | null,
  decode: Decode,
  isRunning: () => boolean,
  { onScanned, onError }: ScanCallbacks,
): Promise<boolean> {
  if (!onScanned) return false;
  try {
    const image = capture();
    if (image) {
      const result = await decode(image);
      if (isRunning() && result?.data) onScanned({ nativeEvent: result });
    }
    return true;
  } catch (error) {
    onError?.({ nativeEvent: { message: error instanceof Error ? error.message : String(error) } });
    return !(error instanceof QrDecoderUnavailableError);
  }
}

/** Same contract as expo-camera's `useWebQRScanner`, which ExpoCamera.web calls. */
export function useWebQRScanner(
  video: React.MutableRefObject<HTMLVideoElement | null>,
  {
    isEnabled,
    captureOptions,
    interval,
    onScanned,
    onError,
  }: {
    isEnabled: boolean;
    captureOptions: Pick<CameraPictureOptions, 'scale' | 'isImageMirror'>;
    interval?: number;
    onScanned?: (scanningResult: { nativeEvent: BarcodeScanningResult }) => void;
    onError?: MountErrorListener;
  },
): void {
  const isRunning = React.useRef<boolean>(false);
  const timeout = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The latest callbacks, so a re-render never leaves the loop calling stale ones.
  const latest = React.useRef({ captureOptions, interval, onScanned, onError });
  latest.current = { captureOptions, interval, onScanned, onError };

  React.useEffect(() => {
    if (!isEnabled) return undefined;
    isRunning.current = true;

    const stop = (): void => {
      isRunning.current = false;
      clearTimeout(timeout.current);
    };

    const scanAsync = async (): Promise<void> => {
      const { captureOptions: options, onScanned: scanned, onError: failed } = latest.current;
      if (!isRunning.current) {
        stop();
        return;
      }
      const keepGoing = await scanFrame(
        () => captureImageData(video.current, options),
        getDecoder(),
        () => isRunning.current,
        { onScanned: scanned, onError: failed },
      );
      if (!keepGoing) {
        stop();
        return;
      }
      const every = latest.current.interval;
      if (every === 0) {
        stop();
      } else if (isRunning.current) {
        timeout.current = setTimeout(() => {
          void scanAsync();
        }, !every || every < 0 ? 16 : every);
      }
    };

    void scanAsync();
    return stop;
  }, [isEnabled, video]);
}
