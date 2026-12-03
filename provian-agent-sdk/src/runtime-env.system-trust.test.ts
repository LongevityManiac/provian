/**
 * macOS and Windows: a TLS-inspecting proxy's CA lives in the OS store, so every Provian process
 * adds the store's roots to Node's own before its first connection. Linux is unchanged (runtime.env
 * names the system PEM bundle there).
 */
import { describe, it, expect } from 'vitest';
import { applySystemTrustStore, applyRuntimeEnvAtEntry, type TlsTrustApi } from './runtime-env';

function fakeTls(own: string[], system: string[]): TlsTrustApi & { set: string[][] } {
  const set: string[][] = [];
  return {
    set,
    getCACertificates: (type) => (type === 'system' ? system : own),
    setDefaultCACertificates: (certs) => { set.push(certs); },
  };
}

describe('applySystemTrustStore', () => {
  it.each(['darwin', 'win32'] as const)('%s: Node trusts its own roots plus the OS store\'s', (platform) => {
    const tls = fakeTls(['A', 'B'], ['B', 'CORP-PROXY-CA']);
    expect(applySystemTrustStore({ platform, env: {}, tls })).toBe('applied');
    expect(tls.set).toEqual([['A', 'B', 'CORP-PROXY-CA']]);
  });

  it('RED control: without this step, the proxy CA is not among the roots (Linux and a NODE_USE_SYSTEM_CA start are left as they are)', () => {
    const linux = fakeTls(['A'], ['CORP-PROXY-CA']);
    expect(applySystemTrustStore({ platform: 'linux', env: {}, tls: linux })).toBe('not_this_platform');
    expect(linux.set).toEqual([]);
    const started = fakeTls(['A'], ['CORP-PROXY-CA']);
    expect(applySystemTrustStore({ platform: 'darwin', env: { NODE_USE_SYSTEM_CA: '1' }, tls: started })).toBe('already');
    expect(started.set).toEqual([]);
  });

  it('an older Node without the API, or a store that cannot be read, changes nothing and does not throw', () => {
    expect(applySystemTrustStore({ platform: 'win32', env: {}, tls: {} })).toBe('unsupported');
    const broken: TlsTrustApi = { getCACertificates: () => { throw new Error('store'); }, setDefaultCACertificates: () => { throw new Error('no'); } };
    expect(applySystemTrustStore({ platform: 'win32', env: {}, tls: broken })).toBe('failed');
  });

  it('this machine\'s real Node has the API the pinned runtime relies on', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const tls = require('tls') as TlsTrustApi;
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major > 22 || (major === 22 && minor >= 19)) {
      expect(typeof tls.getCACertificates).toBe('function');
      expect(typeof tls.setDefaultCACertificates).toBe('function');
    }
  });

  it('every entry applies it when it does not re-execute', () => {
    let applied = 0;
    applyRuntimeEnvAtEntry({ env: {}, recorded: {}, applySystemTrust: () => { applied += 1; return 'applied'; } });
    expect(applied).toBe(1);
  });
});
