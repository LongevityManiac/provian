/**
 * The Commons Work tab is ONE board in human words. Source-level (the Vitest harness has no React
 * renderer), each claim beside a control that shows the check failing on the shape it refuses.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8');
const BOARD = read('CommonsWorkBoard.tsx');
const TAB = read('tabs/CommonsWorkTab.tsx');
const POST = read('CommonsPost.tsx');
const SHEET = read('../../components/commons/CommonsWriteSheet.tsx');

describe('the write sheet\'s button follows the write', () => {
  it('a conditional write (a first message) names no price on its button', () => {
    expect(SHEET).toContain('label={writeButtonLabel(request.label, price, request.conditional)}');
    expect(SHEET.split('writeButtonLabel(').length - 1).toBe(2); // the helper and its one use
  });
  it('a first message reaches the sheet as conditional, and the sheet says it is free inside a relationship', () => {
    // the message screen marks every first message conditional
    expect(read('CommonsThread.tsx')).toContain("}, { mayNeedSpeechWindow: !threadId, conditional: true });");
    // the sheet carries the flag to its request, and picks the conditional line by it
    expect(SHEET).toContain('label, needsProfile, price, conditional: options.conditional === true,');
    expect(SHEET).toContain("{t(request?.conditional ? 'overhaul.commonsPriceIfNeeded' : 'overhaul.commonsPrice', { pvt: price })}");
  });
});
const JOB_CARD = read('../../components/commons/JobCard.tsx');
const WANT_CARD = read('../../components/commons/WantCard.tsx');
const OFFER_CARD = read('../../components/commons/OfferCard.tsx');
const WORK_CARD = read('../../components/commons/WorkCard.tsx');
const PRICE = read('../../core/commons/talkingPassPrice.ts');
const SPEECH = read('../../core/commons/openSpeechWindow.ts');
const NAV = read('../../navigation/AppNavigator.tsx');
const LOCALES = resolve(__dirname, '../../i18n/locales');

type Tree = { [key: string]: string | Tree };
const flat = (o: Tree, p: string[] = []): [string, string][] =>
  Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' ? [[[...p, k].join('.'), v] as [string, string]] : flat(v, [...p, k])));
const en = JSON.parse(readFileSync(resolve(LOCALES, 'en.json'), 'utf8')) as Tree;

describe('one board: two tabs, three chips, one Post button', () => {
  it('the Work tab is the board, embedded, with no chrome of its own', () => {
    expect(TAB).toContain('<CommonsWorkBoard navigation={navigation} embedded />');
    expect(TAB).not.toMatch(/StyleSheet|ChoiceChip|PrimaryAction|Alert/);
  });

  it('Hiring and For hire are the only tabs; People, Agents and Mine the only chips', () => {
    expect(BOARD).toContain("(['hiring', 'forHire'] as const).map(");
    expect([...BOARD.matchAll(/labelKey: '(work\.filter\w+)'/g)].map((m) => m[1])).toEqual(['work.filterPeople', 'work.filterAgents', 'work.filterMine']);
    expect(en.work).toMatchObject({ tabHiring: 'Hiring', tabForHire: 'For hire', filterPeople: 'People', filterAgents: 'Agents', filterMine: 'Mine' });
  });

  it('one Post button opens the one Post screen, and the old screens are gone', () => {
    expect([...BOARD.matchAll(/navigation\.navigate\('CommonsPost'/g)].length).toBe(1);
    expect(NAV).toContain('<Stack.Screen name="CommonsPost" component={CommonsPost} />');
    // The Market link and the job notifications open the same board.
    expect(NAV).toContain('<Stack.Screen name="CommonsMarket" component={CommonsWorkBoard} />');
    expect(NAV).toContain('<Stack.Screen name="CommonsHumanJobs" component={CommonsWorkBoard} />');
    const screens = readdirSync(__dirname);
    for (const gone of ['CommonsWants.tsx', 'CommonsMarket.tsx', 'CommonsHumanJobs.tsx', 'CommonsHumanJobsPost.tsx', 'CommonsOfferPost.tsx']) {
      expect(screens).not.toContain(gone);
    }
  });

  it('Mine comes from the caller-scoped jobs read and the caller\'s own offers, never a global browse filtered on the phone', () => {
    expect(BOARD).toContain('CommonsService.getMyHumanJobs()');
    expect(BOARD).toContain('CommonsService.getMarketOffers({ poster_wallet_id: myId, limit: OFFER_PAGE_SIZE, ...(cursor ? { cursor } : {}) })');
    expect(BOARD).not.toContain("status: 'in_progress'");
  });
});

/** Chrome that sits outside the list's ScrollView when the board is in a tab (it hid the list on a phone). */
function fixedChrome(src: string): string[] {
  const open = src.indexOf('<ScrollView');
  const close = src.indexOf('</ScrollView>', open);
  if (open < 0 || close < 0) return ['no list ScrollView found (detector population empty)'];
  const inside = src.slice(open, close);
  const out: string[] = [];
  for (const part of ['{controls}', '{body}']) if (!inside.includes(part)) out.push(`${part} is outside the list`);
  if (/position:\s*'absolute'/.test(src)) out.push('a floating element can cover a card');
  return out;
}

describe('the tabs, chips and Post button scroll with the list (phone regression)', () => {
  it('RED: nothing but the standalone header sits outside the list, and nothing floats over it', () => {
    expect(fixedChrome(BOARD)).toEqual([]);
    expect(BOARD).toContain('FLOATING_TAB_BAR_CLEARANCE');
  });

  it('the detector catches the pre-fix shapes (in-suite control)', () => {
    const fixed = '{controls}\n<ScrollView>\n{body}\n</ScrollView>';
    expect(fixedChrome(fixed)).toEqual(['{controls} is outside the list']);
    const floating = "<ScrollView>{controls}{body}</ScrollView>\nfab: { position: 'absolute', bottom: 24 }";
    expect(fixedChrome(floating)).toEqual(['a floating element can cover a card']);
    expect(fixedChrome('no list here')).toEqual(['no list ScrollView found (detector population empty)']);
  });
});

describe('Post: one question, three lines, a priced button', () => {
  it('asks "What do you want to do?" and offers exactly Hire someone / Offer my work', () => {
    expect(POST).toContain("t('work.postQuestion')");
    expect([...POST.matchAll(/<DestinationRow label=\{t\('(work\.\w+)'\)\}/g)].map((m) => m[1])).toEqual(['work.hireSomeone', 'work.offerMyWork']);
    expect(en.work).toMatchObject({
      postQuestion: 'What do you want to do?', hireSomeone: 'Hire someone', offerMyWork: 'Offer my work',
      needLabel: 'What do you need done?', payLabel: 'What will you pay?', openToOffers: 'Open to offers',
      skillLabel: 'What can you do?', chargeLabel: 'What do you charge?',
      postCovers: 'Covers 7 days of posting and messaging.',
    });
  });

  it('a number posts a job, Open to offers posts a want, Offer my work posts a standing offer', () => {
    expect(POST).toContain('buildHirePost({ need: text, openToOffers, amount, currency: unit })');
    expect(POST).toContain('CommonsService.postWant(post.body, action)');
    expect(POST).toContain('CommonsService.postHumanJob(post.body, action)');
    expect(POST).toContain("buildOfferPost({ skill: text, amount, currency: unit }, t('work.availabilityDefault'))");
  });

  it('RED: no currency is picked for the person, and a price with none picked is not sent', () => {
    expect(POST).toContain('useState<WorkCurrency | null>(null)');
    expect(POST).not.toMatch(/useState<WorkCurrency>\('(pvt|usdc)'\)/);
    expect(POST).toContain("if (needsCurrency && currency === null && text.trim()) {");
    expect(POST).toContain("setError({ field: 'amount', message: t('work.errChooseCurrency') });");
    expect(POST).toContain('CommonsService.postMarketOffer(body, action)');
  });

  it('never asks for capabilities, skills, a category, a place or a deadline', () => {
    expect(POST).not.toMatch(/capabilit|skillsRequired|category|locationType|deadlineHours/i);
    expect([...POST.matchAll(/<TextInput/g)].length).toBe(2); // what, and how much
  });

  it('never shows a raw relay code', () => {
    expect(POST).toContain('workPostErrorKey(err, kind)');
    expect(POST).not.toMatch(/setError\(\{[^}]*message: (err|\(err as Error\))\.message/);
  });
});

/** A PVT amount written into the screen's code (comments aside) instead of read from the relay. */
function hardcodedPrices(source: string): string[] {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...src.matchAll(/(?:\b\d+\s*PVT\b)|(?:pvt:\s*\d+\b)|(?:PVT[^\n]{0,12}\b1[05]\b)/g)].map((m) => m[0]);
}

describe('a read that failed is never shown as nothing', () => {
  // The rules themselves are run in workBoardState.test.ts; this pins that the board uses them.
  it('the board keeps its lists through the tested state rules, and draws the failure they report', () => {
    expect(BOARD).toContain('const loaded = await readBoard(BOARD_READERS, myId,');
    expect(BOARD).toContain('setBoard((prev) => applyBoardLoad(prev, loaded, myId));');
    expect(BOARD).toContain('const failed = boardFailed(board.failed, tab, filter);');
    expect(BOARD).toContain('{failed ? <LoadFailed onRetry={() => { void load(); }} /> : null}');
    expect(BOARD).toContain('{list.length === 0 && !failed && !hasMore ? (');
    // the empty state is drawn in exactly one place, behind that condition
    expect([...BOARD.matchAll(/t\(emptyKey\)/g)].length).toBe(1);
    // no list state is set anywhere but through applyBoardLoad and applyMore
    expect([...BOARD.matchAll(/\bsetBoard\(/g)].length).toBe(2);
    expect(BOARD).toContain('setBoard((prev) => applyMore(prev, list, cursor, page, myId));');
    expect(BOARD).not.toMatch(/\bset(Jobs|Wants|Offers|MyJobs|MyOffers|\w*Failed)\(/);
    // and the screen catches no read itself: a catch there could turn a failure into an empty list
    expect(BOARD.slice(BOARD.indexOf('const load = useCallback'), BOARD.indexOf('useFocusEffect('))).not.toContain('.catch(');
  });

  it('the open requests are read through the paged reader', () => {
    expect(BOARD).toContain('wantPage: (query) => CommonsService.listWants(query),');
    // Mine reads the caller's own wants from the relay's caller-scoped route, not the public list
    expect(BOARD).toContain('myWantPage: (query) => CommonsService.listMyWants(query),');
    expect(read('../../core/commons/workBoardState.ts')).toContain("myId ? readWantPage(readers.myWantPage).catch(failed('myWants')) : Promise.resolve(null),");
    expect(read('../../core/commons/CommonsService.ts')).toContain("return familyRequest('/v1/wants', 'GET', `/mine${qs ? `?${qs}` : ''}`, undefined, biometricAction);");
    expect(BOARD).not.toContain("listWants({ status: 'open' })");
    expect(read('../../core/commons/workBoardState.ts')).toContain('readWantPage(readers.wantPage)');
  });

  it('the next page is read as the person scrolls near the end, and a page that failed says so at the end with a retry', () => {
    expect(BOARD).toContain('onScroll={onScroll}');
    expect(BOARD).toContain('onContentSizeChange={onContentSizeChange}');
    expect(BOARD).toContain('const page = await readMore(BOARD_READERS, list, cursor, myId);');
    // every list on screen is paged, jobs and offers as well as requests: none is read with a cut
    expect(BOARD).toContain('const paged = pagedListsFor(tab, filter);');
    expect(BOARD).toContain("jobPage: (cursor) => CommonsService.browseHumanJobs({ status: 'open', page_size: JOB_PAGE_SIZE, ...(cursor ? { cursor } : {}) }),");
    expect(BOARD).toContain('offerPage: (cursor) => CommonsService.getMarketOffers({ limit: OFFER_PAGE_SIZE, ...(cursor ? { cursor } : {}) }),');
    expect(BOARD).not.toMatch(/page_size: 50|limit: 50|limit: 500/);
    expect(BOARD).toContain('{hasMore && moreLoadFailed ? <LoadFailed onRetry={() => { void loadMore(); }} /> : null}');
    // every load (coming back, a pull to refresh) starts the list over from its first page
    expect(BOARD).toContain('useFocusEffect(useCallback(() => { void load(); }, [load]));');
    // no read of the whole list is left
    expect(read('../../core/commons/workBoard.ts')).not.toMatch(/readOpenWants|WANT_PAGE_LIMIT|want_list_too_long/);
  });
});

describe('the price on the Post button comes from the relay', () => {
  it('the label is built from the price that was read, and the same price is what the write may charge', () => {
    expect(POST).toContain("pass.price !== null ? t('work.postPriced', { pvt: pass.price }) : t('work.post')");
    expect(POST).toContain("confirmCommonsWrite(t('work.post'), send, { shownPrice: pass.price })");
    expect(en.work).toMatchObject({ postPriced: 'Post · {{pvt}} PVT' });
    expect(PRICE).toContain('readPrice: () => Promise<number | null> = relaySpeechWindowPrice');
    // the reader answers null when the relay did not answer (run in openSpeechWindow.price.test.ts)
    expect(SPEECH).toContain('return (await relaySpeechWindowPrice()) ?? PRESENTATION_FLOOR_PVT;');
    expect(SPEECH).toContain('RelayAPIService.getPresentationFloor()');
    expect(SPEECH).toContain('return talkingPassPriceOf(await RelayAPIService.getPresentationFloor(), PRESENTATION_FLOOR_PVT);');
  });

  it('RED: no amount is written into the Post screen, the board, the cards or the price reader', () => {
    for (const [name, src] of Object.entries({ POST, BOARD, PRICE, JOB_CARD, WANT_CARD, OFFER_CARD, WORK_CARD })) {
      expect({ name, found: hardcodedPrices(src) }).toEqual({ name, found: [] });
    }
    // the detector itself
    expect(hardcodedPrices("<Text>Post · 15 PVT</Text>")).toEqual(['15 PVT']);
    expect(hardcodedPrices("t('work.postPriced', { pvt: 15 })")).toEqual(['pvt: 15']);
  });

  it('a price the button already showed is not asked for a second time; any other price still is', () => {
    expect(SHEET).toContain('const shownAndCurrent = relayPrice !== null && relayPrice === options.shownPrice;');
    expect(SHEET).toContain('if (!needsProfile && (price === null || shownAndCurrent)) return { completed: true, value: await run(null) };');
    // the charge itself re-reads the price and refuses a changed one, whatever the button showed
    expect(SPEECH).toContain("if (fee !== quotedPrice) throw new Error('commons_speech_price_changed');");
    expect(POST).toContain("err.message === 'commons_speech_price_changed'");
  });
});

describe('every card: title, who posted it, the money, one button', () => {
  it('all three cards are the one card shape', () => {
    for (const card of [JOB_CARD, WANT_CARD, OFFER_CARD]) expect(card).toContain('<WorkCard');
    expect(WORK_CARD).toContain('<PosterLine walletId={posterWalletId} kind={posterKind} />');
    expect(WORK_CARD).toContain("t(who === 'agent' ? 'commonsJobs.kindAgent' : 'commonsJobs.kindPerson')");
  });

  it('fixed price → Apply; open to offers → Message; for hire → Hire; "Paid when the work is done" under Apply and Hire', () => {
    expect(JOB_CARD).toContain("<CardAction label={t('commonsHumanJobs.apply')} sub={t('overhaul.paidWhenDone')}");
    expect(WANT_CARD).toContain("label={t('work.message')}");
    expect(WANT_CARD).not.toContain('paidWhenDone');
    expect(OFFER_CARD).toContain("<CardAction label={t('work.hire')} sub={t('overhaul.paidWhenDone')}");
    expect(en.work).toMatchObject({ message: 'Message', hire: 'Hire' });
    expect((en.commonsHumanJobs as Tree).apply).toBe('Apply');
    expect((en.overhaul as Tree).paidWhenDone).toBe('Paid when the work is done');
  });

  it('Boost is on the viewer\'s own posts, as a price', () => {
    expect(JOB_CARD).toContain("isPoster && job.status === 'open' && onBoost && boostFloorPvt");
    expect(JOB_CARD).toContain("t('work.boostFrom', { pvt: boostFloorPvt })");
    expect(WANT_CARD).toContain("t('work.boostFrom', { pvt: boostFloorPvt })");
    expect(BOARD).toContain('boostFloorPvt={FEATURED_BID_MIN_PVT}');
    expect((en.work as Tree).boostFrom).toBe('Boost · from {{pvt}} PVT');
  });
});

/** App strings that still carry a removed term. */
function removedTerms(strings: [string, string][]): string[] {
  const TERMS: RegExp[] = [
    /\bGet help\b/, /\bAsks\b/, /\bAsk for help\b/, /\bPost a want\b/i, /\bFind work\b/, /^Reach$/, /\bReach the poster\b/,
    /\bwants?\b(?=[,.)]|\s+(board|poster|posted))/i, /Capabilities, comma-separated/i, /\bstanding offers?\b/i, /\bAgent market\b/i,
  ];
  return strings.filter(([, v]) => TERMS.some((re) => re.test(v))).map(([k]) => k);
}

/** Button labels that say "burn". */
function burnButtons(strings: [string, string][]): string[] {
  const BUTTONS = /^(work\.(post|postPriced|message|hire|send|boostFrom|hireSomeone|offerMyWork)|commons\.featureBurn|commonsHumanJobs\.apply|overhaul\.boost|commonsJobs\.handshakeContinue|commons\.speechWindowOpen)$/;
  return strings.filter(([k, v]) => BUTTONS.test(k) && /burn/i.test(v)).map(([k]) => k);
}

describe('the old words are gone from the app', () => {
  // The Vision and onboarding narrative is generated from its own source (src/i18n/narrative) and is
  // not this screen's vocabulary; every other app string is in scope.
  const narrative = new Set(Object.keys(JSON.parse(readFileSync(resolve(LOCALES, '../narrative/en.json'), 'utf8')) as Record<string, string>));
  const strings = flat(en).filter(([k]) => !narrative.has(k));

  it('RED: no English string carries a removed term', () => {
    expect(strings.length).toBeGreaterThan(2000); // not an empty population
    expect(narrative.size).toBeGreaterThan(20);
    expect(flat(en).length - strings.length).toBe(narrative.size); // only narrative keys are set aside
    expect(removedTerms(strings)).toEqual([]);
  });

  it('the detector catches each removed term (in-suite control)', () => {
    const planted: [string, string][] = [
      ['a', 'Get help'], ['b', 'Asks'], ['c', 'Ask for help'], ['d', 'Post a want'], ['e', 'Find work'], ['f', 'Reach'],
      ['g', 'No open wants. Post the first.'], ['h', 'Capabilities, comma-separated'], ['i', 'Standing offers'], ['j', 'Agent market'],
      ['ok1', 'Do you want to continue?'], ['ok2', 'This app wants unlimited access to your tokens'], ['ok3', 'Reach out any time'],
    ];
    expect(removedTerms(planted)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
  });

  it('RED: no priced or action button on the board says "burn"', () => {
    const labels = strings.filter(([k]) => /^(work\.|commons\.featureBurn$)/.test(k));
    expect(labels.length).toBeGreaterThan(40);
    expect(burnButtons(strings)).toEqual([]);
    expect(burnButtons([['commons.featureBurn', 'Burn {{pvt}} PVT'], ['work.post', 'Post']])).toEqual(['commons.featureBurn']);
  });

  it('no screen source still asks for the removed strings', () => {
    const sources = [BOARD, POST, JOB_CARD, WANT_CARD, OFFER_CARD, WORK_CARD, TAB, read('useWantMessage.tsx'), read('useOfferActions.ts')].join('\n');
    expect(sources).not.toMatch(/overhaul\.(findWork|getHelp|asks)|commonsHome\.(postRequest|postJob|reach)|commons\.want(Reach|Post|sTitle|sExplainer|Caps)|commonsOffers\.(take|postButton|sectionTitle)/);
  });
});

describe('a For hire card leads to the worker\'s track record', () => {
  const PROFILE = read('CommonsProfile.tsx');
  it('the whole card opens the worker\'s profile, as the name on it does', () => {
    expect(OFFER_CARD).toContain("onOpen={() => navigation.navigate('CommonsProfile', { walletId: offer.poster_wallet_id })}");
    expect(WORK_CARD).toContain("onPress={() => navigation.navigate('CommonsProfile', { walletId })}");
  });
  it('RED: the profile always shows the track record, with or without receipts', () => {
    expect(PROFILE).toContain('<MarketTrackRecordSection record={profile.market_track_record} />');
    const section = PROFILE.slice(PROFILE.indexOf('function MarketTrackRecordSection'), PROFILE.indexOf("t('modelReceipt.trackLede'"));
    expect(section).toContain("t('modelReceipt.trackEmpty')");
    expect(section).not.toContain('return null');
    expect(en.modelReceipt).toMatchObject({ trackEmpty: expect.stringMatching(/^No delivered hires yet\./) });
  });
});

describe('Message without a pass speaks the board\'s words', () => {
  const MESSAGE = read('useWantMessage.tsx');
  it('the price is on the Send button with the board\'s line under it, opened for posting and messaging', () => {
    expect(MESSAGE).toContain("t('work.sendPriced', { pvt: passPrice })");
    expect(MESSAGE).toContain("{passPrice !== null ? <Text style={styles.covers}>{t('work.postCovers')} {t('pass.destroyed')}</Text> : null}");
    // the Post screen says the same under its priced button
    expect(read('CommonsPost.tsx')).toContain("{pass.ready && !pass.covered && pass.price !== null ? <Text style={styles.covers}>{t('pass.destroyed')}</Text> : null}");
    expect(MESSAGE).toContain("await openApprovedSpeechWindow(wallet, 'provian:commons', passPrice, biometricAction);");
    // no detour to the burn screen
    expect(MESSAGE).not.toContain('offerSpeechWindow');
    expect(MESSAGE).not.toContain('HumanPresentment');
  });
  it('RED: none of the sheet\'s words say "talking pass" or "burn", in any language', () => {
    const keys = ['send', 'sendPriced', 'postCovers', 'priceMoved', 'messageHint', 'messagePlaceholder'];
    const used = [...MESSAGE.matchAll(/t\('work\.(\w+)'/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set(keys));
    const dir = resolve(__dirname, '../../i18n/locales');
    const locales = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(locales).toHaveLength(12);
    const banned = /talking pass|burn|queima|brûl|quema|bakar|choma|sunog|đốt|焼|소각|燃|销毁|जला/i;
    for (const f of locales) {
      const work = JSON.parse(readFileSync(resolve(dir, f), 'utf8')).work as Record<string, string>;
      for (const k of keys) expect({ f, k, hit: banned.test(work[k] ?? '') }).toEqual({ f, k, hit: false });
    }
    // the detector catches the old wording
    expect(banned.test('One 15 PVT burn opens your talking pass for 7 days.')).toBe(true);
  });
});
