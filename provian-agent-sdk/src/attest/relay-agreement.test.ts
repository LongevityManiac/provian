/**
 * A TPM quote passes only when the relay's own verifier passes it too. No quote is known that only the
 * relay's refuses, so here that verifier is made to refuse one.
 */
import { afterEach, expect, it, vi } from 'vitest';
import * as gce from './gce-cvm-ak-sample.test-support';
import { verifyHardwareReport } from './index';

const relay = vi.hoisted(() => ({ refuses: false }));
vi.mock('./tpm2', async (original) => {
  const real = await original<typeof import('./tpm2')>();
  return { ...real, verifyTpm2Quote: (...args: Parameters<typeof real.verifyTpm2Quote>) => (relay.refuses ? { admitted: false, scheme: 'tpm2_quote', reason: 'made to refuse', fields: null } : real.verifyTpm2Quote(...args)) };
});
afterEach(() => { relay.refuses = false; });

it('a quote the relay would refuse is refused here', async () => {
  const report = { format: 'provian.hardware-report.v1', tpm: { quote: gce.GCE_CVM_QUOTE_B64, signature: gce.GCE_CVM_SIGNATURE_B64, ak_public: gce.GCE_CVM_AK_PUBLIC_TPMT_B64, ak_cert_chain: [gce.GCE_CVM_AK_LEAF_PEM] } };
  const check = () => verifyHardwareReport(report, { nonce: gce.GCE_CVM_BINDING_NONCE_HEX, now: gce.GCE_CVM_SAMPLE_NOW_MS });
  expect((await check()).verified).toBe(true);
  relay.refuses = true;
  expect(await check()).toMatchObject({ verified: false, reason: 'tpm2_quote: relay_verifier: made to refuse' });
});
