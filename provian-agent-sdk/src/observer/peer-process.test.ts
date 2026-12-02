/**
 * peer-process: who opened a loopback connection, from the operating system's process table — the
 * sender the model proxy and the OTLP receiver record. RED controls: the reverse
 * socket, another port, and an unrelated process never name a harness.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { afterAll } from 'vitest';
import {
  PeerAttributor, defaultPeerLookup, parseProcNetTcpInode, tableLookup,
} from './peer-process';
import { ProcessTable, stopSharedProcessTable, type HelperLink } from './process-table';

afterAll(() => stopSharedProcessTable());

describe('parsers', () => {
  it('/proc/net/tcp: the inode of the ESTABLISHED loopback client → server socket; RED: a listening socket, and the same ports to a remote host, do not count', () => {
    const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
    const est = '   1: 0100007F:CF09 0100007F:10E0 01 00000000:00000000 00:00000000 00000000  1000        0 424242 1 0000000000000000 20 4 30 10 -1';
    const remote = '   2: 0A00000F:CF09 5DB8D822:10E0 01 00000000:00000000 00:00000000 00000000  1000        0 999999 1 0000000000000000 20 4 30 10 -1';
    const listen = '   0: 0100007F:10E0 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111111 1 0000000000000000 100 0 0 10 0';
    expect(parseProcNetTcpInode([head, listen, remote, est].join('\n'), 0xCF09, 4320)).toBe(424242);
    expect(parseProcNetTcpInode([head, listen, remote].join('\n'), 0xCF09, 4320)).toBeNull();
  });
});

describe('macOS and Windows: the shared process table names the owner; nothing is started per connection', () => {
  const link = (owner: number | null, procs: unknown[]): HelperLink & { asked: string[] } => {
    const asked: string[] = [];
    return {
      asked,
      ask: async (command) => { asked.push(command); return command === 'O' ? { id: 1, pid: owner } : { id: 2, procs }; },
      stop: () => {},
    };
  };

  it('macOS: the owner and its own words; RED: the observer itself, no owner, and an owner gone from the table are unattributed', async () => {
    const row = { pid: 200, ppid: 1, uid: 501, start: 1, comm: 'claude', path: '/opt/node', argv: ['claude', '--resume'] };
    const t = new ProcessTable(link(200, [row]), 'darwin');
    expect(await tableLookup(t, 'darwin', 53001, 4320)).toEqual([{ pid: 200, args: 'claude --resume', argv: ['claude', '--resume'], exe: 'claude' }]);
    expect(await tableLookup(new ProcessTable(link(process.pid, [row]), 'darwin'), 'darwin', 53001, 4320)).toBeNull();
    expect(await tableLookup(new ProcessTable(link(null, [row]), 'darwin'), 'darwin', 53001, 4320)).toBeNull();
    expect(await tableLookup(new ProcessTable(link(300, [row]), 'darwin'), 'darwin', 53001, 4320)).toBeNull();
    expect(await tableLookup(null, 'darwin', 53001, 4320)).toBeNull();
  });

  it('Windows: the command line split as Windows splits it; RED: a row without a command line is unattributed', async () => {
    const cmd = String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\ana\AppData\Roaming\npm\\node_modules\openclaw\dist\index.js" gateway`;
    const exe = String.raw`C:\Program Files\nodejs\node.exe`;
    const t = new ProcessTable(link(9, [{ pid: 9, ppid: 4, name: 'node.exe', exe, cmd }]), 'win32');
    const chain = await tableLookup(t, 'win32', 53001, 4320);
    expect(chain?.[0].argv).toEqual([exe, String.raw`C:\Users\ana\AppData\Roaming\npm\\node_modules\openclaw\dist\index.js`, 'gateway']);
    expect(chain?.[0].exe).toBe(exe);
    expect(await tableLookup(new ProcessTable(link(9, [{ pid: 9, ppid: 4, name: 'node.exe', exe, cmd: null }]), 'win32'), 'win32', 53001, 4320)).toBeNull();
  });
});

describe('PeerAttributor', () => {
  it('looks a socket up once; a failed, throwing, or portless lookup is unattributed', async () => {
    let calls = 0;
    const a = new PeerAttributor({ identifyProgram: p => p.args === '/usr/local/bin/claude' ? 'local-program' : null, lookup: async () => { calls += 1; return [{ pid: 5, args: '/usr/local/bin/claude' }]; } });
    const sock = { remotePort: 50000, localPort: 4320 };
    expect(await a.attribute(sock)).toBe('local-program');
    expect(await a.attribute(sock)).toBe('local-program');
    expect(calls).toBe(1);
    expect(await new PeerAttributor({ lookup: async () => null }).attribute({ remotePort: 1, localPort: 2 })).toBeNull();
    expect(await new PeerAttributor({ lookup: async () => { throw new Error('x'); } }).attribute({ remotePort: 1, localPort: 2 })).toBeNull();
    expect(await new PeerAttributor({ lookup: async () => [{ pid: 5, args: 'claude' }] }).attribute({})).toBeNull();
  });

  /** Spawn `cmd args…` connecting to a loopback listener; resolve the platform lookup of its socket. */
  async function lookupOf(cmd: string, args: string[]): Promise<{ chain: Awaited<ReturnType<ReturnType<typeof defaultPeerLookup>>>; pid: number | undefined }> {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const accepted = new Promise<net.Socket>((r) => server.once('connection', (s) => r(s)));
    const child = spawn(cmd, args.map((a) => a.replace('PORT', String(port))), { stdio: 'ignore' });
    try {
      const sock = await accepted;
      // Give a title the process sets once connected time to land.
      await new Promise((r) => setTimeout(r, 300));
      const chain = await defaultPeerLookup()(sock.remotePort!, sock.localPort!);
      sock.destroy();
      return { chain, pid: child.pid };
    } finally {
      child.kill();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('the platform lookup finds a real client process by its socket', async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const accepted = new Promise<net.Socket>((r) => server.once('connection', (s) => r(s)));
    const child = spawn(process.execPath, ['-e', `const s=require('net').connect(${port},'127.0.0.1');setTimeout(()=>s.end(),5000);`], { stdio: 'ignore' });
    try {
      const sock = await accepted;
      const chain = await defaultPeerLookup()(sock.remotePort!, sock.localPort!);
      expect(chain?.[0]?.pid).toBe(child.pid);
      expect(chain?.[0]?.args).toContain('-e');
      sock.destroy();
    } finally {
      child.kill();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 15_000);
});
