/**
 * passCopy — the words the presenter screen uses when it opens seven days in the Commons or with one
 * person (a first message, a hire, a vouch).
 *
 * The mechanics are a presentation backed by PVT that is destroyed on Base; the person sees the price,
 * what it covers, and that the PVT goes to no one. Messages inside an existing relationship need
 * nothing, and the Commons explanation says so. A presentation to a gate or a requester is not a pass
 * and keeps the presenter's own words.
 */

/** The audience a Commons pass is presented to. */
export const COMMONS_PASS_AUDIENCE = 'provian:commons';

/** What the presenter is opening, or null for a presentation that is not a pass. */
export type PassKind = 'commons' | 'person' | 'hire' | 'vouch';

export interface PassInput {
  /** The caller asked for a self-challenged presentation (a pass) with no Commons act attached. */
  selfChallenge: boolean;
  /** The Commons act the presentation backs, if any. */
  actKind: 'vouch' | 'hire' | 'offer' | null;
  audience: string;
}

export function presenterPassKind({ selfChallenge, actKind, audience }: PassInput): PassKind | null {
  if (actKind === 'vouch') return 'vouch';
  if (actKind === 'hire' || actKind === 'offer') return 'hire';
  if (!selfChallenge) return null;
  const to = audience.trim();
  return to === '' || to === COMMONS_PASS_AUDIENCE ? 'commons' : 'person';
}

/** One sentence of the explanation: a translation key, its values, and whether it is the price. */
export interface PassLine {
  key: string;
  params?: Record<string, string | number>;
  strong?: boolean;
}

/** The explanation above the price, in order. `name` is who the pass is with (unused for the Commons). */
export function passLede(kind: PassKind, fee: number | string, name: string): PassLine[] {
  switch (kind) {
    case 'commons':
      return [
        { key: 'pass.price', params: { fee }, strong: true },
        { key: 'work.postCovers' },
        { key: 'pass.destroyed' },
        { key: 'pass.alwaysFree' },
      ];
    case 'person':
      return [
        { key: 'pass.price', params: { fee }, strong: true },
        { key: 'pass.coversWith', params: { name } },
        { key: 'pass.destroyed' },
        { key: 'pass.alwaysFree' },
      ];
    case 'hire':
      return [
        { key: 'pass.hireLede', params: { fee, name } },
        { key: 'pass.coversWith', params: { name } },
        { key: 'pass.destroyed' },
      ];
    case 'vouch':
      return [
        { key: 'pass.vouchLede', params: { fee, name } },
        { key: 'pass.coversVouch', params: { name } },
        { key: 'pass.destroyed' },
      ];
  }
}

/** The confirmation's body for a pass the person opens themself (a hire or a vouch has its own). */
export function passConfirmBody(kind: 'commons' | 'person', fee: number | string, name: string): PassLine {
  return kind === 'commons'
    ? { key: 'pass.confirmBody', params: { fee } }
    : { key: 'pass.confirmBodyWith', params: { fee, name } };
}

/** The alert once the pass is open. */
export function passOpened(kind: 'commons' | 'person', name: string): PassLine {
  return kind === 'commons' ? { key: 'pass.openedBody' } : { key: 'pass.openedBodyWith', params: { name } };
}

/** The button under the price. */
export function passButton(kind: PassKind, fee: number | string, saved: boolean): PassLine {
  const talk = kind === 'commons' || kind === 'person';
  if (saved) return { key: talk ? 'pass.btnTalkSaved' : 'pass.btnSaved' };
  return { key: talk ? 'pass.btnTalk' : 'pass.btn', params: { fee } };
}
