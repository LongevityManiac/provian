/**
 * An anonymous client that aborts a POST /mcp mid-body must not retire the relay instance.
 * /mcp reads a non-JSON body itself; the aborted read used to leave the response open,
 * and the request deadline then ended the process. Runs the real route and the real
 * request deadline on a real server.
 */
import express from 'express';
import net from 'net';
import type { AddressInfo } from 'net';
import { requestDeadline } from '../instance-health';
import { mountMCPRoutes } from './mcp';

const DEADLINE_MS = 150;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let savedLaunch: string | undefined;
beforeAll(() => { savedLaunch = process.env.PUBLIC_LAUNCH; process.env.PUBLIC_LAUNCH = 'true'; });
afterAll(() => { if (savedLaunch === undefined) delete process.env.PUBLIC_LAUNCH; else process.env.PUBLIC_LAUNCH = savedLaunch; });

async function run(send: (socket: net.Socket) => Promise<void>): Promise<jest.Mock<never, []>> {
  const stop = jest.fn() as unknown as jest.Mock<never, []>;
  const app = express();
  app.use(express.json());
  app.use(requestDeadline(stop, DEADLINE_MS));
  mountMCPRoutes(app, { fetchImpl: async () => new Response('{}', { status: 200 }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const socket = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    await send(socket);
    await sleep(DEADLINE_MS * 3);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return stop;
}

const HEAD = 'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nAccept: application/json, text/event-stream\r\nContent-Length: 1000\r\n\r\n';

it('a text/plain body aborted after 10 of 1000 bytes never retires the instance', async () => {
  const stop = await run(async (socket) => {
    socket.write(HEAD + '0123456789');
    await sleep(30);
    socket.destroy();
  });
  expect(stop).not.toHaveBeenCalled();
});

it('negative control: a client that stays connected with an incomplete body is still bounded by the deadline', async () => {
  // Nothing ends this request: the body never completes and the client never leaves.
  // The deadline (here standing in for the body deadline mounted ahead of it) must fire.
  const stop = await run(async (socket) => {
    socket.write(HEAD + '0123456789');
    await sleep(DEADLINE_MS * 2);
    socket.destroy();
  });
  expect(stop).toHaveBeenCalledTimes(1);
});
