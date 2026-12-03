/**
 * A Recourse join (or renewal) that is never signed never holds anyone's payout. Once its consents'
 * signing window has passed with nothing queued, submitted, confirmed or recorded, the payee hold
 * lapses it and the payee is paid. A change with anything signed in flight still holds.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';

const reconcile = jest.fn<(db: unknown, owner: string) => Promise<void>>();
jest.mock('./membership-preparation', () => ({ reconcileCurrentPrivateMembership: (db: unknown, owner: string) => reconcile(db, owner) }));

import { issuancePayeeHold, MEMBERSHIP_TRANSITION_PENDING } from './settlement-issuance-runtime';
import {
  PRIVATE_MEMBERSHIP_TRANSITIONS,
  MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS,
  isUnsignedLapsableTransition,
  lapseUnsignedMembershipTransition,
  markMembershipChallengesIssued,
  MEMBERSHIP_TRANSITION_NOT_OPEN,
  type PrivateMembershipTransition,
} from './private-membership-transition';
import { MEMBERSHIP_CONSENT_OPERATIONS } from './membership-operation-identifiers';
import { RECOURSE_COLLECTIONS as R } from './ownership';

const OWNER = `0x${'5'.repeat(64)}`;
const TID = `0x${'7'.repeat(64)}`;
const ADDRESS = `0x${'3'.repeat(40)}`;
const NOW = 1_800_000_000_000;
const WINDOW_MS = MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS * 1000;
const POSITION = { block: 10, blockHash: `0x${'a'.repeat(64)}`, logIndex: 1, timestamp: 1 };

function transition(over: Partial<PrivateMembershipTransition> = {}): PrivateMembershipTransition {
  return {
    id: TID, ownerIdentity: OWNER, kind: 'join', status: 'consenting', bindingSetVersion: 0, portfolioHash: `0x${'1'.repeat(64)}`,
    pool: `0x${'8'.repeat(40)}`, kernel: `0x${'9'.repeat(40)}`, checkpoint: { ...POSITION, logIndex: -1 },
    bindings: [{ binding: `0x${'4'.repeat(64)}`, address: ADDRESS, nonce: '0', generation: '0', initiallyJoined: false,
      recoveryGeneration: 0, departure: null, admission: null }],
    closure: null, openedAtMs: NOW - WINDOW_MS - 1, ...over,
  };
}

function seed(op: PrivateMembershipTransition | null, consentStatuses: readonly string[] = []) {
  const fake = createFakeFirestore();
  const db = fake as unknown as Firestore;
  fake.store.set(`${R.addresses}/${ADDRESS}`, { address: ADDRESS, ownerIdentity: OWNER });
  fake.store.set(`${R.owners}/${OWNER}`, { ownerIdentity: OWNER, membershipTransition: TID });
  if (op) fake.store.set(`${PRIVATE_MEMBERSHIP_TRANSITIONS}/${TID}`, { ...op });
  consentStatuses.forEach((status, i) => fake.store.set(`${MEMBERSHIP_CONSENT_OPERATIONS}/op${i}`, { status, request: { transitionId: TID } }));
  return { fake, db };
}

beforeEach(() => {
  reconcile.mockReset();
  reconcile.mockResolvedValue(undefined);
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
});

describe('the payee hold and a join nothing has signed', () => {
  it('RED: an abandoned join lapses and the payee is paid; the record is kept, marked lapsed', async () => {
    const { fake, db } = seed(transition());
    expect(await issuancePayeeHold(db, ADDRESS)).toBeNull();
    expect(fake.store.get(`${R.owners}/${OWNER}`)?.membershipTransition).toBeNull();
    expect(fake.store.get(`${PRIVATE_MEMBERSHIP_TRANSITIONS}/${TID}`)).toMatchObject({ status: 'superseded', lapsedUnsigned: true, kind: 'join' });
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('RED: a join begun before its open time was recorded, never signed, lapses too', async () => {
    const { db } = seed(transition({ openedAtMs: undefined, status: 'preparing' }));
    expect(await issuancePayeeHold(db, ADDRESS)).toBeNull();
  });

  it('RED: an unsigned renewal lapses; a join whose only consent operation failed lapses', async () => {
    expect(await issuancePayeeHold(seed(transition({ kind: 'renew' })).db, ADDRESS)).toBeNull();
    expect(await issuancePayeeHold(seed(transition(), ['failed']).db, ADDRESS)).toBeNull();
  });

  it.each(['queued', 'submitted', 'confirmed', 'something_new'])('a join with a consent %s in flight still holds, untouched', async (status) => {
    const { fake, db } = seed(transition(), [status]);
    const before = { ...fake.store.get(`${PRIVATE_MEMBERSHIP_TRANSITIONS}/${TID}`) };
    expect(await issuancePayeeHold(db, ADDRESS)).toBe(MEMBERSHIP_TRANSITION_PENDING);
    expect(fake.store.get(`${PRIVATE_MEMBERSHIP_TRANSITIONS}/${TID}`)).toEqual(before);
    expect(fake.store.get(`${R.owners}/${OWNER}`)?.membershipTransition).toBe(TID);
    expect(reconcile).toHaveBeenCalledWith(db, OWNER);
  });

  it('a join with a consent recorded on one of its addresses still holds (a signed transition in flight)', async () => {
    const op = transition({ bindings: [
      { ...transition().bindings[0], admission: POSITION },
      { ...transition().bindings[0], binding: `0x${'6'.repeat(64)}`, address: `0x${'2'.repeat(40)}` },
    ] });
    expect(await issuancePayeeHold(seed(op).db, ADDRESS)).toBe(MEMBERSHIP_TRANSITION_PENDING);
  });

  it('a departure, and a join turned into a departure, are never lapsed', async () => {
    expect(await issuancePayeeHold(seed(transition({ kind: 'leave', departureRequested: true, status: 'preparing' })).db, ADDRESS)).toBe(MEMBERSHIP_TRANSITION_PENDING);
    expect(await issuancePayeeHold(seed(transition({ departureRequested: true })).db, ADDRESS)).toBe(MEMBERSHIP_TRANSITION_PENDING);
  });

  it('a join still inside its signing window holds until the window passes', async () => {
    const { db } = seed(transition({ openedAtMs: NOW - WINDOW_MS + 1 }));
    expect(await issuancePayeeHold(db, ADDRESS)).toBe(MEMBERSHIP_TRANSITION_PENDING);
    (Date.now as unknown as jest.Mock<() => number>).mockReturnValue(NOW + 2);
    expect(await issuancePayeeHold(db, ADDRESS)).toBeNull();
  });

  it('unknown = block: an owner pointing at a transition with no record keeps holding', async () => {
    expect(await issuancePayeeHold(seed(null).db, ADDRESS)).toBe(MEMBERSHIP_TRANSITION_PENDING);
  });

  it('a consent queued after the hold read the queue keeps the join open (the lapse re-reads it in its transaction)', async () => {
    const { fake, db } = seed(transition());
    fake.store.set(`${MEMBERSHIP_CONSENT_OPERATIONS}/late`, { status: 'queued', request: { transitionId: TID } });
    expect(await lapseUnsignedMembershipTransition(db, OWNER, NOW)).toBe(false);
    expect(fake.store.get(`${R.owners}/${OWNER}`)?.membershipTransition).toBe(TID);
  });
});

describe('isUnsignedLapsableTransition', () => {
  it('control: the lapsable case is reachable, and each condition alone refuses it', () => {
    expect(isUnsignedLapsableTransition(transition(), OWNER, [], NOW)).toBe(true);
    expect(isUnsignedLapsableTransition(undefined, OWNER, [], NOW)).toBe(false);
    expect(isUnsignedLapsableTransition(transition({ ownerIdentity: `0x${'6'.repeat(64)}` }), OWNER, [], NOW)).toBe(false);
    expect(isUnsignedLapsableTransition(transition({ status: 'complete' }), OWNER, [], NOW)).toBe(false);
    expect(isUnsignedLapsableTransition(transition({ status: 'superseded' }), OWNER, [], NOW)).toBe(false);
    expect(isUnsignedLapsableTransition(transition({ bindings: [{ ...transition().bindings[0], departure: POSITION }] }), OWNER, [], NOW)).toBe(false);
    expect(isUnsignedLapsableTransition(transition(), OWNER, ['failed', 'queued'], NOW)).toBe(false);
    expect(isUnsignedLapsableTransition(transition({ openedAtMs: NOW }), OWNER, [], NOW)).toBe(false);
  });
});

describe('markMembershipChallengesIssued', () => {
  it('moves the signable time to the latest challenge expiry or now plus the window, and never back', async () => {
    const { fake, db } = seed(transition());
    await markMembershipChallengesIssued(db, TID, [String(Math.floor(NOW / 1000) + 10 * MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS)], NOW);
    const later = Math.floor(NOW / 1000) * 1000 + 10 * WINDOW_MS;
    expect(fake.store.get(`${PRIVATE_MEMBERSHIP_TRANSITIONS}/${TID}`)?.signableUntilMs).toBe(later);
    expect(await lapseUnsignedMembershipTransition(db, OWNER, later)).toBe(false);
    await markMembershipChallengesIssued(db, TID, ['1'], NOW);
    expect(fake.store.get(`${PRIVATE_MEMBERSHIP_TRANSITIONS}/${TID}`)?.signableUntilMs).toBe(later);
    expect(await lapseUnsignedMembershipTransition(db, OWNER, later + 1)).toBe(true);
  });

  it('RED: a change that already lapsed hands out no challenge', async () => {
    const { db } = seed(transition());
    expect(await lapseUnsignedMembershipTransition(db, OWNER, NOW)).toBe(true);
    await expect(markMembershipChallengesIssued(db, TID, [], NOW)).rejects.toThrow(MEMBERSHIP_TRANSITION_NOT_OPEN);
  });
});
