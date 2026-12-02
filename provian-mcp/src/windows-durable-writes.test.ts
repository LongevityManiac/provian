/**
 * On Windows, every durable write the local MCP server makes succeeds: credentials, the pending
 * device registration and the pending agent wallet. The control shows Windows refusing the flush
 * these writes used to make, so a pass here means they avoid it.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { persistAgentCredentials } from './credentials';
import { loadOrCreatePendingDeviceRegistration } from './device-credentials';
import { loadOrCreatePendingAgentWalletRegistration } from './agent-wallet-registration';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `provian-mcp-win-${name}-`));

describe.runIf(process.platform === 'win32')('Windows: the local MCP server\'s durable writes', () => {
  it('control: Windows refuses to flush a directory', () => {
    const dir = tmp('control');
    let refused = false;
    try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { refused = true; }
    expect(refused).toBe(true);
  });

  it('agent credentials are written', () => {
    const file = path.join(tmp('creds'), 'agent-credentials.json');
    const written = persistAgentCredentials({ api_key: `pvn_live_${'1'.repeat(32)}`, api_secret: `pvns_${'1'.repeat(64)}`, wallet_id: 'wallet_aw_1', address: `0x${'1'.repeat(40)}` }, file);
    expect(written).toBe(file);
  });

  it('a pending device registration is written', () => {
    const file = path.join(tmp('device'), 'pending.json');
    loadOrCreatePendingDeviceRegistration({ owner_key: 'owner-key-windows-proof', device_name: 'windows-proof', platform: 'win32' }, file);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('a pending agent wallet registration is written', () => {
    const file = path.join(tmp('wallet'), 'pending-agent-wallet.json');
    loadOrCreatePendingAgentWalletRegistration({ relay_url: 'https://relay.example', agent_name: 'windows-proof', requested_agent_id: null, platform: 'win32' }, 'windows-proof-passphrase', file, 1 << 10);
    expect(fs.existsSync(file)).toBe(true);
  });
});
