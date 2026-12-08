/**
 * The dashboard projection shows what arrives, not the gross. Production, 2026-12-08: a new
 * person's 75 PVT Genesis grant plus their priced wallet birth showed "95 PVT projected" where
 * 99% of it arrives (Provian 0.5% and the Foundation 0.5% come off in the kernel).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { contributorShareBps, receivedAtomic, receivedProjection, viewerReceivedShareBps } from './received-share';
import { genesisBatchTotalMinted, standardBatchTotalMinted } from '../settlement/settlement-cycle-runner';
import { BeneficiaryClass } from '../mint-claims/settlement-batch';

const PVT = 10n ** 18n;

describe('received share', () => {
  it('RED: a person receives 99% of the gross — her 75 + 20 shows 94.05, not 95', () => {
    const gross = (95n * PVT).toString();
    expect(receivedAtomic(gross, contributorShareBps('human_resolving', 50n))).toBe((9405n * PVT / 100n).toString());
    // The control: the gross itself is not what arrives.
    expect(receivedAtomic(gross, contributorShareBps('human_resolving', 50n))).not.toBe(gross);
  });

  it('matches the kernel mirror: contributor share = total minted − Provian − Foundation legs', () => {
    // Genesis: one 75 PVT recipient. totalMinted = gross; the contributor's leg is 99% of it.
    const gross = 75n * PVT;
    expect(genesisBatchTotalMinted([gross])).toBe(gross);
    expect(BigInt(receivedAtomic(gross.toString(), contributorShareBps('human_resolving', 50n))))
      .toBe(gross - gross * 50n / 10_000n - gross * 50n / 10_000n);
    // An unlinked agent at a higher Foundation rate keeps the residual.
    const minted = standardBatchTotalMinted([{ pointsAtomic: 10n * PVT, beneficiaryClass: BeneficiaryClass.AutonomousAgent }], PVT, 200n);
    expect(BigInt(receivedAtomic(minted.toString(), contributorShareBps('autonomous_agent', 200n))))
      .toBe(minted - minted * 50n / 10_000n - minted * 200n / 10_000n);
  });

  it('an agent rate below the human floor never raises a share; unknown is the smaller share', () => {
    expect(contributorShareBps('autonomous_agent', 0n)).toBe(9_900n);
    expect(contributorShareBps('unknown', 300n)).toBe(9_650n);
    expect(contributorShareBps('human_resolving', 300n)).toBe(9_900n);
  });

  it('refuses malformed input instead of guessing', () => {
    expect(() => receivedAtomic('-1', 9_900n)).toThrow('received_share_gross_invalid');
    expect(() => receivedAtomic('1.5', 9_900n)).toThrow('received_share_gross_invalid');
    expect(() => receivedAtomic('1', 10_001n)).toThrow('received_share_bps_invalid');
  });

  it('the viewer share asks who the viewer is only when it changes the answer', async () => {
    const asked = jest.fn(async () => false);
    await expect(viewerReceivedShareBps(50n, asked)).resolves.toBe(9_900n);
    expect(asked).not.toHaveBeenCalled();
    await expect(viewerReceivedShareBps(200n, async () => true)).resolves.toBe(9_900n);
    await expect(viewerReceivedShareBps(200n, async () => false)).resolves.toBe(9_750n);
    await expect(viewerReceivedShareBps(null, asked)).resolves.toBeNull();
  });
});

describe('the projection the dashboard shows', () => {
  const gross = {
    totalCurrentSettlementProjectionAtomic: (95n * PVT).toString(),
    currentSettlementProjectionByCategoryAtomic: { genesis: (75n * PVT).toString(), infrastructure: (20n * PVT).toString() },
  };

  it('every figure is the received share', () => {
    expect(receivedProjection(gross, 9_900n)).toEqual({
      totalAtomic: (9405n * PVT / 100n).toString(),
      byCategoryAtomic: { genesis: (7425n * PVT / 100n).toString(), infrastructure: (198n * PVT / 10n).toString() },
    });
  });

  it('RED: no share read means no projection, never the gross and never a throw', () => {
    expect(receivedProjection(gross, null)).toEqual({ totalAtomic: null, byCategoryAtomic: null });
    expect(receivedProjection({ totalCurrentSettlementProjectionAtomic: null, currentSettlementProjectionByCategoryAtomic: null }, 9_900n))
      .toEqual({ totalAtomic: null, byCategoryAtomic: null });
  });

  it('RED: the accrual route shows only these figures (it showed the gross: 95 where 94.05 arrives)', () => {
    const server = readFileSync(join(__dirname, '../../../server.ts'), 'utf8');
    const start = server.indexOf("app.get('/v1/pvt/accrual'");
    const handler = server.slice(start, server.indexOf('\napp.', start + 10));
    expect(start).toBeGreaterThan(0);
    expect(handler).toContain('const shown = receivedProjection(data, shareBps);');
    expect(handler).toMatch(/totalPVT: formatPvtAtomic\(shown\.totalAtomic, 1\)/);
    expect(handler).toMatch(/totalPvtAtomic: shown\.totalAtomic,/);
    expect(handler).toMatch(/currentSettlementProjection: data\.currentSettlementProjection === null \|\| shown\.totalAtomic === null/);
    // No gross figure reaches a shown field: the gross appears only as `grossPvtAtomic`.
    expect(handler).not.toMatch(/formatPvtAtomic\(\s*data\.(totalCurrentSettlementProjectionAtomic|currentSettlementProjectionByCategoryAtomic)/);
    expect(handler).not.toMatch(/currentSettlementProjectionAtomic:\s*data\./);
    expect(handler.match(/data\.totalCurrentSettlementProjectionAtomic/g)).toEqual(['data.totalCurrentSettlementProjectionAtomic']);
  });
});

