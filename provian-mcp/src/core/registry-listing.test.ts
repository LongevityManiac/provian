/**
 * Finding 21 — the MCP registry listing must not tell an agent that create_wallet
 * "works without" credentials. On the remote endpoint create_wallet is DISABLED,
 * and locally it requires PROVIAN_KEYSTORE_PASSPHRASE, so lumping it in with the
 * genuine no-auth reads was misleading.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const listing = JSON.parse(
  readFileSync(resolve(__dirname, '../../server.json'), 'utf8'),
) as {
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string;
  repository: { url: string; source: string; subfolder?: string };
  icons: Array<{ src: string; mimeType: string; sizes: string[] }>;
  remotes: Array<{ type: string; url: string; headers: Array<{ name: string; description: string }> }>;
  packages?: Array<{
    registryType: string;
    identifier: string;
    version: string;
    runtimeHint: string;
    transport: { type: string };
  }>;
};

const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as { version: string; mcpName: string };

/**
 * The official MCP Registry entry (launch listings, 2026-10-07): Provian's own namespace (the HTTP
 * domain proof served at provian.ai/.well-known/mcp-registry-auth authorizes `ai.provian/*`), the
 * registry's own limits (description 1–100 characters; validated by the production registry with
 * `mcp-publisher validate` on 2026-10-07), the hosted endpoint, and the public repo.
 */
describe('server.json (official MCP Registry)', () => {
  it("is listed under Provian's own name for the hosted /mcp, naming the public repo", () => {
    expect(listing.name).toBe('ai.provian/mcp');
    expect(pkg.mcpName).toBe(listing.name);
    expect(listing.title).toBe('Provian');
    expect(listing.remotes[0]).toMatchObject({ type: 'streamable-http', url: 'https://api.provian.ai/mcp' });
    expect(listing.repository).toEqual({
      url: 'https://github.com/LongevityManiac/provian', source: 'github', subfolder: 'provian-mcp',
    });
    expect(listing.icons[0].src).toMatch(/^https:\/\/provian\.ai\//);
  });

  it('keeps the registry limits and the published package version', () => {
    expect(listing.description.length).toBeGreaterThan(0);
    expect(listing.description.length).toBeLessThanOrEqual(100);
    expect(listing.description.startsWith('Self-custodial agent wallet')).toBe(true);
    expect(listing.version).toBe(pkg.version);
    // RED control: the same limit check refuses an over-long description.
    expect(`${listing.description} and a hundred more characters of marketing that the registry refuses`.length).toBeGreaterThan(100);
  });
});

describe('server.json remote auth note (finding 21)', () => {
  it('the remote Authorization note no longer claims create_wallet works without credentials', () => {
    const authHeader = listing.remotes[0].headers.find((h) => h.name === 'Authorization');
    expect(authHeader).toBeDefined();
    const desc = authHeader!.description;
    // RED baseline: "Bootstrap tools (create_wallet, get_agent_record,
    // get_pvt_estimate) work without it."
    expect(desc).not.toMatch(/create_wallet[^.]*work(s)? without/i);
    // The public reads are still correctly called out as needing nothing.
    expect(desc).toContain('get_agent_record');
    expect(desc).toContain('get_pvt_estimate');
    // ...and create_wallet is now flagged as disabled on the remote.
    expect(desc).toMatch(/create_wallet is DISABLED/i);
  });
});

function hasPinnedLocalPackage(l: typeof listing): boolean {
  const packages = l.packages;
  if (!packages || packages.length !== 1 || l.remotes.length !== 1) return false;
  const [entry] = packages;
  return entry.registryType === 'npm' && entry.identifier === '@provian/mcp'
    && entry.version === pkg.version && l.version === pkg.version
    && entry.runtimeHint === 'npx' && entry.transport.type === 'stdio';
}

describe('server.json lists the hosted remote and an exact npm stdio release', () => {
  it('keeps the local package pinned to the version being published', () => {
    expect(hasPinnedLocalPackage(listing)).toBe(true);
  });

  it('rejects a floating range, a release mismatch, and a missing package or remote', () => {
    for (const version of ['latest', '^1.8.0', '0.0.1']) {
      expect(hasPinnedLocalPackage({ ...listing, packages: [{ ...listing.packages![0], version }] })).toBe(false);
    }
    expect(hasPinnedLocalPackage({ ...listing, packages: [] })).toBe(false);
    expect(hasPinnedLocalPackage({ ...listing, remotes: [] })).toBe(false);
  });
});
