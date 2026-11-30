import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Request, Response } from 'express';
import { MemoryRateLimiter } from './memory-rate-limiter';
import {
  LARGE_BODY_PRINCIPAL_LIMIT_PER_MIN,
  LargeBodySlots,
  largeJsonBody,
  type LargeBodyPrecheck,
  SMALL_JSON_BODY_LIMIT_BYTES,
} from './large-body-gate';

const MB = 1024 * 1024;

interface Rig {
  url: { port: number };
  verify: jest.Mock;
  precheck: jest.Mock<Promise<LargeBodyPrecheck>, [Request]>;
  handler: jest.Mock;
  slots: LargeBodySlots;
  close: () => Promise<void>;
}

async function rig(opts: { precheck?: (req: Request) => Promise<LargeBodyPrecheck>; slots?: number; limitBytes?: number; useOldParser?: boolean } = {}): Promise<Rig> {
  const limiter = new MemoryRateLimiter();
  const verify = jest.fn((req: http.IncomingMessage, _res: http.ServerResponse, buf: Buffer) => {
    (req as Request).rawBody = buf.toString('utf8');
  });
  const precheck = jest.fn(opts.precheck ?? (async (req: Request): Promise<LargeBodyPrecheck> =>
    req.headers.authorization === 'DeviceKey good'
      ? { ok: true, principal: 'device:d1', verified: true }
      : { ok: false, status: 401, error: 'Invalid credentials' }));
  const slots = new LargeBodySlots(opts.slots ?? 2);
  const handler = jest.fn((req: Request, res: Response) => { res.json({ bytes: (req.rawBody ?? '').length }); });
  const app = express();
  const limitBytes = opts.limitBytes ?? 53 * MB;
  app.use('/v1/archive/device/parts', opts.useOldParser
    // The parser this route had before the gate: the whole body is buffered before any auth.
    ? express.json({ inflate: false, limit: limitBytes, verify })
    : largeJsonBody({
      limitBytes,
      precheck,
      hasCredential: (req) => typeof req.headers.authorization === 'string',
      slots,
      checkRateLimit: async (key, limit, windowSeconds) => limiter.check(key, limit, windowSeconds),
      verify,
      bucket: 'archive',
    }));
  app.post('/v1/archive/device/parts', handler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return {
    url: { port: (server.address() as AddressInfo).port },
    verify, precheck, handler, slots,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

interface Sent { status: number; bytesWritten: number; body: string }

/**
 * Declares `declared` bytes but writes at most `maxWrite` (in 64 KB chunks, stopping as soon
 * as a response arrives). A refused request answers long before the declared body is sent.
 */
function send(port: number, headers: Record<string, string>, declared: number | 'chunked', maxWrite: number): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/archive/device/parts',
      headers: { 'Content-Type': 'application/json', ...(declared === 'chunked' ? {} : { 'Content-Length': String(declared) }), ...headers } });
    let written = 0;
    let answered = false;
    outgoing.on('response', (res) => {
      answered = true;
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, bytesWritten: written, body }); outgoing.destroy(); });
    });
    outgoing.on('error', (e) => { if (!answered) reject(e); });
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const pump = (): void => {
      while (!answered && written < maxWrite) {
        const piece = written === 0 ? Buffer.concat([Buffer.from('{"p":"'), chunk.subarray(6)]) : chunk;
        const n = Math.min(piece.length, maxWrite - written);
        written += n;
        if (!outgoing.write(piece.subarray(0, n))) { outgoing.once('drain', pump); return; }
      }
      if (!answered && written >= maxWrite) outgoing.end();
    };
    // Send the headers and a first chunk, then give the server a moment to answer before the
    // rest of the body: a gate that refuses unread answers (and closes) inside that window.
    outgoing.write(Buffer.from('{"p":"'));
    written = 6;
    setTimeout(pump, 200);
  });
}

function jsonOf(bytes: number): string {
  return `{"p":"${'x'.repeat(bytes - 8)}"}`;
}

describe('server wiring: every large-body route goes through the gate', () => {
  const server = fs.readFileSync(path.join(__dirname, 'server.ts'), 'utf8');
  const LARGE_ROUTES = ['/v1/meter/batch/mobile', '/v1/meter/batch', '/v1/meter/transit', '/v1/archive/device/parts', '/v1/archive/mobile/parts', '/v1/alchemy/address-activity'];

  it('RED: no body parser in server.ts takes more than the 220 kB default except through largeJsonBody', () => {
    const parsers = [...server.matchAll(/express\.json\(\{[^]*?limit:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(parsers.length).toBeGreaterThan(0); // the global parser is found, so the scan is not vacuous
    expect(parsers).toEqual(['220kb']);
  });

  it.each(LARGE_ROUTES)('%s is mounted with largeJsonBody ahead of the global parser', (route) => {
    const mount = new RegExp(`app\\.use\\((?:\\[[^\\]]*'${route.replace(/\//g, '\\/')}'[^\\]]*\\]|'${route.replace(/\//g, '\\/')}'), largeJsonBody\\(`);
    const at = server.search(mount);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(server.indexOf('app.use(express.json({'));
  });

  it('the app\'s meter route is gated before the device route that also matches it', () => {
    expect(server.indexOf("app.use('/v1/meter/batch/mobile', largeJsonBody(")).toBeLessThan(server.indexOf("app.use(['/v1/meter/batch', '/v1/meter/transit'], largeJsonBody("));
  });
});

describe('large JSON bodies are refused before they are read unless the caller is authenticated', () => {
  it('RED: an anonymous 20 MB upload to the archive parts route is refused 413 without reading the body', async () => {
    const r = await rig();
    try {
      const sent = await send(r.url.port, {}, 20 * MB, 20 * MB);
      expect(sent.status).toBe(413);
      expect(sent.bytesWritten).toBeLessThan(20 * MB); // the answer came before the body was sent
      expect(r.verify).not.toHaveBeenCalled();
      expect(r.precheck).not.toHaveBeenCalled();
      expect(r.handler).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });

  it('negative control: the route\'s previous parser buffers that same anonymous 20 MB body in full', async () => {
    const r = await rig({ useOldParser: true });
    try {
      const sent = await send(r.url.port, {}, 20 * MB, 20 * MB);
      expect(r.verify).toHaveBeenCalledTimes(1);
      expect(sent.bytesWritten).toBe(20 * MB);
    } finally { await r.close(); }
  });

  it('a wrong credential is refused 401 by the precheck, unread', async () => {
    const r = await rig();
    try {
      const sent = await send(r.url.port, { Authorization: 'DeviceKey wrong' }, 20 * MB, 20 * MB);
      expect(sent.status).toBe(401);
      expect(sent.bytesWritten).toBeLessThan(20 * MB);
      expect(r.verify).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });

  it('an authenticated large upload within its limit is read in full and reaches the route', async () => {
    const r = await rig();
    try {
      const body = jsonOf(3 * MB);
      const res = await fetch(`http://127.0.0.1:${r.url.port}/v1/archive/device/parts`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'DeviceKey good' }, body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ bytes: body.length });
      expect(r.slots.active).toBe(0); // the slot is released when the response closes
    } finally { await r.close(); }
  });

  it('a small body is parsed as before with no credential check', async () => {
    const r = await rig();
    try {
      const res = await fetch(`http://127.0.0.1:${r.url.port}/v1/archive/device/parts`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: jsonOf(1024),
      });
      expect(res.status).toBe(200);
      expect(r.precheck).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });

  it('RED: without a Content-Length (chunked) an anonymous body is refused unread', async () => {
    const r = await rig();
    try {
      const sent = await send(r.url.port, {}, 'chunked', 20 * MB);
      expect(sent.status).toBe(413);
      expect(sent.bytesWritten).toBeLessThan(20 * MB);
      expect(r.verify).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });

  it('a chunked authenticated body is cut off at the route maximum while streaming', async () => {
    const r = await rig({ limitBytes: 1 * MB });
    try {
      // The parser stops buffering at the limit (it discards the rest) and refuses with 413.
      const sent = await send(r.url.port, { Authorization: 'DeviceKey good' }, 'chunked', 8 * MB);
      expect(sent.status).toBe(413);
      expect(r.verify).not.toHaveBeenCalled();
      expect(r.handler).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });

  it('a declared length over the route maximum is refused outright', async () => {
    const r = await rig({ limitBytes: 1 * MB });
    try {
      const sent = await send(r.url.port, { Authorization: 'DeviceKey good' }, 2 * MB, 2 * MB);
      expect(sent.status).toBe(413);
      expect(r.precheck).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });

  it('charges the principal before reading: past its limit the upload is refused 429, unread', async () => {
    const r = await rig({ slots: 100 });
    try {
      const body = jsonOf(SMALL_JSON_BODY_LIMIT_BYTES + 1024);
      for (let i = 0; i < LARGE_BODY_PRINCIPAL_LIMIT_PER_MIN; i++) {
        const res = await fetch(`http://127.0.0.1:${r.url.port}/v1/archive/device/parts`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'DeviceKey good' }, body,
        });
        expect(res.status).toBe(200);
      }
      const calls = r.verify.mock.calls.length;
      const sent = await send(r.url.port, { Authorization: 'DeviceKey good' }, 20 * MB, 20 * MB);
      expect(sent.status).toBe(429);
      expect(r.verify.mock.calls.length).toBe(calls);
    } finally { await r.close(); }
  });

  it('a claimed (body-bound) principal is bucketed with its transport IP', async () => {
    const keys: string[] = [];
    const limiter = new MemoryRateLimiter();
    const res = { set: jest.fn(), status: jest.fn(), json: jest.fn(), once: jest.fn() };
    res.set.mockReturnValue(res); res.status.mockReturnValue(res);
    // Zero slots, so the gate stops right after charging both buckets.
    const gate = largeJsonBody({
      limitBytes: 53 * MB, precheck: async () => ({ ok: true, principal: 'device:victim', verified: false }),
      hasCredential: () => true, slots: new LargeBodySlots(0),
      checkRateLimit: async (key, limit, w) => { keys.push(key); return limiter.check(key, limit, w); },
      verify: () => {}, bucket: 'meter',
    });
    await gate({ ip: '2001:db8:1:2::9', headers: { 'content-length': String(10 * MB) }, socket: {} } as unknown as Request,
      res as unknown as Response, jest.fn());
    expect(keys).toEqual(['rl:large-body-ip:meter:2001:db8:1:2::/64', 'rl:large-body:meter:device:victim@2001:db8:1:2::/64']);
    expect(res.status).toHaveBeenCalledWith(503); // no slot: refused unread
  });

  it('caps concurrent large reads per instance: with every slot taken the next upload is refused 503, unread', async () => {
    const r = await rig({ slots: 1 });
    try {
      const release = r.slots.tryAcquire();
      expect(release).not.toBeNull();
      const sent = await send(r.url.port, { Authorization: 'DeviceKey good' }, 20 * MB, 20 * MB);
      expect(sent.status).toBe(503);
      expect(r.verify).not.toHaveBeenCalled();
      release?.();
    } finally { await r.close(); }
  });

  it('a credential check that cannot run answers 503 and reads nothing', async () => {
    const r = await rig({ precheck: async () => { throw new Error('firestore unavailable'); } });
    try {
      const sent = await send(r.url.port, { Authorization: 'DeviceKey good' }, 20 * MB, 20 * MB);
      expect(sent.status).toBe(503);
      expect(r.verify).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });
});
