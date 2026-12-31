import { challengeMinimumBurnAtomic, type ChallengeEnvelope, type ChallengeVerdict } from './challengeEnvelope';

const OWN_REPOSITORY_PR = /^github-pr:(1447355401|1412438684):[1-9][0-9]*:[1-9][0-9]*:[0-9a-f]{64}$/;

/** Whether Provian signed this challenge for a pull request to one of its own two repositories. */
export function isProvianOwnPrGate(envelope: ChallengeEnvelope | null, verdict: ChallengeVerdict | null): boolean {
    if (verdict?.status !== 'verified' || verdict.requester.type !== 'domain' || verdict.requester.id !== 'provian.ai' ||
        envelope?.audience !== 'provian.ai' || envelope.requester?.type !== 'domain' || envelope.requester.id !== 'provian.ai') return false;
    return OWN_REPOSITORY_PR.test(envelope.challenge);
}

/**
 * The burn a gate asks for, in PVT, once its signature verifies: 50 on Provian's own repositories,
 * otherwise the amount the signed challenge names (rounded up to a hundredth, never down). Null when
 * it names none, so the tier fee applies.
 */
export function provianPrGatePrice(envelope: ChallengeEnvelope | null, verdict: ChallengeVerdict | null): number | null {
    if (isProvianOwnPrGate(envelope, verdict)) return 50;
    const named = verdict?.status === 'verified' ? challengeMinimumBurnAtomic(envelope) : null;
    if (named === null) return null;
    const hundredth = BigInt('10000000000000000');
    return Number((named + hundredth - BigInt(1)) / hundredth) / 100;
}

/** An old signed owner challenge must never offer a paid presenter flow. */
export function provianPrGateOwnerExempt(envelope: ChallengeEnvelope | null, verdict: ChallengeVerdict | null): boolean {
    return isProvianOwnPrGate(envelope, verdict) && envelope?.challenge.split(':')[3] === '229043875';
}
