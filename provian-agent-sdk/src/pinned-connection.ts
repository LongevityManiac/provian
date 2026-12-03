/** Fresh, DNS-pinned sockets, including approved forward-proxy CONNECT tunnels. */
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { buildConnector } from 'undici';
import { lookup } from 'node:dns/promises';
import { readCredentialsFile } from './scripts/credentials';
import type { HostResolver } from './egress-guard';

export function pinnedLookup(hostname: string, addresses: readonly string[]): LookupFunction {
  return (host, opts, callback) => {
    if (host.replace(/^\[|\]$/g, '') !== hostname.replace(/^\[|\]$/g, '')) { callback(new Error('egress lookup host mismatch'), '', 4); return; }
    const matches = addresses.map(address => ({ address, family: isIP(address) }))
      .filter(a => !opts.family || opts.family === a.family);
    if (!matches.length) { callback(new Error('egress address family unavailable'), '', 4); return; }
    if (opts.all) callback(null, matches);
    else callback(null, matches[0].address, matches[0].family);
  };
}

/** The forward proxy that carries a request to `url`, honouring NO_PROXY; undefined when none. */
export function proxyFor(url: URL): string | undefined {
  const excluded = (process.env.no_proxy || process.env.NO_PROXY || '').split(',').some(raw => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    if (entry === '*') return true;
    const host = url.hostname.toLowerCase();
    if (entry === host || entry === url.host.toLowerCase()) return true;
    const suffix = entry.replace(/^\*?\./, '');
    return host === suffix || host.endsWith(`.${suffix}`);
  });
  if (excluded) return undefined;
  return url.protocol === 'https:' ? process.env.https_proxy || process.env.HTTPS_PROXY : process.env.http_proxy || process.env.HTTP_PROXY;
}

/**
 * The forward proxy as a URL, read as curl reads it: a value with no scheme
 * (`proxy.local:3128`, `127.0.0.1:3128`) means http://. Null for anything other than an
 * http:// or https:// proxy (Provian speaks only HTTP CONNECT to a proxy).
 */
export function proxyUrlOf(value: string): URL | null {
  const raw = value.trim();
  if (!raw) return null;
  let parsed: URL;
  try { parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { return null; }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
}

/**
 * The proxy's addresses. The forward proxy is the OPERATOR's own egress hop — an environment
 * variable only the box's operator sets, and commonly a host on the local network — so the SSRF
 * block does not apply to it: what the guard approved is the TARGET, and CONNECT names the approved
 * target IP. The proxy host is still resolved here, once, and the proxy socket pinned to that
 * answer, so nothing re-resolves it in transit. (Before 2026-10-17 the proxy went through the
 * target guard, which refused every private-network proxy — the corporate deployment.)
 */
async function resolveProxyAddresses(hostname: string, resolveHost?: HostResolver): Promise<string[]> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return [bare];
  try {
    const ips = resolveHost ? await resolveHost(bare) : (await lookup(bare, { all: true })).map(r => r.address);
    return ips.filter(ip => isIP(ip) !== 0);
  } catch {
    return [];
  }
}

/** Proxy answers to an IP-literal CONNECT that mean "name the host" (a hostname-filtering proxy). */
const HOSTNAME_ONLY_REFUSALS = new Set([400, 403]);

/** Provian's own fixed hosts. */
const FIRST_PARTY_HOSTS: readonly string[] = ['provian.ai', 'api.provian.ai'];

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return null; }
}

/**
 * The hosts a tunnel may be asked for by name: Provian's own fixed hosts and the relay this device is
 * configured for (its credentials file, else PROVIAN_RELAY_URL). None of them is chosen by a target
 * a caller, a tool or a web page names.
 */
export function firstPartyTunnelHosts(): Set<string> {
  const out = new Set(FIRST_PARTY_HOSTS);
  const env = hostOf(process.env.PROVIAN_RELAY_URL);
  if (env) out.add(env);
  try {
    const fromFile = hostOf(readCredentialsFile()?.relayUrl);
    if (fromFile) out.add(fromFile);
  } catch { /* no credentials file */ }
  return out;
}

/**
 * The target is approved and the proxy socket pinned. CONNECT names the approved target IP, so the
 * proxy never resolves the destination and the guard's refusal of private targets holds for every
 * target. A proxy that filters by hostname refuses an IP-literal CONNECT (400 or 403). Only for
 * Provian's own relay (`firstPartyTunnelHosts`, never a host a caller chose) over https is the tunnel
 * then asked for once more by name, with TLS verifying that exact name before any request byte is
 * sent. Every other target stays IP-only and is refused with a reason that names the proxy.
 */
export async function pinnedConnector(url: URL, addresses: readonly string[], resolveHost?: HostResolver, firstParty: ReadonlySet<string> = firstPartyTunnelHosts()): Promise<buildConnector.connector> {
  const direct = buildConnector({ lookup: pinnedLookup(url.hostname, addresses) });
  const proxyValue = proxyFor(url);
  if (!proxyValue) return direct;
  const proxy = proxyUrlOf(proxyValue);
  if (!proxy) throw new Error('egress proxy protocol refused');
  const proxyIps = await resolveProxyAddresses(proxy.hostname, resolveHost);
  if (proxyIps.length === 0) throw new Error('egress proxy refused');
  const bare = url.hostname.replace(/^\[|\]$/g, '');
  const byNameAllowed = url.protocol === 'https:' && isIP(bare) === 0 && firstParty.has(bare.toLowerCase().replace(/\.$/, ''));
  return (options, callback) => {
    const address = addresses[0], port = options.port || (url.protocol === 'https:' ? '443' : '80');
    const ipAuthority = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
    let finished = false;
    const finish: buildConnector.Callback = (err, socket) => {
      if (finished) return; finished = true;
      if (err) callback(err, null);
      else callback(null, socket!);
    };
    const tunnel = (authority: string, byName: boolean): void => {
      const agent = proxy.protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
      const headers: Record<string, string> = { host: authority };
      if (proxy.username || proxy.password) headers['proxy-authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
      const transport = proxy.protocol === 'https:' ? https : http;
      const request = transport.request(proxy, { method: 'CONNECT', path: authority, headers, agent, lookup: pinnedLookup(proxy.hostname, proxyIps), timeout: 10_000 });
      const fail = (err: Error): void => { agent.destroy(); finish(err, null); };
      request.on('timeout', () => request.destroy(new Error('egress proxy connection timed out')));
      request.on('error', err => fail(err));
      request.on('connect', (response, socket, head) => {
        if (response.statusCode !== 200 || head.length) {
          socket.destroy();
          // A hostname-filtering proxy: ask once more by the approved name (https only, see above).
          if (!byName && byNameAllowed && head.length === 0 && HOSTNAME_ONLY_REFUSALS.has(response.statusCode ?? 0)) {
            agent.destroy();
            tunnel(`${url.hostname}:${port}`, true);
            return;
          }
          fail(new Error(!byName && HOSTNAME_ONLY_REFUSALS.has(response.statusCode ?? 0)
            ? `egress proxy tunnel refused: the proxy refused a CONNECT to the approved IP address (HTTP ${response.statusCode}); it appears to allow only hostnames, which Provian sends only for its own relay`
            : 'egress proxy tunnel refused'));
          return;
        }
        // An IP-literal target (the DNS-over-HTTPS resolvers) sends no SNI (RFC 6066) and is
        // verified against the certificate's IP SAN instead. A tunnel by name always verifies the name.
        if (url.protocol === 'https:') direct({ ...options, httpSocket: socket, ...(isIP(bare) ? {} : { servername: url.hostname }) }, (err, tls) => err ? fail(err) : finish(null, tls));
        else finish(null, socket);
      });
      request.end();
    };
    tunnel(ipAuthority, false);
  };
}
