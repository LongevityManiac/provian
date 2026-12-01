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

let decoder: Decode | null = null;

/** One worker for the page, started on the first frame scanned. A failed worker is replaced on the next frame. */
function getDecoder(): Decode {
  if (decoder) return decoder;
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return async () => {
      throw new Error('QR scanning needs a browser');
    };
  }
  const source = qrWorkerSource(`${window.location.origin}${JSQR_PATH}`);
  const workerUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(workerUrl);
  const pending: Pending[] = [];
  worker.onmessage = (e: MessageEvent<BarcodeScanningResult | null>) => {
    pending.shift()?.resolve(e.data);
  };
  worker.onerror = (e: ErrorEvent) => {
    e.preventDefault();
    worker.terminate();
    URL.revokeObjectURL(workerUrl);
    if (decoder === decode) decoder = null;
    const error = new Error(`QR decoder failed: ${e.message || 'worker error'}`);
    for (const p of pending.splice(0)) p.reject(error);
  };
  const decode: Decode = (image) =>
    new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      worker.postMessage(image);
    });
  decoder = decode;
  return decode;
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
      if (!isRunning.current || !scanned) {
        stop();
        return;
      }
      try {
        const image = captureImageData(video.current, options);
        if (image) {
          const result = await getDecoder()(image);
          if (isRunning.current && result?.data) scanned({ nativeEvent: result });
        }
      } catch (error) {
        failed?.({ nativeEvent: { message: error instanceof Error ? error.message : String(error) } });
      } finally {
        const every = latest.current.interval;
        if (every === 0) {
          stop();
        } else if (isRunning.current) {
          timeout.current = setTimeout(() => {
            void scanAsync();
          }, !every || every < 0 ? 16 : every);
        }
      }
    };

    void scanAsync();
    return stop;
  }, [isEnabled, video]);
}
