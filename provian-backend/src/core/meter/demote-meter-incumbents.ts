/**
 * The meter half of demoting a mint-once incumbent (a commit or completion
 * takeover): the demoted act's share leaves the claims that carry it.
 *
 * ONE implementation, shared by the meter seal (a taker sealing through a batch)
 * and the provider-confirmed forge commit promoter (a held GitLab/Bitbucket PE
 * confirmed later, which takes the slot exactly as an intake-time confirmed
 * delivery would have). Every read happens here, BEFORE any write of the
 * caller's transaction; the returned `apply` performs the writes.
 *
 * The incumbent must not have registered: every claim carrying it must still be
 * `pending` (a claim taken into a payout, registered or settled is committed to
 * mint). Otherwise this throws `MintOnceClaimRaceError` and the caller falls back
 * to the duplicate path. A pre-fold act claim is voided; a window claim loses the
 * act's entry and points; a pending corroboration top-up of the demoted act is
 * voided with it. An act held because its payee could not be resolved has no
 * claim yet: its hold is removed, or the payee retry would pay it beside its taker.
 */
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { privateRetentionCollection } from '../provenance/private-retention';
import { MintOnceClaimRaceError } from '../pvt/mint-once-claim';
import { actClaimsUncommitted, actTopupsUncommitted, resolveActBaseClaims, resolveActTopupClaims } from './act-claims';
import { withoutAct } from './meter-claims';
import { prepareDemotedMeterRetention } from './retire-demoted-meter-keys';
import { METER_ACT_KEYS_COLLECTION, METER_HELD_ACTS_COLLECTION, type MeterPendingClaim } from './meter-store';
import type { MeterActKeyDoc } from './meter-act-key';

export interface DemotedIncumbent {
  readonly peId: string;
  /** Where the incumbent's row lives; only metered incumbents carry meter claims. */
  readonly home: 'meter' | 'legacy' | string;
  /** The witness that takes the act over; a claim it voids names it. */
  readonly voidedBy: string;
}

export async function prepareMeterIncumbentDemotion(
  db: Firestore,
  txn: Transaction,
  incumbents: readonly DemotedIncumbent[],
  nowMs: number,
): Promise<() => void> {
  const demoted = incumbents.filter((d) => d.home === 'meter');
  const keyRefs = demoted.map((d) => privateRetentionCollection(db, METER_ACT_KEYS_COLLECTION).doc(d.peId));
  const heldRefs = demoted.map((d) => privateRetentionCollection(db, METER_HELD_ACTS_COLLECTION).doc(d.peId));
  const incumbentKeySnaps = await Promise.all(keyRefs.map((ref) => txn.get(ref)));
  const heldSnaps = await Promise.all(heldRefs.map((ref) => txn.get(ref)));
  const incumbentLegs = (await Promise.all(incumbentKeySnaps.map((snap) => (snap.exists
    ? resolveActBaseClaims(db, (ref) => txn.get(ref), snap.data() as MeterActKeyDoc)
    : Promise.resolve([]))))).flat();
  // The incumbent's corroboration top-ups are its earnings too: one a run has taken is as
  // committed as a taken base claim (the takeover would mint the taker's base on top of the
  // incumbent's lift); one still pending leaves with the demotion.
  const incumbentTopups = (await Promise.all(incumbentKeySnaps.map((snap, i) => (snap.exists
    ? resolveActTopupClaims(db, (ref) => txn.get(ref), snap.data() as MeterActKeyDoc)
      .then((topups) => topups.map((t) => ({ ...t, peId: demoted[i].peId })))
    : Promise.resolve([]))))).flat();
  if (!actClaimsUncommitted(incumbentLegs) || !actTopupsUncommitted(incumbentTopups)) throw new MintOnceClaimRaceError();

  const deferredWrites: (() => unknown)[] = [];
  heldSnaps.forEach((held, i) => {
    if (!held.exists) return;
    deferredWrites.push(() => txn.delete(heldRefs[i]));
    if (incumbentKeySnaps[i].exists) deferredWrites.push(() => txn.update(keyRefs[i], { held_reason: null }));
  });
  const claimOverrides = new Map<string, MeterPendingClaim>();
  // Each claim once (an incumbent's legs never share a claim; two incumbents of one batch can).
  const patched = new Map<string, { ref: FirebaseFirestore.DocumentReference; claim: MeterPendingClaim }>();
  for (const leg of incumbentLegs) {
    if (leg.claim === null) continue;
    const prior = patched.get(leg.ref.path);
    patched.set(leg.ref.path, { ref: leg.ref, claim: prior?.claim ?? leg.claim });
  }
  for (const entry of patched.values()) {
    const ref = entry.ref;
    let claim = entry.claim;
    let voidedBy = '';
    // Defense in depth behind the guard above: a claim that has left `pending` is committed to
    // mint and is never trimmed or voided here.
    if (claim.state !== 'pending') throw new MintOnceClaimRaceError();
    for (const d of demoted) {
      if (!claim.acts.some((a) => a.relay_pe_id === d.peId)) continue;
      voidedBy = d.voidedBy;
      if (claim.unit === 'act') {
        claim = { ...claim, state: 'void' };
        continue;
      }
      const trim = withoutAct(claim, d.peId, nowMs);
      if (trim !== null) claim = { ...claim, ...trim } as MeterPendingClaim;
    }
    claimOverrides.set(ref.id, claim);
    if (claim.state === 'void') {
      // A voided claim names the witness that took its act over.
      deferredWrites.push(() => txn.update(ref, { state: 'void', voided_by: voidedBy, voided_at_ms: nowMs }));
    } else if (claim !== entry.claim) {
      deferredWrites.push(() => txn.update(ref, {
        acts: claim.acts,
        record_points_atomic: claim.record_points_atomic,
        ready_at_ms: claim.ready_at_ms,
        integrity_sha256: claim.integrity_sha256,
      }));
    }
  }
  // A pending top-up of a demoted incumbent is voided with it (as a bug demotion voids it).
  for (const topup of incumbentTopups) {
    if (topup.claim === null || topup.claim.state === 'void') continue;
    if (topup.claim.state !== 'pending') throw new MintOnceClaimRaceError();
    const voided = withoutAct(topup.claim, topup.peId, nowMs);
    if (voided !== null) {
      claimOverrides.set(topup.ref.id, { ...topup.claim, ...voided });
      deferredWrites.push(() => txn.update(topup.ref, voided));
    }
  }
  const retireDemoted = await prepareDemotedMeterRetention(db, txn, incumbentKeySnaps, claimOverrides, nowMs);
  return () => {
    for (const write of deferredWrites) write();
    retireDemoted();
  };
}
