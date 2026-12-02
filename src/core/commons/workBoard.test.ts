/**
 * The Work tab's pure rules: what a three-line post becomes on the relay, what a card shows as money,
 * and how the one Hiring list is ordered and filtered. Each refusal sits beside its accepted case.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { HumanJob, MarketOffer, WantView } from './CommonsService';
import {
  buildHirePost,
  buildOfferPost,
  deriveCapabilities,
  deriveTitle,
  visibleCharacters,
  readOpenWants,
  WANT_PAGE_LIMIT,
  HIRE_SEEKING,
  FALLBACK_CAPABILITY,
  filterHiring,
  filterOffers,
  formatDollars,
  HIRE_DEADLINE_HOURS,
  hiringRanks,
  jobMoney,
  MAX_DERIVED_CAPABILITIES,
  MAX_DERIVED_TITLE,
  MAX_NEED_LENGTH,
  mergeHiring,
  myHiring,
  offerMoney,
  wantCeilingPvt,
  workPostErrorKey,
  WorkPostValidationError,
  type HireForm,
  type HiringItem,
  type OfferForm,
} from './workBoard';

const ONE_PVT = 10n ** 18n;

function refusal(run: () => unknown): { field: string; key: string } | null {
  try {
    run();
    return null;
  } catch (err) {
    if (err instanceof WorkPostValidationError) return { field: err.field, key: err.messageKey };
    throw err;
  }
}

const HIRE: HireForm = { need: 'Translate my landing page into Spanish', openToOffers: false, amount: '40', currency: 'pvt' };
const OFFER: OfferForm = { skill: 'I review pull requests for security bugs', amount: '25', currency: 'pvt' };

describe('deriveTitle', () => {
  it('uses the first line, on one line', () => {
    expect(deriveTitle('  Fix my   site \n\nIt is slow on phones.')).toBe('Fix my site');
  });

  it('cuts a long first line at a word and marks the cut', () => {
    const long = 'word '.repeat(40).trim();
    const title = deriveTitle(long);
    expect(title.length).toBeLessThanOrEqual(MAX_DERIVED_TITLE);
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toMatch(/\s…$/);
  });

  it('never splits a character when it cuts text written without spaces', () => {
    const title = deriveTitle('漢'.repeat(200));
    expect(Array.from(title).length).toBe(MAX_DERIVED_TITLE);
    expect(title).toBe(`${'漢'.repeat(MAX_DERIVED_TITLE - 1)}…`);
  });
  it('RED: counts length the way the relay does, so an emoji headline fits the limit it is sent under', () => {
    // 79 characters, 81 by string length: one over the relay's 80 for an offer's skill line.
    const line = 'I paint 🎨 murals and 🖌️ portraits; also logo design for small shops and cafes!!';
    expect(Array.from(line).length).toBeLessThanOrEqual(MAX_DERIVED_TITLE);
    expect(line.length).toBeGreaterThan(MAX_DERIVED_TITLE);
    const title = deriveTitle(line);
    expect(title.length).toBeLessThanOrEqual(MAX_DERIVED_TITLE);
    expect(title.endsWith('…')).toBe(true);
    // a cut never leaves half an emoji
    const cut = deriveTitle('🎨'.repeat(60));
    expect(cut.length).toBeLessThanOrEqual(MAX_DERIVED_TITLE);
    expect(cut).toBe(`${'🎨'.repeat(39)}…`);
  });
  it('RED: the cut never leaves half a visible character, and a line of punctuation keeps a headline', () => {
    // flags are two letters each: a cut between them would leave a lone letter
    const flags = deriveTitle('🇺🇸'.repeat(25));
    expect(flags.length).toBeLessThanOrEqual(MAX_DERIVED_TITLE);
    expect(flags).toBe(`${'🇺🇸'.repeat(19)}…`);
    // a family is one joined character
    const family = '👨\u200d👩\u200d👧';
    const families = deriveTitle(family.repeat(20));
    expect(families).toBe(`${family.repeat(9)}…`);
    // a decomposed letter keeps its marks
    const letter = 'ệ'.normalize('NFD');
    expect(deriveTitle(letter.repeat(60))).toBe(`${letter.repeat(26)}…`);
    expect(visibleCharacters(`a${letter}🇺🇸${family}👍🏽`)).toEqual(['a', letter, '🇺🇸', family, '👍🏽']);
    // a keycap is a digit with a selector and an enclosing mark; a tag flag is a flag with its tag letters
    const keycap = '1\ufe0f\u20e3';
    const england = '🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}';
    expect(visibleCharacters(`${keycap}${england}x`)).toEqual([keycap, england, 'x']);
    expect(deriveTitle(keycap.repeat(40))).toBe(`${keycap.repeat(26)}…`);
    expect(deriveTitle(england.repeat(10))).toBe(`${england.repeat(5)}…`);
    // a joiner that does not join stays with the letter before it; the next letter stands alone
    expect(visibleCharacters('a\u200cb')).toEqual(['a\u200c', 'b']);
    // one joined sequence longer than the whole limit is cut inside rather than sent as no headline
    const runaway = deriveTitle(`a${'\u0301'.repeat(100)}`);
    expect(runaway).toBe(`a${'\u0301'.repeat(78)}…`);
    expect(runaway.length).toBe(MAX_DERIVED_TITLE);
    // nothing but punctuation: the headline is what was typed, never the cut mark alone
    expect(deriveTitle('.'.repeat(100))).toBe(`${'.'.repeat(79)}…`);
    expect(deriveTitle(`${'- '.repeat(60)}`)).not.toBe('…');
    expect(deriveTitle(`${'- '.repeat(60)}`).length).toBeLessThanOrEqual(MAX_DERIVED_TITLE);
  });
});

describe('deriveCapabilities — the want capability list nobody is asked for', () => {
  it('keeps the distinct meaningful words, lowercase, in order', () => {
    expect(deriveCapabilities('I need someone to translate my Landing page into Spanish, Spanish please'))
      .toEqual(['translate', 'landing', 'page', 'spanish']);
  });

  it('keeps words in other scripts', () => {
    expect(deriveCapabilities('Necesito traducción jurídica')).toEqual(['necesito', 'traducción', 'jurídica']);
  });

  it('RED: keeps whole words in scripts whose vowels are marks (a split at a mark leaves fragments)', () => {
    // Hindi: "I need my website translated"
    const hindi = deriveCapabilities('मुझे अपनी वेबसाइट का अनुवाद चाहिए');
    expect(hindi).toEqual(['मुझे', 'अपनी', 'वेबसाइट', 'अनुवाद', 'चाहिए']);
    expect(hindi).toContain('वेबसाइट');
    expect(hindi).toContain('अनुवाद');
    // every capability is a whole word of the text, never a piece of one
    const words = new Set('मुझे अपनी वेबसाइट का अनुवाद चाहिए'.split(' '));
    for (const cap of hindi) expect(words.has(cap)).toBe(true);
    // Thai is written without spaces: the phrase stays whole rather than breaking at its marks
    expect(deriveCapabilities('ช่วยแปลเว็บไซต์ของฉัน')).toEqual(['ช่วยแปลเว็บไซต์ของฉัน']);
    // the fragment the mark-less split used to produce
    expect(hindi).not.toContain('अपन');
  });

  it('RED: a joiner inside a word (Persian, Sinhala) does not split it', () => {
    const persian = 'می\u200cخواهم کتاب\u200cها را ترجمه کنم';
    expect(deriveCapabilities(persian)).toEqual(['می\u200cخواهم', 'کتاب\u200cها', 'را', 'ترجمه', 'کنم']);
    expect(deriveCapabilities('ශ්\u200dරී ලංකා')).toEqual(['ශ්\u200dරී', 'ලංකා']);
    // a joiner is not a letter: it never makes a short word long enough
    expect(deriveCapabilities('a\u200cb x\u200d\u200dy')).toEqual([FALLBACK_CAPABILITY]);
    // a joiner left at the edge of a word is not part of it
    expect(deriveCapabilities('\u200dtranslate\u200c')).toEqual(['translate']);
  });

  it('RED: a capability holds a letter, and marks never make a short word long', () => {
    expect(deriveCapabilities('5+ years, rank #1, ++')).toEqual(['years', 'rank']);
    expect(deriveCapabilities('\u0301\u0301 \u0300\u0300\u0300')).toEqual([FALLBACK_CAPABILITY]);
    expect(deriveCapabilities('c++ and c# and f#')).toEqual(['c++']);
    // the same Vietnamese sentence gives the same list composed or decomposed
    const sentence = 'Tôi cần dịch tài liệu ở đây';
    expect(deriveCapabilities(sentence.normalize('NFD'))).toEqual(deriveCapabilities(sentence.normalize('NFC')));
    expect(deriveCapabilities(sentence.normalize('NFD'))).toEqual(['tôi', 'cần', 'dịch', 'tài', 'liệu', 'đây']);
  });

  it('a two-character word counts in scripts where two characters are a word, not in Latin', () => {
    expect(deriveCapabilities('需要 翻译 网站')).toEqual(['需要', '翻译', '网站']);
    expect(deriveCapabilities('do it in Go or JS')).toEqual([FALLBACK_CAPABILITY]);
    expect(deriveCapabilities('où là')).toEqual([FALLBACK_CAPABILITY]);
  });

  it('never returns more than the relay takes, and never an entry the relay refuses', () => {
    const caps = deriveCapabilities(Array.from({ length: 40 }, (_, i) => `skill${String.fromCharCode(97 + (i % 26))}${i}`).join(' '));
    expect(caps.length).toBe(MAX_DERIVED_CAPABILITIES);
    for (const cap of caps) {
      expect(cap.length).toBeGreaterThan(0);
      expect(cap.length).toBeLessThanOrEqual(64);
      expect(cap).toBe(cap.trim().toLowerCase());
    }
  });

  it('RED: text with no usable word still carries one capability (the relay refuses an empty list)', () => {
    expect(deriveCapabilities('?? !! 12 34')).toEqual([FALLBACK_CAPABILITY]);
    expect(deriveCapabilities('')).toEqual([FALLBACK_CAPABILITY]);
    // a script written without spaces: one over-long run is not a capability
    expect(deriveCapabilities('漢'.repeat(80))).toEqual([FALLBACK_CAPABILITY]);
  });
});

describe('buildHirePost — "Hire someone"', () => {
  it('a number posts a job: title and details derived, nothing else asked', () => {
    const post = buildHirePost(HIRE);
    expect(post.kind).toBe('job');
    if (post.kind !== 'job') return;
    expect(post.body).toEqual({
      title: 'Translate my landing page into Spanish',
      description: 'Translate my landing page into Spanish',
      category: 'other',
      skills_required: ['translate', 'landing', 'page', 'spanish'],
      location: { type: 'remote' },
      compensation_type: 'fixed',
      budget_pvt: (40n * ONE_PVT).toString(),
      currency: 'pvt',
      seeking: 'any',
      requires_identity_verification: false,
      requires_pe_history: false,
      deadline_hours: HIRE_DEADLINE_HOURS,
    });
  });

  it('a dollar amount posts a USDC job', () => {
    const post = buildHirePost({ ...HIRE, amount: '12.50', currency: 'usdc' });
    expect(post.kind === 'job' && post.body.budget_usdc).toBe(12.5);
    expect(post.kind === 'job' && post.body.currency).toBe('usdc');
    expect(post.kind === 'job' && post.body.budget_pvt).toBeUndefined();
    expect(post.kind === 'job' && post.body.seeking).toBe('any');
  });

  it('open to offers posts a want with derived capabilities and no budget', () => {
    const post = buildHirePost({ ...HIRE, openToOffers: true, amount: 'ignored' });
    expect(post).toEqual({
      kind: 'want',
      body: { outcome: 'Translate my landing page into Spanish', capabilities: ['translate', 'landing', 'page', 'spanish'] },
    });
  });

  it('RED: a fixed-price post is open to people and agents alike, and the form asks nobody who', () => {
    expect(HIRE_SEEKING).toBe('any');
    for (const currency of ['pvt', 'usdc'] as const) {
      const post = buildHirePost({ ...HIRE, currency });
      expect(post.kind === 'job' && post.body.seeking).toBe('any');
      // the relay derives the direction from the poster and `seeking`; the phone never sends one
      expect(post.kind === 'job' && post.body.direction).toBeUndefined();
    }
    // nothing about who can apply is left to choose: the form has no such line
    expect(Object.keys(HIRE).sort()).toEqual(['amount', 'currency', 'need', 'openToOffers']);
  });

  it('RED: refuses an empty need, an over-long need, and a bad amount', () => {
    expect(refusal(() => buildHirePost({ ...HIRE, need: '   ' }))).toEqual({ field: 'text', key: 'work.errNeedRequired' });
    expect(refusal(() => buildHirePost({ ...HIRE, need: 'x'.repeat(MAX_NEED_LENGTH + 1) }))).toEqual({ field: 'text', key: 'work.errTextTooLong' });
    expect(refusal(() => buildHirePost({ ...HIRE, need: 'x'.repeat(MAX_NEED_LENGTH) }))).toBeNull();
    for (const amount of ['', '0', '-5', '2.5', 'ten']) {
      expect(refusal(() => buildHirePost({ ...HIRE, amount }))).toEqual({ field: 'amount', key: 'work.errAmountPvtWhole' });
    }
    for (const amount of ['', '0', '-5', '1.2345678', '10001']) {
      expect(refusal(() => buildHirePost({ ...HIRE, currency: 'usdc', amount }))).toEqual({ field: 'amount', key: 'work.errAmountUsd' });
    }
  });
});

describe('buildOfferPost — "Offer my work"', () => {
  it('posts a standing offer: headline and skill derived, availability supplied', () => {
    expect(buildOfferPost(OFFER, 'On request')).toEqual({
      title: 'I review pull requests for security bugs',
      offer_kind: 'skill',
      skill: 'I review pull requests for security bugs',
      currency: 'pvt',
      price_pvt: (25n * ONE_PVT).toString(),
      availability: 'On request',
    });
  });

  it('keeps the full text as the description when it runs past the headline', () => {
    const text = `Security review\nI read the diff and the tests, then write up what I find.`;
    const body = buildOfferPost({ ...OFFER, skill: text }, 'On request');
    expect(body.title).toBe('Security review');
    expect(body.skill).toBe('Security review');
    expect(body.description).toBe(text);
  });

  it('a dollar price posts a USDC offer; a decimal PVT price is exact', () => {
    expect(buildOfferPost({ ...OFFER, amount: '12.5', currency: 'usdc' }, 'On request').price_usdc).toBe(12.5);
    expect(buildOfferPost({ ...OFFER, amount: '2.5' }, 'On request').price_pvt).toBe((25n * ONE_PVT / 10n).toString());
  });

  it('RED: a first line with emoji posts (it used to be refused as if nothing was written)', () => {
    const line = 'I paint 🎨 murals and 🖌️ portraits; also logo design for small shops and cafes!!';
    expect(refusal(() => buildOfferPost({ ...OFFER, skill: line }, 'On request'))).toBeNull();
    const body = buildOfferPost({ ...OFFER, skill: line }, 'On request');
    expect((body.skill ?? '').length).toBeLessThanOrEqual(80);
    expect(body.title.length).toBeLessThanOrEqual(80);
    expect(body.description).toBe(line);
    // text past the relay's own limit says it is too long, never "say what you can do"
    expect(refusal(() => buildOfferPost({ ...OFFER, skill: '🎨'.repeat(501) }, 'On request'))).toEqual({ field: 'text', key: 'work.errTextTooLong' });
    expect(refusal(() => buildOfferPost({ ...OFFER, skill: '🎨'.repeat(500) }, 'On request'))).toBeNull();
    // the same count on a need: the relay's 500 is string length
    expect(refusal(() => buildHirePost({ ...HIRE, openToOffers: true, need: '🎨'.repeat(251) }))).toEqual({ field: 'text', key: 'work.errTextTooLong' });
    expect(refusal(() => buildHirePost({ ...HIRE, openToOffers: true, need: '🎨'.repeat(250) }))).toBeNull();
  });

  it('RED: refuses an empty skill and a bad price', () => {
    expect(refusal(() => buildOfferPost({ ...OFFER, skill: ' ' }, 'On request'))).toEqual({ field: 'text', key: 'work.errSkillRequired' });
    for (const amount of ['', '0', '-1', 'abc']) {
      expect(refusal(() => buildOfferPost({ ...OFFER, amount }, 'On request'))).toEqual({ field: 'amount', key: 'work.errAmountPvt' });
      expect(refusal(() => buildOfferPost({ ...OFFER, amount, currency: 'usdc' }, 'On request'))).toEqual({ field: 'amount', key: 'work.errAmountUsd' });
    }
  });
});

const job = (over: Partial<HumanJob>): HumanJob => ({
  job_id: 'hjob_1', poster_wallet_id: 'w_poster', title: 'A job', description: '', category: 'other',
  status: 'open', posted_at: 1000, applicant_count: 0, ...over,
} as HumanJob);
const want = (over: Partial<WantView>): WantView => ({
  want_id: 'want_1', poster_wallet_id: 'w_poster', outcome: 'A want', capabilities: ['x'], budget_max_pvt: null,
  status: 'open', created_at: 1000, expiry: null, ...over,
});
const offer = (over: Partial<MarketOffer>): MarketOffer => ({
  offer_id: 'offer_1', pe_id: 'pe', poster_wallet_id: 'w_poster', posted_by_type: 'human', title: 'An offer',
  offer_kind: 'skill', skill: 'x', description: '', currency: 'pvt', price_pvt: (40n * ONE_PVT).toString(),
  availability: 'On request', status: 'open', taken_count: 0, created_at: 1, updated_at: 1, ...over,
});

describe('money on a card', () => {
  it('shows dollars for USDC and PVT for PVT, never one as the other', () => {
    expect(formatDollars(50)).toBe('$50');
    expect(formatDollars(12.5)).toBe('$12.50');
    expect(formatDollars(0)).toBeNull();
    expect(jobMoney(job({ currency: 'usdc', budget_usdc: 50 }))).toBe('$50');
    expect(jobMoney(job({ currency: 'pvt', budget_pvt: (40n * ONE_PVT).toString() }))).toBe('40 PVT');
    expect(jobMoney(job({ currency: 'pvt', budget_pvt: (40n * ONE_PVT).toString() }))).not.toContain('$');
    expect(offerMoney(offer({}))).toBe('40 PVT');
    expect(offerMoney(offer({ currency: 'usdc', price_usdc: 50, price_pvt: undefined }))).toBe('$50');
  });

  it('a job with no usable amount has no money label (never "Negotiable")', () => {
    expect(jobMoney(job({ currency: 'pvt' }))).toBeNull();
  });

  it('a want that names a ceiling shows it in PVT', () => {
    expect(wantCeilingPvt(want({ budget_max_pvt: (20n * ONE_PVT).toString() }))).toBe('20');
    expect(wantCeilingPvt(want({}))).toBeNull();
  });
});

describe('the one Hiring list', () => {
  const jobs = [
    job({ job_id: 'j_old', posted_at: 100, posted_by_type: 'human' }),
    job({ job_id: 'j_new', posted_at: 300, posted_by_type: 'agent' }),
  ];
  const wants = [
    want({ want_id: 'w_mid', created_at: 200, poster_type: 'agent' }),
    want({ want_id: 'w_boosted', created_at: 50, poster_type: 'human' }),
    want({ want_id: 'w_unknown', created_at: 10 }),
  ];
  const ranks = hiringRanks(
    [{ item_id: 'j_old', amount_atomic: (15n * ONE_PVT).toString() }],
    [{ item_id: 'w_boosted', amount_atomic: (40n * ONE_PVT).toString() }],
  );
  const merged = mergeHiring(jobs, wants, ranks);
  const ids = (items: HiringItem[]) => items.map((i) => i.id);

  it('ranks boosted jobs and wants together by their boost total', () => {
    expect([...ranks.entries()]).toEqual([['w_boosted', 1], ['j_old', 2]]);
  });

  it('puts boosted posts first by rank, then the rest newest first', () => {
    expect(ids(merged)).toEqual(['w_boosted', 'j_old', 'j_new', 'w_mid', 'w_unknown']);
  });

  it('People and Agents filter by who posted; a post of unknown kind is in neither', () => {
    expect(ids(filterHiring(merged, [], 'people'))).toEqual(['w_boosted', 'j_old']);
    expect(ids(filterHiring(merged, [], 'agents'))).toEqual(['j_new', 'w_mid']);
    expect(ids(filterHiring(merged, [], null))).toEqual(ids(merged));
  });

  it('Mine is the viewer\'s posts and hires: active first, finished last, each job once', () => {
    const posted = [job({ job_id: 'mine_done', status: 'completed', posted_at: 900 }), job({ job_id: 'mine_open', posted_at: 500 })];
    const assigned = [job({ job_id: 'hired_for', status: 'in_progress', posted_at: 700 }), job({ job_id: 'mine_open', posted_at: 500 })];
    const myWants = [want({ want_id: 'my_want', poster_wallet_id: 'me', created_at: 600 })];
    const mine = myHiring(posted, assigned, myWants, 'me');
    expect(ids(mine)).toEqual(['hired_for', 'my_want', 'mine_open', 'mine_done']);
    expect(ids(filterHiring(merged, mine, 'mine'))).toEqual(ids(mine));
    // RED: no signed-in member means nothing is "mine"
    expect(myHiring(posted, assigned, myWants, null)).toEqual([]);
    // RED: a want that is not the viewer's, or is no longer open, never shows under Mine, whatever the read returned
    const mixed = [...myWants, want({ want_id: 'theirs', poster_wallet_id: 'other' }), want({ want_id: 'my_closed', poster_wallet_id: 'me', status: 'cancelled' })];
    expect(ids(myHiring([], [], mixed, 'me'))).toEqual(['my_want']);
  });
});

describe('the For hire list', () => {
  const open = [
    offer({ offer_id: 'o_person', posted_by_type: 'human' }),
    offer({ offer_id: 'o_agent', posted_by_type: 'agent' }),
    offer({ offer_id: 'o_paused', status: 'paused' }),
  ];
  const mine = [offer({ offer_id: 'm_open' }), offer({ offer_id: 'm_paused', status: 'paused' }), offer({ offer_id: 'm_gone', status: 'withdrawn' })];
  const ids = (offers: MarketOffer[]) => offers.map((o) => o.offer_id);

  it('lists open offers; People and Agents filter by who offers', () => {
    expect(ids(filterOffers(open, mine, null))).toEqual(['o_person', 'o_agent']);
    expect(ids(filterOffers(open, mine, 'people'))).toEqual(['o_person']);
    expect(ids(filterOffers(open, mine, 'agents'))).toEqual(['o_agent']);
  });

  it('Mine keeps the viewer\'s open and paused offers and drops withdrawn ones', () => {
    expect(ids(filterOffers(open, mine, 'mine'))).toEqual(['m_open', 'm_paused']);
  });
});

describe('workPostErrorKey — never a raw relay code', () => {
  const en = JSON.parse(readFileSync(resolve(__dirname, '../../i18n/locales/en.json'), 'utf8')) as Record<string, Record<string, string>>;
  const exists = (key: string) => {
    const [ns, k] = key.split('.');
    return typeof en[ns]?.[k] === 'string';
  };
  const err = (message: string, status = 400) => Object.assign(new Error(message), { status });

  it('maps each code a post can receive to a translated line', () => {
    expect(workPostErrorKey(err('outcome_required'), 'want')).toBe('work.errTextTooLong');
    expect(workPostErrorKey(err('outcome_too_long'), 'want')).toBe('work.errTextTooLong');
    expect(workPostErrorKey(err('capabilities_required'), 'want')).toBe('work.postFailed');
    expect(workPostErrorKey(err('capabilities_invalid'), 'want')).toBe('work.postFailed');
    expect(workPostErrorKey(err('budget_max_pvt_invalid'), 'want')).toBe('work.postFailed');
    for (const kind of ['want', 'job', 'offer'] as const) {
      expect(workPostErrorKey(err('Rate limit exceeded', 429), kind)).toBe('work.rateLimited');
    }
  });

  it('RED: a want never shows relay text — an unknown code, a server error, a network error or a non-Error all map to the plain line', () => {
    for (const e of [err('some_new_relay_code'), err('Internal server error', 500), new TypeError('Network request failed'), 'boom', null, undefined]) {
      expect(workPostErrorKey(e, 'want')).toBe('work.postFailed');
    }
  });

  it('a job or an offer shows the relay\'s sentence (null), but still never a bare code', () => {
    expect(workPostErrorKey(err('USDC hires are not enabled on this relay: no escrow contract holds USDC here.'), 'job')).toBeNull();
    expect(workPostErrorKey(err('availability is required'), 'offer')).toBeNull();
    expect(workPostErrorKey(err('rail_handshake_required'), 'job')).toBe('work.postFailed');
    expect(workPostErrorKey(err(''), 'offer')).toBe('work.postFailed');
    expect(workPostErrorKey('boom', 'job')).toBe('work.postFailed');
  });

  it('every key a refusal can map to exists in en.json (parity carries it to all 12 locales)', () => {
    const keys = [
      workPostErrorKey(err('outcome_too_long'), 'want'), workPostErrorKey(err('x', 429), 'job'), workPostErrorKey(err('unknown_code'), 'offer'),
      ...['work.errNeedRequired', 'work.errSkillRequired', 'work.errTextTooLong', 'work.errAmountPvtWhole', 'work.errAmountPvt', 'work.errAmountUsd'],
    ];
    expect(keys.length).toBe(9);
    for (const k of keys) expect(k !== null && exists(k), String(k)).toBe(true);
  });
});

describe('readOpenWants — every open want, to the end of the relay\'s pages', () => {
  const want = (id: string, status = 'open'): WantView => ({ want_id: id, status } as WantView);

  it('follows the relay\'s cursor to the end and keeps each want once', async () => {
    const queries: Array<Record<string, string>> = [];
    const pages: Record<string, { wants: WantView[]; next_cursor: string | null }> = {
      '': { wants: [want('a')], next_cursor: 'c1' },
      c1: { wants: [want('b'), want('c')], next_cursor: 'c2' },
      c2: { wants: [want('c'), want('d')], next_cursor: null },
    };
    const wants = await readOpenWants(async (query) => { queries.push(query); return pages[query.cursor ?? '']; });
    expect(wants.map((w) => w.want_id)).toEqual(['a', 'b', 'c', 'd']);
    expect(queries).toEqual([
      { status: 'open', limit: '100' },
      { status: 'open', limit: '100', cursor: 'c1' },
      { status: 'open', limit: '100', cursor: 'c2' },
    ]);
  });

  it('RED: reads past five pages (the board no longer stops at the newest 500)', async () => {
    let calls = 0;
    const twelvePages = async () => {
      calls += 1;
      return { wants: [want(`w${calls}`)], next_cursor: calls < 12 ? `c${calls}` : null };
    };
    const wants = await readOpenWants(twelvePages);
    expect(wants).toHaveLength(12);
    expect(wants[11].want_id).toBe('w12');
  });

  it('RED: a want that is not open is never shown as open, whatever the page held', async () => {
    const wants = await readOpenWants(async () => ({ wants: [want('a'), want('b', 'cancelled'), want('c', 'expired')], next_cursor: null }));
    expect(wants.map((w) => w.want_id)).toEqual(['a']);
  });

  it('RED: a list it cannot finish fails; it never returns the part it got', async () => {
    let calls = 0;
    const endless = async () => { calls += 1; return { wants: [want(`w${calls}`)], next_cursor: `c${calls}` }; };
    await expect(readOpenWants(endless)).rejects.toThrow('want_list_too_long');
    expect(calls).toBe(WANT_PAGE_LIMIT);
    const stuck = async () => ({ wants: [want('a')], next_cursor: 'same' });
    await expect(readOpenWants(stuck)).rejects.toThrow('want_cursor_repeated');
    let n = 0;
    const failing = async () => { n += 1; if (n === 2) throw new Error('offline'); return { wants: [want('a')], next_cursor: 'c' }; };
    await expect(readOpenWants(failing)).rejects.toThrow('offline');
  });
});
