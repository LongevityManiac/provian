/**
 * Standing-feed sinks — where the publisher writes the feed's static files.
 *
 * The feed is a set of static files a CDN serves; gates poll the CDN, never the relay. The
 * publisher writes through this interface. Two implementations exist:
 *
 * - {@link R2StandingFeedSink} (`STANDING_FEED_SINK=r2`): a Cloudflare R2 bucket, written through
 *   R2's S3-compatible API with AWS Signature Version 4 and served as static files from the
 *   bucket's custom domain through Cloudflare's edge cache. Each write replaces one object whole.
 * - {@link LocalDirectoryStandingFeedSink} (`STANDING_FEED_SINK_DIR`): a local directory. Every
 *   write is atomic (temporary file + rename), so a reader never sees half a file.
 *
 * Only the file shapes the feed defines may be written (`feed/v1/head.json`, `feed/v1/halts.json` and
 * `feed/v1/segments/<first seq>.json`); any other path is refused, so a caller can never write
 * outside the feed's tree.
 */
import fs from 'fs';
import path from 'path';
import { amzDateOf, sha256Hex, signSigV4 } from './sigv4';

export const STANDING_FEED_SINK_DIR_ENV = 'STANDING_FEED_SINK_DIR';
export const FEED_HEAD_PATH = 'feed/v1/head.json';
/** Every handle halted now, for a gate that starts with no history. Rewritten every run, like the head. */
export const FEED_HALTS_PATH = 'feed/v1/halts.json';
/** A segment's file name is its first sequence number, zero-padded to 12 digits. */
export const feedSegmentPath = (firstSeq: number): string => `feed/v1/segments/${String(firstSeq).padStart(12, '0')}.json`;

const FEED_PATH_RE = /^feed\/v1\/(?:head|halts|segments\/[0-9]{12})\.json$/;

/** True only for the feed's own file paths. */
export function isStandingFeedPath(p: string): boolean {
  return typeof p === 'string' && FEED_PATH_RE.test(p);
}

export interface StandingFeedPutOptions {
  readonly ifNoneMatch?: '*';
}

export interface StandingFeedSink {
  /** Write (or replace) one feed file. Throws on any failure; never half-writes. */
  put(relativePath: string, body: string, opts?: StandingFeedPutOptions): Promise<void>;
}

export class LocalDirectoryStandingFeedSink implements StandingFeedSink {
  constructor(private readonly root: string) {
    if (!path.isAbsolute(root)) throw new Error('standing feed sink directory must be an absolute path');
  }

  async put(relativePath: string, body: string, opts?: StandingFeedPutOptions): Promise<void> {
    if (!isStandingFeedPath(relativePath)) throw new Error(`standing feed path refused: ${relativePath}`);
    const target = path.join(this.root, relativePath);
    if (opts?.ifNoneMatch === '*' && fs.existsSync(target)) {
      throw new Error(`standing feed write failed: ${relativePath}: http_412`);
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, body, { encoding: 'utf8', mode: 0o644 });
    await fs.promises.rename(tmp, target);
  }
}

/**
 * Seconds a reader (or the edge cache) may keep each file. The head is rewritten every run, so it
 * is short; a segment after the first is written once, so it may be kept longer; the first segment
 * is not kept at all (see {@link feedCacheControl}). A gate's staleness limit is far above both.
 */
export const FEED_HEAD_MAX_AGE_SECONDS = 30;
export const FEED_SEGMENT_MAX_AGE_SECONDS = 300;
export const FEED_CONTENT_TYPE = 'application/json';

/**
 * The Cache-Control each feed file is written with. The head is rewritten every run. The first
 * segment is the one file replaced after it is first written (the empty segment of a feed with no
 * events yet), so it is never kept; every later segment is written once.
 */
export function feedCacheControl(relativePath: string): string {
  const maxAge = relativePath === FEED_HEAD_PATH || relativePath === FEED_HALTS_PATH ? FEED_HEAD_MAX_AGE_SECONDS
    : relativePath === feedSegmentPath(1) ? 0 : FEED_SEGMENT_MAX_AGE_SECONDS;
  return `public, max-age=${maxAge}, no-transform`;
}

// =============================================================================
// Cloudflare R2
// =============================================================================

export const STANDING_FEED_SINK_ENV = 'STANDING_FEED_SINK';
export const STANDING_FEED_R2_ACCOUNT_ID_ENV = 'STANDING_FEED_R2_ACCOUNT_ID';
export const STANDING_FEED_R2_BUCKET_ENV = 'STANDING_FEED_R2_BUCKET';
export const STANDING_FEED_R2_ACCESS_KEY_ID_ENV = 'STANDING_FEED_R2_ACCESS_KEY_ID';
export const STANDING_FEED_R2_SECRET_ACCESS_KEY_ENV = 'STANDING_FEED_R2_SECRET_ACCESS_KEY';
/** R2's SigV4 region and service. */
export const R2_REGION = 'auto';
export const R2_SERVICE = 's3';
/** How long one object write may take before it counts as failed. */
export const R2_PUT_TIMEOUT_MS = 20_000;

const R2_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;
const R2_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const R2_KEY_RE = /^[A-Za-z0-9]{16,128}$/;

export interface R2SinkConfig {
  readonly accountId: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** The one network call the sink makes (an injected fetch in tests). */
export type FeedFetch = (url: string, init: { method: 'PUT'; headers: Record<string, string>; body: string; redirect: 'error'; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** The R2 endpoint of one object: `https://<account id>.r2.cloudflarestorage.com/<bucket>/<key>`. */
export function r2ObjectUrl(config: Pick<R2SinkConfig, 'accountId' | 'bucket'>, relativePath: string): string {
  return `https://${config.accountId}.r2.cloudflarestorage.com/${config.bucket}/${relativePath}`;
}

/** A Cloudflare R2 bucket sink: each put is one signed whole-object PUT; any non-2xx throws. */
export class R2StandingFeedSink implements StandingFeedSink {
  constructor(
    private readonly config: R2SinkConfig,
    private readonly fetchImpl: FeedFetch = (url, init) => fetch(url, init),
    private readonly nowMs: () => number = Date.now,
  ) {
    if (!R2_ACCOUNT_ID_RE.test(config.accountId)) throw new Error('standing feed R2 account id is not an account id');
    if (!R2_BUCKET_RE.test(config.bucket)) throw new Error('standing feed R2 bucket name is not a bucket name');
    if (!R2_KEY_RE.test(config.accessKeyId) || !R2_KEY_RE.test(config.secretAccessKey)) throw new Error('standing feed R2 credentials are malformed');
  }

  /** The signed request for one write (exported shape for tests). */
  signedPut(relativePath: string, body: string, opts?: StandingFeedPutOptions): { url: string; headers: Record<string, string> } {
    if (!isStandingFeedPath(relativePath)) throw new Error(`standing feed path refused: ${relativePath}`);
    const url = r2ObjectUrl(this.config, relativePath);
    const amzDate = amzDateOf(this.nowMs());
    const payloadSha256 = sha256Hex(Buffer.from(body, 'utf8'));
    const headersToSign: Record<string, string> = {
      'cache-control': feedCacheControl(relativePath),
      'content-type': FEED_CONTENT_TYPE,
      ...(opts?.ifNoneMatch ? { 'if-none-match': opts.ifNoneMatch } : {}),
      'x-amz-content-sha256': payloadSha256,
      'x-amz-date': amzDate,
    };
    const signed = signSigV4({
      method: 'PUT',
      url,
      headers: headersToSign,
      payloadSha256,
      region: R2_REGION,
      service: R2_SERVICE,
      amzDate,
    }, { accessKeyId: this.config.accessKeyId, secretAccessKey: this.config.secretAccessKey });
    // fetch sets Host from the URL itself (the same value that was signed).
    const { host: _host, ...headers } = signed.headers;
    return { url, headers };
  }

  async put(relativePath: string, body: string, opts?: StandingFeedPutOptions): Promise<void> {
    const { url, headers } = this.signedPut(relativePath, body, opts);
    let res: { status: number; text(): Promise<string> };
    try {
      res = await this.fetchImpl(url, { method: 'PUT', headers, body, redirect: 'error', signal: AbortSignal.timeout(R2_PUT_TIMEOUT_MS) });
    } catch (err) {
      throw new Error(`standing feed write failed: ${relativePath}: ${err instanceof Error ? err.message : 'request failed'}`);
    }
    if (res.status < 200 || res.status >= 300) {
      await res.text().catch(() => '');
      throw new Error(`standing feed write failed: ${relativePath}: http_${res.status}`);
    }
  }
}

/** The R2 settings from the environment; any missing or malformed one refuses (never a fallback). */
export function r2SinkConfigFromEnv(env: Record<string, string | undefined>): R2SinkConfig {
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`standing feed sink r2 needs ${name}`);
    return v;
  };
  return {
    accountId: need(STANDING_FEED_R2_ACCOUNT_ID_ENV),
    bucket: need(STANDING_FEED_R2_BUCKET_ENV),
    accessKeyId: need(STANDING_FEED_R2_ACCESS_KEY_ID_ENV),
    secretAccessKey: need(STANDING_FEED_R2_SECRET_ACCESS_KEY_ENV),
  };
}

/**
 * The configured sink, or null when none is configured (the publisher then refuses to run).
 * `STANDING_FEED_SINK=r2` selects R2, every setting required; with it unset, a local directory
 * (`STANDING_FEED_SINK_DIR`) is used when named. Any other sink name refuses rather than falling back.
 */
export async function resolveStandingFeedSink(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: FeedFetch,
): Promise<StandingFeedSink | null> {
  const kind = env[STANDING_FEED_SINK_ENV]?.trim();
  if (kind === 'r2') return new R2StandingFeedSink(r2SinkConfigFromEnv(env), fetchImpl);
  if (kind !== undefined && kind !== '') throw new Error(`standing feed sink unknown: ${kind}`);
  const dir = env[STANDING_FEED_SINK_DIR_ENV];
  if (typeof dir !== 'string' || dir.trim().length === 0) return null;
  return new LocalDirectoryStandingFeedSink(dir.trim());
}
