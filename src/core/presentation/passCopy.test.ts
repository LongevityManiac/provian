import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { passButton, passConfirmBody, passLede, passOpened, presenterPassKind, type PassKind } from './passCopy';

type Tree = { [k: string]: string | Tree };
const ROOT = resolve(__dirname, '../../..');
const LOCALES = resolve(ROOT, 'src/i18n/locales');
const files = readdirSync(LOCALES).filter((f) => f.endsWith('.json')).sort();
const load = (f: string): Tree => JSON.parse(readFileSync(resolve(LOCALES, f), 'utf8')) as Tree;
const get = (tree: Tree, key: string): string => {
  let node: string | Tree = tree;
  for (const k of key.split('.')) {
    if (typeof node === 'string' || !(k in node)) throw new Error(`missing ${key}`);
    node = node[k];
  }
  if (typeof node !== 'string') throw new Error(`${key} is not a string`);
  return node;
};

/** Each language's words for the old "burn" and "talking pass". Destroyed is said with a plain verb. */
const OLD_WORDS: Record<string, RegExp> = {
  en: /\bburn|talking pass/i,
  es: /quema|pase para hablar/i,
  pt: /queima|passe para falar/i,
  fr: /brûl|pass de parole|une destruction/i,
  ja: /バーン|焼却|発言パス/,
  zh: /燃烧|发言通行证/,
  ko: /소각|발언 패스/,
  hi: /बर्न|जला|बातचीत पास/,
  vi: /đốt|vé trò chuyện/i,
  tl: /\bburn|sunog|pass sa pag-uusap/i,
  sw: /choma|pasi ya mazungumzo/i,
  id: /\bburn|bakar|izin bicara/i,
};

const KINDS: PassKind[] = ['commons', 'person', 'hire', 'vouch'];

/** Every key a pass screen shows: the presenter's pass modes, the sheet, its fallbacks, hire, vouch, Help. */
function passKeys(): string[] {
  const keys = new Set<string>();
  for (const kind of KINDS) {
    for (const line of passLede(kind, 15, 'Ada')) keys.add(line.key);
    keys.add(passButton(kind, 15, false).key);
    keys.add(passButton(kind, 15, true).key);
  }
  for (const kind of ['commons', 'person'] as const) {
    keys.add(passConfirmBody(kind, 15, 'Ada').key);
    keys.add(passOpened(kind, 'Ada').key);
  }
  for (const k of Object.keys(load('en.json').pass as Tree)) keys.add(`pass.${k}`);
  for (const k of [
    'overhaul.commonsPrice', 'overhaul.commonsPriceIfNeeded', 'overhaul.confirmCommonsAction',
    'commons.speechWindowTitle', 'commons.speechWindowBody', 'commons.speechWindowBodyTo', 'commons.speechWindowOpen',
    'commonsForum.pass.title', 'commonsForum.pass.titleTo', 'commonsForum.pass.body', 'commonsForum.pass.bodyTo', 'commonsForum.pass.start',
    'commonsJobs.handshakeBody', 'commonsJobs.hireBurnConfirm', 'commons.vouchCostBody', 'commons.vouchBurnConfirm',
    'trustLayer.presenter.titleTalk', 'trustLayer.presenter.talkConfirmTitle',
    'help.faq.isProvianFreeA', 'uiErrors.mca5087f09e1b',
  ]) keys.add(k);
  return [...keys].sort();
}

describe('which pass the presenter opens', () => {
  it('names the Commons, one person, a hire and a vouch; a gate presentation is not a pass', () => {
    expect(presenterPassKind({ selfChallenge: true, actKind: null, audience: 'provian:commons' })).toBe('commons');
    expect(presenterPassKind({ selfChallenge: true, actKind: null, audience: ' ' })).toBe('commons');
    expect(presenterPassKind({ selfChallenge: true, actKind: null, audience: 'wallet_aw_1' })).toBe('person');
    expect(presenterPassKind({ selfChallenge: false, actKind: 'hire', audience: 'user_1' })).toBe('hire');
    expect(presenterPassKind({ selfChallenge: false, actKind: 'offer', audience: 'user_1' })).toBe('hire');
    expect(presenterPassKind({ selfChallenge: false, actKind: 'vouch', audience: 'user_1' })).toBe('vouch');
    // RED: a presentation to a gate or a requester keeps the presenter's own words
    expect(presenterPassKind({ selfChallenge: false, actKind: null, audience: 'gate:github' })).toBeNull();
  });

  it('the Commons explanation is the price, the board\'s line, destroyed, and free inside a relationship', () => {
    expect(passLede('commons', 15, '').map((l) => l.key)).toEqual(['pass.price', 'work.postCovers', 'pass.destroyed', 'pass.alwaysFree']);
    expect(passLede('person', 15, 'Ada').map((l) => l.key)).toEqual(['pass.price', 'pass.coversWith', 'pass.destroyed', 'pass.alwaysFree']);
    for (const kind of KINDS) expect(passLede(kind, 15, 'Ada').map((l) => l.key)).toContain('pass.destroyed');
  });
});

describe('pass words, in all 12 languages', () => {
  it('no pass screen says "burn" or "talking pass"', () => {
    expect(files).toHaveLength(12);
    const keys = passKeys();
    expect(keys.length).toBeGreaterThan(40);
    let checked = 0;
    for (const f of files) {
      const lang = f.replace('.json', '');
      const words = OLD_WORDS[lang];
      expect(words, lang).toBeDefined();
      const tree = load(f);
      for (const key of keys) {
        expect({ lang, key, hit: words.test(get(tree, key)) }).toEqual({ lang, key, hit: false });
        checked += 1;
      }
    }
    expect(checked).toBe(12 * keys.length);
  });

  it('wherever English says the board\'s line, every language says its own board line word for word', () => {
    const en = load('en.json');
    const line = get(en, 'work.postCovers');
    const keys = passKeys().filter((k) => get(en, k).includes(line));
    expect(keys.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const tree = load(f);
      const own = get(tree, 'work.postCovers');
      for (const key of keys) expect({ f, key, has: get(tree, key).includes(own) }).toEqual({ f, key, has: true });
    }
  });

  it('English says the PVT is destroyed, not paid, and that messages inside a relationship stay free', () => {
    const en = load('en.json');
    expect(get(en, 'pass.destroyed')).toBe('The PVT is destroyed, not paid to anyone.');
    expect(get(en, 'pass.alwaysFree')).toMatch(/already have a conversation or job with/);
    // the first-message sheet is shown before the relay says whether a pass is needed: it says it is free inside a relationship
    expect(get(en, 'overhaul.commonsPriceIfNeeded')).toMatch(/^Free if you already have a conversation or job with this person\. If not, /);
    for (const key of passKeys()) expect({ key, paid: /\bpaid to (?!anyone)|\bpay(s)? (?!to)/i.test(get(en, key)) && key !== 'help.faq.isProvianFreeA' }).toEqual({ key, paid: false });
  });

  it('RED: in every language, the first-message line says it is free inside a relationship', () => {
    const FREE: Record<string, RegExp> = {
      en: /^Free if/, es: /^Gratis si/, pt: /^Grátis se/, fr: /^Gratuit si/, ja: /無料/, zh: /免费/, ko: /무료/,
      hi: /मुफ़्त/, vi: /^Miễn phí/, tl: /^Libre/, sw: /^Bure/, id: /^Gratis jika/,
    };
    for (const f of files) {
      const lang = f.replace('.json', '');
      expect({ lang, free: FREE[lang].test(get(load(f), 'overhaul.commonsPriceIfNeeded')) }).toEqual({ lang, free: true });
      // the wording that stated the charge as certain does not pass
      const certain = JSON.parse(execFileSync('git', ['show', `f0d8a10f:src/i18n/locales/${f}`], { cwd: ROOT, encoding: 'utf8' })) as Tree;
      expect({ lang, caught: !FREE[lang].test(get(certain, 'overhaul.commonsPriceIfNeeded')) }).toEqual({ lang, caught: true });
    }
  });

  it('RED: the detector catches the old wording in every language', () => {
    for (const f of files) {
      const lang = f.replace('.json', '');
      // The last commit before this wording change.
      const old = JSON.parse(execFileSync('git', ['show', `a1377fb4:src/i18n/locales/${f}`], { cwd: ROOT, encoding: 'utf8' })) as Tree;
      expect({ lang, caught: OLD_WORDS[lang].test(get(old, 'commons.speechWindowBody')) }).toEqual({ lang, caught: true });
    }
  });
});

describe('the presenter screen uses these words', () => {
  const SCREEN = readFileSync(resolve(ROOT, 'src/screens/Presentment/HumanPresentmentScreen.tsx'), 'utf8');
  it('picks the pass words in every pass mode', () => {
    expect(SCREEN).toContain('const passKind = presenterPassKind({ selfChallenge, actKind: commonsAct?.kind ?? null, audience });');
    expect(SCREEN).toContain('passLede(passKind, fee,');
    expect(SCREEN).toContain('passButton(passKind, fee, savedBurn)');
    // the hire and vouch confirmation no longer borrows the Boost button
    expect(SCREEN).not.toContain("t('commons.featureBurn'");
    // the gate's "presenting burns" note is not shown on a pass
    expect(SCREEN).toContain("{passKind ? null : <Text style={styles.burnNote}>{t('trustLayer.presenter.burnCost', { fee })}</Text>}");
    // every other presenter string that says burn is behind a pass check
    // each use of a presenter string that says burn is the "else" of its own pass check: the exact
    // guarded expression is in the screen, and the string is used nowhere outside those expressions
    const GUARDED = [
      "notCompletedTitle = passKind ? t('pass.notCompletedTitle') : t('trustLayer.presenter.notCompletedTitle')",
      "passKind ? t('pass.reverted') : t('trustLayer.presenter.burnReverted')",
      "passKind ? t('pass.revoked') : t('trustLayer.presenter.burnRevoked')",
      "passKind ? t('pass.unusable') : unusableBurnMessage()",
      "passKind ? t('pass.usedTitle') : t('trustLayer.presenter.burnUsedTitle')",
      "passKind ? t('pass.usedBody', { fee }) : t('trustLayer.presenter.burnUsedBody', { fee })",
      "(passKind ? t('pass.stillFinalizing') : e.message)",
      "t(passKind ? 'pass.notCompletedSaved' : 'trustLayer.presenter.notCompletedSaved',",
      "passKind ? t('pass.savedTitle') : t('trustLayer.presenter.useSavedTitle')",
      "passBody ? t('pass.confirmBtn', { fee }) : t('trustLayer.presenter.confirmBurn', { fee })",
      "{passKind ? null : <Text style={styles.burnNote}>{t('trustLayer.presenter.burnCost', { fee })}</Text>}",
      "passKind ? t(savedBurn ? 'pass.feeLabelSaved' : 'pass.feeLabel') : savedBurn ? t('trustLayer.presenter.feeLabelSaved') : t('trustLayer.presenter.feeLabel')",
      "t(passKind ? 'pass.needAtLeast' : 'trustLayer.presenter.needAtLeast', { fee })",
      "passKind ? (stage === 'burning' ? t('pass.stageDestroying', { fee }) : t('pass.stageFinalizing')) : stage === 'burning' ? t('trustLayer.presenter.stageBurning', { fee }) : t('trustLayer.presenter.stageFinalizing', { fee })",
      "passKind ? t(passButton(passKind, fee, savedBurn).key, passButton(passKind, fee, savedBurn).params) : savedBurn ? t('trustLayer.presenter.btnPresentSaved') : t('trustLayer.presenter.btnPresent', { fee })",
    ];
    for (const fragment of GUARDED) expect({ fragment, present: SCREEN.split(fragment).length - 1 }).toEqual({ fragment, present: 1 });
    const burnKeys = ['notCompletedTitle', 'burnReverted', 'burnRevoked', 'burnUsedTitle', 'burnUsedBody', 'notCompletedSaved', 'useSavedTitle', 'confirmBurn', 'burnCost', 'feeLabelSaved', 'needAtLeast', 'stageBurning', 'stageFinalizing', 'btnPresentSaved', 'btnPresent'];
    const count = (text: string, key: string) => text.split(`'trustLayer.presenter.${key}'`).length - 1;
    for (const key of burnKeys) {
      const inGuards = GUARDED.reduce((n, fragment) => n + count(fragment, key), 0);
      expect({ key, inGuards: inGuards > 0, outside: count(SCREEN, key) - inGuards }).toEqual({ key, inGuards: true, outside: 0 });
    }
    // the burn helpers' own messages are reached only through those guards
    expect(SCREEN.split('unusableBurnMessage()').length - 1).toBe(1);
  });
});
