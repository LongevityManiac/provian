import { describe, it, expect, vi, afterEach } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { firstPartyTunnelHosts, pinnedConnector } from './pinned-connection';
import { validateEgressTarget } from './egress-guard';

// The synthetic proxy's loopback listener stands in for the operator's proxy host; its name is
// resolved through the connector's own resolver seam (never the target guard).
const fixtureResolver = async (hostname: string) => (hostname === 'proxy.fixture' ? ['127.0.0.1'] : []);
afterEach(() => vi.unstubAllEnvs());

describe('pinned forward proxy', () => {
  it('CONNECT uses the approved target IP, and the proxy socket uses its own approved lookup', async () => {
    const tunnels: string[] = [];
    const proxy = http.createServer();
    proxy.on('connect', (request, socket) => { tunnels.push(request.url!); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as import('node:net').AddressInfo).port;
    vi.stubEnv('HTTPS_PROXY', `http://proxy.fixture:${port}`); vi.stubEnv('https_proxy', '');
    // Empty lowercase settings should not mask a populated uppercase setting.
    vi.stubEnv('NO_PROXY', ''); vi.stubEnv('no_proxy', '');
    try {
      const connector = await pinnedConnector(new URL('https://seller.example/'), ['93.184.216.34'], fixtureResolver);
      await expect(new Promise((resolve, reject) => connector({ hostname: 'seller.example', protocol: 'https:', port: '443' }, (error, socket) => error ? reject(error) : resolve(socket)))).rejects.toThrow('tunnel refused');
      expect(tunnels).toEqual(['93.184.216.34:443']);
      // RED control: the old hostname CONNECT would let a proxy re-resolve the destination.
      expect(tunnels).not.toContain('seller.example:443');
    } finally { await new Promise<void>(resolve => proxy.close(() => resolve())); }
  });

  it("a local-network proxy is the operator's own hop and is accepted; failed proxy DNS is still refused; the TARGET guard still refuses private hosts", async () => {
    vi.stubEnv('NO_PROXY', ''); vi.stubEnv('no_proxy', ''); vi.stubEnv('https_proxy', '');
    // RED control (2026-10-17): the target guard used to run on the proxy too, refusing every
    // RFC 1918 / loopback proxy — i.e. the corporate egress proxy itself.
    for (const proxy of ['http://127.0.0.1:8080', 'http://10.0.0.1:3128', 'http://[::1]:3128']) {
      vi.stubEnv('HTTPS_PROXY', proxy);
      await expect(pinnedConnector(new URL('https://seller.example/'), ['93.184.216.34'])).resolves.toBeTypeOf('function');
    }
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.corp.internal:3128');
    await expect(pinnedConnector(new URL('https://seller.example/'), ['93.184.216.34'], async () => ['10.1.2.3'])).resolves.toBeTypeOf('function');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080');
    await expect(pinnedConnector(new URL('https://seller.example/'), ['93.184.216.34'], async () => [])).rejects.toThrow('proxy refused');
    vi.stubEnv('HTTPS_PROXY', 'socks5://proxy.example:1080');
    await expect(pinnedConnector(new URL('https://seller.example/'), ['93.184.216.34'], fixtureResolver)).rejects.toThrow('protocol refused');
    expect((await validateEgressTarget('https://127.0.0.1/')).ok).toBe(false);
  });

  it('a hostname-filtering proxy: only Provian\'s own relay is asked again by name (over TLS verifying that name); any other target stays IP-only', async () => {
    // The far end the proxy reaches by name: a plain TCP listener that records what it receives.
    const received: Buffer[] = [];
    const inside = net.createServer((sock) => { sock.on('data', (d) => { received.push(d); sock.end(); }); });
    await new Promise<void>(resolve => inside.listen(0, '127.0.0.1', resolve));
    const insidePort = (inside.address() as net.AddressInfo).port;
    const tunnels: string[] = [];
    const proxy = http.createServer();
    proxy.on('connect', (request, socket) => {
      tunnels.push(request.url!);
      if (/^\d+\.\d+\.\d+\.\d+:/.test(request.url!)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const up = net.connect(insidePort, '127.0.0.1', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(socket); socket.pipe(up); });
      up.on('error', () => socket.destroy());
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as net.AddressInfo).port;
    vi.stubEnv('HTTPS_PROXY', `http://proxy.fixture:${port}`); vi.stubEnv('https_proxy', '');
    vi.stubEnv('HTTP_PROXY', `http://proxy.fixture:${port}`); vi.stubEnv('http_proxy', '');
    vi.stubEnv('NO_PROXY', ''); vi.stubEnv('no_proxy', '');
    const firstParty = new Set(['provian.ai', 'api.provian.ai', 'relay.fixture.example']);
    const open = (c: Awaited<ReturnType<typeof pinnedConnector>>, hostname: string, protocol: string, p: string) =>
      new Promise((resolve, reject) => c({ hostname, protocol, port: p }, (error, socket) => error ? reject(error) : resolve(socket)));
    try {
      // RED: an arbitrary target (an internal host could hold a trusted cert for its own name) is never asked for by name.
      const arbitrary = await pinnedConnector(new URL('https://seller.example/'), ['93.184.216.34'], fixtureResolver, firstParty);
      await expect(open(arbitrary, 'seller.example', 'https:', '443')).rejects.toThrow(/refused a CONNECT to the approved IP address \(HTTP 403\)/);
      expect(tunnels).toEqual(['93.184.216.34:443']);
      expect(received).toEqual([]);

      // The configured relay: asked again by name; what reaches the far end is a TLS ClientHello naming it, never a request.
      tunnels.length = 0;
      const relay = await pinnedConnector(new URL('https://relay.fixture.example/'), ['93.184.216.34'], fixtureResolver, firstParty);
      await expect(open(relay, 'relay.fixture.example', 'https:', '443')).rejects.toThrow();
      expect(tunnels).toEqual(['93.184.216.34:443', 'relay.fixture.example:443']);
      const bytes = Buffer.concat(received);
      expect(bytes[0]).toBe(0x16);
      expect(bytes.includes(Buffer.from('relay.fixture.example'))).toBe(true);
      expect(bytes.includes(Buffer.from('GET '))).toBe(false);

      // RED: the relay over plain http is never tunnelled by name.
      tunnels.length = 0;
      const plain = await pinnedConnector(new URL('http://relay.fixture.example/'), ['93.184.216.34'], fixtureResolver, firstParty);
      await expect(open(plain, 'relay.fixture.example', 'http:', '80')).rejects.toThrow('tunnel refused');
      expect(tunnels).toEqual(['93.184.216.34:80']);
    } finally {
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      await new Promise<void>(resolve => inside.close(() => resolve()));
    }
  });

  it('the hosts asked for by name are Provian\'s fixed hosts and the configured relay only', () => {
    vi.stubEnv('PROVIAN_RELAY_URL', 'https://relay.fixture.example/v1');
    const hosts = firstPartyTunnelHosts();
    expect(hosts.has('api.provian.ai')).toBe(true);
    expect(hosts.has('provian.ai')).toBe(true);
    expect(hosts.has('relay.fixture.example')).toBe(true);
    expect(hosts.has('seller.example')).toBe(false);
  });
});
