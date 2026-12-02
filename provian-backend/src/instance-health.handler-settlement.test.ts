/**
 * The request deadline retires the process only for a handler that is still running at the
 * deadline. A client hanging up, an async handler that rejects, and a slow download are not
 * reasons to retire an instance. Each case runs the real requestDeadline on a real server.
 */
import express from 'express';
import http from 'http';
import net from 'net';
import { PassThrough, Readable } from 'stream';
import type { AddressInfo } from 'net';
import type { Request, Response } from 'express';
import { installHandlerSettlement, pipeWithProgressDeadline, requestDeadline, watchHandler } from './instance-health';
import type { NextFunction } from 'express';

const DEADLINE_MS = 150;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(app: express.Express): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Sends the head and part of a declared body, then resets the connection. */
async function abortMidBody(port: number, path: string, contentType: string): Promise<void> {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: ${contentType}\r\nContent-Length: 1000\r\n\r\n0123456789`);
  await sleep(30);
  socket.destroy();
}

function stopper(): jest.Mock<never, []> {
  return jest.fn() as unknown as jest.Mock<never, []>;
}

it('the Express layer is the shape the settlement hook wraps (an upgrade must fail here, not silently)', () => {
  expect(installHandlerSettlement()).toBe(true);
});

it('a client aborting mid-body on a route that reads its own body never retires the instance', async () => {
  const stop = stopper();
  let settled = false;
  const app = express().use(requestDeadline(stop, DEADLINE_MS)).post('/read', async (req: Request, res: Response) => {
    try {
      for await (const chunk of req) void chunk;
      res.json({ ok: true });
    } catch {
      // The shape that retired instances: no answer is possible once the socket is gone.
      if (!res.headersSent && !res.destroyed) res.status(400).json({ error: 'incomplete' });
    } finally {
      settled = true;
    }
  });
  const { port, close } = await listen(app);
  try {
    await abortMidBody(port, '/read', 'text/plain');
    await sleep(DEADLINE_MS * 3);
  } finally { await close(); }
  expect(settled).toBe(true);
  expect(stop).not.toHaveBeenCalled();
});

it('negative control: a handler still running after the client hung up still trips the deadline', async () => {
  const stop = stopper();
  const app = express().use(requestDeadline(stop, DEADLINE_MS)).post('/read', async (req: Request) => {
    try { for await (const chunk of req) void chunk; } catch { /* client gone */ }
    await new Promise<never>(() => { /* stuck dependency: never settles */ });
  });
  const { port, close } = await listen(app);
  try {
    await abortMidBody(port, '/read', 'text/plain');
    await sleep(DEADLINE_MS * 3);
  } finally { await close(); }
  expect(stop).toHaveBeenCalledTimes(1);
});

it('an async handler that rejects before responding answers 500 and never retires the instance', async () => {
  const stop = stopper();
  const app = express().use(requestDeadline(stop, DEADLINE_MS)).get('/boom', async () => {
    await sleep(5);
    throw new Error('handler bug');
  });
  const { port, close } = await listen(app);
  const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/boom' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject);
    });
    expect(status).toBe(500);
    await sleep(DEADLINE_MS * 3);
  } finally { errors.mockRestore(); await close(); }
  expect(stop).not.toHaveBeenCalled();
});

it('an async handler that rejects after the client hung up never retires the instance', async () => {
  const stop = stopper();
  const app = express().use(requestDeadline(stop, DEADLINE_MS)).post('/read', async (req: Request) => {
    for await (const chunk of req) void chunk; // throws when the client aborts
  });
  const { port, close } = await listen(app);
  const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await abortMidBody(port, '/read', 'text/plain');
    await sleep(DEADLINE_MS * 3);
  } finally { errors.mockRestore(); await close(); }
  expect(stop).not.toHaveBeenCalled();
});

it('a middleware that rejects with no reason does not pass the request on to the next handler', async () => {
  const stop = stopper();
  const reached = jest.fn((_req: Request, res: Response) => { res.json({ reached: true }); });
  const app = express().use(requestDeadline(stop, DEADLINE_MS))
    // eslint-disable-next-line prefer-promise-reject-errors
    .use(async () => { await Promise.reject(undefined); })
    .get('/guarded', reached);
  const { port, close } = await listen(app);
  const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/guarded' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject);
    });
    expect(status).toBe(500);
  } finally { errors.mockRestore(); await close(); }
  expect(reached).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

it('negative control: a connected client whose handler resolved without answering still trips the deadline', async () => {
  // A handler may resolve while a callback or pipe still owns the response; only the
  // deadline can tell that apart from a request nobody will ever answer.
  const stop = stopper();
  const app = express().use(requestDeadline(stop, DEADLINE_MS)).get('/silent', async () => { await sleep(1); });
  const { port, close } = await listen(app);
  const request = http.get({ host: '127.0.0.1', port, path: '/silent' });
  request.on('error', () => undefined);
  try {
    await sleep(DEADLINE_MS * 3);
  } finally { request.destroy(); await close(); }
  expect(stop).toHaveBeenCalledTimes(1);
});

it('a middleware that passes the request on is not mistaken for a finished handler', async () => {
  const stop = stopper();
  let finished = false;
  const app = express().use(requestDeadline(stop, DEADLINE_MS))
    .use(async (_req, _res, next) => { await sleep(1); next(); })
    .post('/read', async (req: Request) => {
      try { for await (const chunk of req) void chunk; } catch { /* client gone */ }
      await new Promise<never>(() => { /* stuck */ });
      finished = true;
    });
  const { port, close } = await listen(app);
  try {
    await abortMidBody(port, '/read', 'text/plain');
    await sleep(DEADLINE_MS * 3);
  } finally { await close(); }
  expect(finished).toBe(false);
  expect(stop).toHaveBeenCalledTimes(1);
});

it('watchHandler waits for the handler, not for the client, after a hang-up', async () => {
  const events: string[] = [];
  let finish!: () => void;
  const app = express().post('/read', async (req: Request, res: Response) => {
    watchHandler(res, { done: () => events.push('done') });
    try { for await (const chunk of req) void chunk; } catch { events.push('aborted'); }
    await new Promise<void>((resolve) => { finish = resolve; });
    events.push('handler-finished');
  });
  installHandlerSettlement();
  const { port, close } = await listen(app);
  try {
    await abortMidBody(port, '/read', 'text/plain');
    await sleep(50);
    expect(events).toEqual(['aborted']); // the client is gone; the handler still holds its work
    finish();
    await sleep(20);
    expect(events).toEqual(['aborted', 'handler-finished', 'done']);
  } finally { await close(); }
});

describe('a middleware that hands next to work it does not await or return', () => {
  // The shape `async (req, res, next) => { authenticate(req, res, next); return; }`: the
  // middleware's promise settles at once, and the auth work passes the request on later.
  const RESUME_DEADLINE_MS = 200;
  const AUTH_MS = 80;
  const HANG_UP_MS = 30;

  function app(stop: jest.Mock<never, []>, opts: { returns: boolean; handler: (req: Request, res: Response) => Promise<unknown> }): express.Express {
    const authenticate = (_req: Request, _res: Response, next: NextFunction): Promise<void> =>
      new Promise((resolve) => setTimeout(() => { next(); resolve(); }, AUTH_MS));
    return express().use(requestDeadline(stop, RESUME_DEADLINE_MS))
      .get('/work', opts.returns
        ? (req: Request, res: Response, next: NextFunction) => authenticate(req, res, next)
        : async (req: Request, res: Response, next: NextFunction) => { void authenticate(req, res, next); return; },
      opts.handler);
  }

  async function run(target: express.Express, hangUp: boolean): Promise<void> {
    const { port, close } = await listen(target);
    const request = http.get({ host: '127.0.0.1', port, path: '/work' }, (res) => res.resume());
    request.on('error', () => undefined);
    try {
      if (hangUp) { await sleep(HANG_UP_MS); request.destroy(); }
      await sleep(RESUME_DEADLINE_MS * 2);
    } finally { request.destroy(); await close(); }
  }

  const stuck = (): Promise<never> => new Promise<never>(() => { /* stuck dependency */ });

  it('RED: a hang-up before auth passes the request on does not exempt a stuck handler from the deadline', async () => {
    const stop = stopper();
    await run(app(stop, { returns: false, handler: stuck }), true);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('control: the same stuck handler trips the deadline when the wrapper returns its promise', async () => {
    const stop = stopper();
    await run(app(stop, { returns: true, handler: stuck }), true);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('control: the same stuck handler trips the deadline with no hang-up', async () => {
    const stop = stopper();
    await run(app(stop, { returns: false, handler: stuck }), false);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('control: after the hang-up, a resumed handler that settles does not retire the instance', async () => {
    const stop = stopper();
    await run(app(stop, { returns: false, handler: async () => { await sleep(10); } }), true);
    expect(stop).not.toHaveBeenCalled();
  });

  it('the deadline re-armed on resume counts from the original start, not from the resume', async () => {
    const stop = stopper();
    const deadline = 300;
    const authMs = 200;
    let stoppedAt = 0;
    const started = Date.now();
    stop.mockImplementation((() => { stoppedAt = Date.now() - started; }) as unknown as () => never);
    const target = express().use(requestDeadline(stop, deadline))
      .get('/work', async (_req: Request, _res: Response, next: NextFunction) => { setTimeout(next, authMs); return; }, stuck);
    const { port, close } = await listen(target);
    const request = http.get({ host: '127.0.0.1', port, path: '/work' }, (res) => res.resume());
    request.on('error', () => undefined);
    try {
      await sleep(HANG_UP_MS); request.destroy();
      await sleep(deadline + authMs);
    } finally { await close(); }
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stoppedAt).toBeLessThan(deadline + 100); // a fresh full deadline would fire near 500 ms
  });
});

describe('a streamed download', () => {
  it('a slow reader that keeps taking data is served past the request deadline', async () => {
    const stop = stopper();
    const app = express().use(requestDeadline(stop, DEADLINE_MS)).get('/download', async (_req, res) => {
      const source = new PassThrough();
      let sent = 0;
      const tick = setInterval(() => {
        source.write(Buffer.alloc(256, 1));
        sent += 1;
        if (sent === 20) { clearInterval(tick); source.end(); }
      }, 20); // ~400 ms of output, well past the 150 ms deadline
      pipeWithProgressDeadline(source, res, 100, 256);
    });
    const { port, close } = await listen(app);
    try {
      const bytes = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/download' }, (res) => {
          let n = 0; res.on('data', (c: Buffer) => { n += c.length; }); res.on('end', () => resolve(n));
        }).on('error', reject);
      });
      expect(bytes).toBe(20 * 256);
    } finally { await close(); }
    expect(stop).not.toHaveBeenCalled();
  });

  it('a stalled download is cut off on its own connection without retiring the instance', async () => {
    const stop = stopper();
    const source = new Readable({ read() { /* never produces: a stalled reader or source */ } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const app = express().use(requestDeadline(stop, DEADLINE_MS)).get('/download', async (_req, res) => {
      res.setHeader('Content-Type', 'application/x-ndjson');
      pipeWithProgressDeadline(source, res, 100, 256);
    });
    const { port, close } = await listen(app);
    try {
      const outcome = await new Promise<string>((resolve) => {
        http.get({ host: '127.0.0.1', port, path: '/download' }, (res) => {
          res.on('data', () => undefined); res.on('end', () => resolve('end')); res.on('error', () => resolve('cut'));
          res.on('aborted', () => resolve('cut'));
        }).on('error', () => resolve('cut'));
      });
      expect(outcome).toBe('cut');
      expect(source.destroyed).toBe(true);
      await sleep(DEADLINE_MS * 2);
    } finally { warn.mockRestore(); await close(); }
    expect(stop).not.toHaveBeenCalled();
  });

  it('negative control: the same slow download through a plain pipe retires the instance', async () => {
    const stop = stopper();
    const app = express().use(requestDeadline(stop, DEADLINE_MS)).get('/download', async (_req, res) => {
      const source = new PassThrough();
      let sent = 0;
      const tick = setInterval(() => {
        source.write(Buffer.alloc(256, 1));
        sent += 1;
        if (sent === 20) { clearInterval(tick); source.end(); }
      }, 20);
      source.pipe(res);
    });
    const { port, close } = await listen(app);
    try {
      await new Promise<void>((resolve) => {
        http.get({ host: '127.0.0.1', port, path: '/download' }, (res) => { res.resume(); res.on('end', resolve); }).on('error', () => resolve());
      });
    } finally { await close(); }
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
