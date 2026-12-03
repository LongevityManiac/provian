/**
 * No setup silently replaces the device this computer already is: an agent's line never turns a
 * person's own computer into the agent's, a computer's line never turns an agent's machine into a
 * person's, and one agent never takes another agent's device. Re-running a line for the same
 * owner (how an install updates itself) always goes on; PROVIAN_REPLACE_DEVICE=1 replaces on purpose.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deviceReplacementRefusal, assertDeviceReplacementAllowed, DeviceReplacementRefused, REPLACE_DEVICE_ENV } from './device-replacement';
import { registerAgentOwnedDevice, runAgentBootstrap, type BootstrapDeps } from './bootstrap-flow';
import { writeCredentialsFile } from './scripts/credentials';

const person = { deviceKey: `pdk_${'1'.repeat(32)}`, deviceSecret: `pds_${'2'.repeat(64)}`, relayUrl: 'https://api.provian.ai', deviceName: 'Pat laptop' };
const personExplicit = { ...person, ownerType: 'human' as const };
const NEW_KEY = `pdk_${'6'.repeat(32)}`;
const agentA = { ...person, deviceKey: `pdk_${'3'.repeat(32)}`, ownerType: 'agent' as const, agentWalletId: 'wallet_aw_aaaaaaaaaaaaaaaa' };

describe('deviceReplacementRefusal', () => {
  it.each([
    ['an agent over a person\'s own device', person, { ownerType: 'agent' as const }],
    ['an agent over an explicitly human device', personExplicit, { ownerType: 'agent' as const, agentWalletId: 'wallet_aw_b' }],
    ['a person over an agent\'s device', agentA, { ownerType: 'human' as const }],
    ['a different agent over an agent\'s device', agentA, { ownerType: 'agent' as const, agentWalletId: 'wallet_aw_bbbbbbbbbbbbbbbb' }],
  ])('refuses %s, says nothing changed, and names the deliberate way', (_l, existing, incoming) => {
    const lines = deviceReplacementRefusal(existing, incoming, {});
    expect(lines).not.toBeNull();
    const text = (lines ?? []).join('\n');
    expect(text).toContain('nothing was changed');
    expect(text).toContain(`${REPLACE_DEVICE_ENV}=1`);
  });

  it.each([
    ['no credentials', null, { ownerType: 'agent' as const }],
    ['credentials with no device key', { relayUrl: 'x' }, { ownerType: 'agent' as const }],
    ['the same person again', person, { ownerType: 'human' as const }],
    ['the same agent again', agentA, { ownerType: 'agent' as const, agentWalletId: agentA.agentWalletId }],
    ['an agent device whose wallet is not known yet', agentA, { ownerType: 'agent' as const }],
  ])('goes on for %s', (_l, existing, incoming) => {
    expect(deviceReplacementRefusal(existing, incoming, {})).toBeNull();
  });

  it('PROVIAN_REPLACE_DEVICE=1, and only exactly 1, replaces on purpose', () => {
    expect(deviceReplacementRefusal(person, { ownerType: 'agent' }, { [REPLACE_DEVICE_ENV]: '1' })).toBeNull();
    expect(deviceReplacementRefusal(person, { ownerType: 'agent' }, { [REPLACE_DEVICE_ENV]: 'yes' })).not.toBeNull();
  });

  it('assertDeviceReplacementAllowed throws the refusal with its lines', () => {
    expect(() => assertDeviceReplacementAllowed(person, { ownerType: 'agent' }, {})).toThrow(DeviceReplacementRefused);
  });
});

describe('registerAgentOwnedDevice never overwrites another owner\'s credentials', () => {
  function relay(ownerWallet: string): { fetch: typeof fetch; calls: number } {
    const box = { calls: 0, fetch: (async () => {
      box.calls += 1;
      return new Response(JSON.stringify({ device_key: NEW_KEY, device_secret: `pds_${'4'.repeat(64)}`, device_id: `dev_${'5'.repeat(64)}`, owner_wallet_id: ownerWallet }), { status: 201 });
    }) as unknown as typeof fetch };
    return box;
  }
  const input = { relayUrl: 'https://api.provian.ai', authorization: 'Bearer x', registrationId: 'bootstrap-device-wallet_aw_1234567890' };

  it('a person\'s own credentials stop it before the relay is asked, and stay byte-for-byte', async () => {
    const credsPath = join(mkdtempSync(join(tmpdir(), 'provian-repl-')), 'credentials');
    writeCredentialsFile(person, credsPath);
    const before = readFileSync(credsPath, 'utf8');
    const r = relay('wallet_aw_new');
    await expect(registerAgentOwnedDevice(input, r.fetch, credsPath)).rejects.toThrow(DeviceReplacementRefused);
    expect(r.calls).toBe(0);
    expect(readFileSync(credsPath, 'utf8')).toBe(before);
  });

  it('another agent\'s device, named by the relay, is not overwritten', async () => {
    const credsPath = join(mkdtempSync(join(tmpdir(), 'provian-repl-')), 'credentials');
    writeCredentialsFile(agentA, credsPath);
    const before = readFileSync(credsPath, 'utf8');
    await expect(registerAgentOwnedDevice(input, relay('wallet_aw_bbbbbbbbbbbbbbbb').fetch, credsPath)).rejects.toThrow(DeviceReplacementRefused);
    expect(readFileSync(credsPath, 'utf8')).toBe(before);
  });

  it('RED control: the same agent re-registering (or a fresh machine) writes its credentials', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'provian-repl-'));
    const same = join(dir, 'same');
    writeCredentialsFile(agentA, same);
    await registerAgentOwnedDevice(input, relay(agentA.agentWalletId).fetch, same);
    expect(readFileSync(same, 'utf8')).toContain(NEW_KEY);
    const fresh = join(dir, 'fresh');
    await registerAgentOwnedDevice(input, relay('wallet_aw_new').fetch, fresh);
    expect(readFileSync(fresh, 'utf8')).toContain('PROVIAN_OWNER_TYPE=agent');
    // And on purpose: a person's device replaced because the line said so.
    const purposeful = join(dir, 'purpose');
    writeCredentialsFile(person, purposeful);
    process.env[REPLACE_DEVICE_ENV] = '1';
    try {
      await registerAgentOwnedDevice(input, relay('wallet_aw_new').fetch, purposeful);
    } finally {
      delete process.env[REPLACE_DEVICE_ENV];
    }
    expect(readFileSync(purposeful, 'utf8')).toContain(NEW_KEY);
  });
});

describe('the agent bootstrap stops before creating anything on a person\'s own computer', () => {
  it('assertDeviceReplaceable runs first: no wallet, no link, no device', async () => {
    const steps: string[] = [];
    const deps = {
      assertDeviceReplaceable() { steps.push('check'); throw new DeviceReplacementRefused(['  refused']); },
      agentIdentity() { steps.push('identity'); return { agentId: 'a', agentName: 'n' }; },
      async createWallet() { steps.push('wallet'); throw new Error('must not run'); },
      log() { /* quiet */ },
    } as unknown as BootstrapDeps;
    await expect(runAgentBootstrap({ connectionToken: 'PROV-ABCD-EFGH', relayUrl: 'https://api.provian.ai' }, deps)).rejects.toThrow(DeviceReplacementRefused);
    expect(steps).toEqual(['check']);
  });
});

