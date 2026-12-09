/**
 * Chat-witness live check: for each provider in the app's chat screen, open its live mobile page in
 * Chrome (signed in, as an iPhone), run the app's own capture code against it (session.ts), make one
 * typed exchange and, where the provider's page has voice, one voice exchange, and count the records
 * each makes. Exactly one is right.
 *
 *   node live-check.mjs --profile <chrome profile dir> --out <result.json>
 *        [--providers claude,chatgpt] [--modes typed,voice] [--headful] [--voice-wav <file>]
 *        [--break-markers <provider>]   (self-test: that provider's markers match nothing)
 *        [--allow-signed-out]           (development: run on a signed-out page)
 *        [--audible]                    (development: let the pages' sound reach the speakers)
 *
 * Verdicts: ok (one record), no_record, extra_records, unmatched (the markers matched nothing on the
 * page), same_turn (the markers matched but a second reply was no new turn), signed_out, unreachable,
 * harness_error. The typed exchange asks two short questions in one chat: one chat is one record, and
 * the second reply must still be read as a new turn (a marker that matches one element for the whole
 * conversation reads every reply as the same turn).
 *
 * A check that fails is run once more after every provider's first pass, minutes later, and the
 * second result is the one reported: a provider's page that loads slowly or a voice mode that does
 * not answer once is not a break. Signed out is not rechecked; it does not clear by itself.
 */
import fs from 'node:fs';
import { launchChrome, openPage, type Page } from './cdp';
import { ChatCaptureSession, type SessionLog } from './session';
import { getProvider, initialUrlFor } from '../../src/core/capture/ProviderCatalog';
import { PROVIDER_CATALOG } from '../../src/core/capture/catalog';
import { TURN_MARKERS, AUTH_FIELD_SELECTOR, SIGNED_OUT_HINT_SELECTOR } from '../../src/core/capture/turnMarkers';
import type { SupportedProvider } from '../../src/core/capture/injectedScript';
import { PROVIDER_ACTIONS, type ProviderActions } from './providers';

export type Verdict = 'ok' | 'no_record' | 'extra_records' | 'unmatched' | 'same_turn' | 'signed_out' | 'unreachable' | 'harness_error';
export interface Check { verdict: Verdict; records: number; detail?: string }
export interface ProviderResult { provider: string; checked_at_ms: number; typed: Check; voice: Check | null }

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const ALL: SupportedProvider[] = ['claude', 'chatgpt', 'gemini', 'perplexity', 'grok', 'venice'];
/** A chat becomes a session after the machine's candidate window: a person's chat lasts at least this. */
const MIN_CHAT_MS = 40_000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function arg(name: string): string | null { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] ?? '' : null; }

async function preparePage(page: Page, session: ChatCaptureSession): Promise<void> {
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setUserAgentOverride', { userAgent: IPHONE_UA, platform: 'iPhone' });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.send('Runtime.addBinding', { name: '__pvPost' });
  // The WebView's bridge: the watcher posts to window.ReactNativeWebView.
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.ReactNativeWebView = { postMessage: function (s) { try { window.__pvPost(String(s)); } catch (e) {} } };' });
  // Like the app's WebView, only the top document's moves count: an embedded frame's are its own.
  let mainFrameId: string | null = (await page.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree')).frameTree.frame.id;
  page.on((e) => {
    if (e.method === 'Runtime.bindingCalled' && e.params.name === '__pvPost') session.onPageMessage(String(e.params.payload));
    else if (e.method === 'Page.frameNavigated') {
      const f = e.params.frame as { id: string; parentId?: string; url: string };
      if (!f.parentId) { mainFrameId = f.id; session.onNavigation(f.url); }
    } else if (e.method === 'Page.navigatedWithinDocument' && e.params.frameId === mainFrameId) session.onNavigation(String(e.params.url));
    else if (e.method === 'Page.loadEventFired') void page.evaluate(session.injectedScript()).catch(() => undefined);
  });
}

/** The center of the first visible element matching any selector, or null. */
async function find(page: Page, selectors: readonly string[]): Promise<{ x: number; y: number; sel: string } | null> {
  return page.evaluate(`(() => { const sels = ${JSON.stringify(selectors)};
    for (const s of sels) { let els = []; try { els = [...document.querySelectorAll(s)]; } catch (e) { continue; }
      for (const el of els) { const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
        if (r.width > 4 && r.height > 4 && st.visibility !== 'hidden' && st.display !== 'none' && !el.disabled) return { x: r.left + r.width / 2, y: r.top + r.height / 2, sel: s }; } }
    return null; })()`);
}

/**
 * A finger tap. With touch emulation on, the page makes its own click from the touch, as a phone
 * does; a mouse click on top would be a second tap (on a send button that turns into the
 * microphone once the message is sent, it starts recording).
 */
async function tap(page: Page, at: { x: number; y: number }): Promise<void> {
  await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
  await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function waitFor<T>(fn: () => Promise<T | null>, ms: number, every = 500): Promise<T | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn().catch(() => null); if (v) return v; await sleep(every); }
  return null;
}

/** Wait until the page has added a turn since `before` and then gone quiet (the reply finished). */
async function waitForReply(page: Page, log: SessionLog, before: number, actions: ProviderActions): Promise<boolean> {
  const got = await waitFor(async () => (log.turnsAdded > before ? true : null), 90_000);
  // A reply streams for a while after its turn appears; wait for the provider to stop.
  await waitFor(async () => ((await find(page, actions.busy)) ? null : true), 90_000, 1_000);
  await sleep(4_000);
  return got === true;
}

async function signedOut(page: Page, actions: ProviderActions): Promise<boolean> {
  return page.evaluate(`(() => { try { const sel = ${JSON.stringify([SIGNED_OUT_HINT_SELECTOR, AUTH_FIELD_SELECTOR, ...actions.signedOut].join(', '))};
    return [...document.querySelectorAll(sel)].some(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      || ${JSON.stringify(actions.signInPath)} !== '' && new RegExp(${JSON.stringify(actions.signInPath || '^$')}).test(location.pathname); } catch (e) { return false; } })()`);
}

/** The provider refusing to answer for now (a usage limit on the account), not a capture fault. */
const PROVIDER_LIMIT = /daily limit reached|usage limit|reached (your|the) (daily |message )?limit|limit reached|too many requests|try again (later|tomorrow)/i;

async function providerLimited(page: Page): Promise<string | null> {
  const text = await page.evaluate<string>('String(document.body ? document.body.innerText : "")').catch(() => '');
  const m = PROVIDER_LIMIT.exec(text);
  return m ? m[0] : null;
}

function verdictOf(log: SessionLog, opts: { replies: number[]; expectSecondTurn: boolean; limited: string | null }): Check {
  // A typed chat is counted from the keyboard even when the markers see nothing, so a record alone
  // proves nothing about the markers. The markers must see every reply as a new turn: that is all a
  // voice chat has to be counted by.
  const counts = JSON.stringify(log.markerVerdicts.at(-1)?.counts ?? []);
  const sawNoTurn = opts.replies.every(n => n === 0);
  // A reply missing because the provider is refusing the account for now: say so, not that the
  // markers broke.
  if (opts.limited && opts.replies.some(n => n === 0)) return { verdict: 'unreachable', records: log.records, detail: `the provider is not answering: "${opts.limited}"` };
  const markersUnmatched = log.markerVerdicts.length > 0 && !log.markerVerdicts.some(v => v.matched);
  if (markersUnmatched || sawNoTurn) return { verdict: 'unmatched', records: log.records, detail: `the markers saw no new turn (counts ${counts})` };
  if (opts.expectSecondTurn && opts.replies[1] === 0) return { verdict: 'same_turn', records: log.records, detail: 'the second reply was no new turn' };
  if (log.records === 1) return { verdict: 'ok', records: 1 };
  if (log.records > 1) return { verdict: 'extra_records', records: log.records };
  return { verdict: 'no_record', records: 0, detail: `turns ${log.turnsAdded}, keyboard ${log.keyboardInputs}` };
}

async function runMode(port: number, provider: SupportedProvider, mode: 'typed' | 'voice', actions: ProviderActions): Promise<Check> {
  const entry = getProvider(provider, PROVIDER_CATALOG);
  if (!entry) return { verdict: 'harness_error', records: 0, detail: 'not in the catalog' };
  const startUrl = initialUrlFor(entry);
  const session = new ChatCaptureSession(provider, startUrl);
  const page = await openPage(port);
  try {
    await preparePage(page, session);
    session.start();
    await page.send('Page.navigate', { url: startUrl });
    const composer = await waitFor(() => find(page, actions.composer), 30_000);
    if (arg('allow-signed-out') === null && await signedOut(page, actions)) return { verdict: 'signed_out', records: 0 };
    if (!composer) return { verdict: 'unreachable', records: 0, detail: 'no composer on the page' };
    const startedAt = Date.now();
    const replies: number[] = [];
    if (mode === 'typed') {
      for (const question of ['What is the capital of France? Answer in one word.', 'And of Spain? One word.']) {
        const at = await find(page, actions.composer);
        if (!at) return { verdict: 'unreachable', records: 0, detail: 'the composer went away' };
        if (process.env.CHAT_WITNESS_TRACE) process.stderr.write(`  tap composer ${at.sel} @${Math.round(at.x)},${Math.round(at.y)}\n`);
        await tap(page, at);
        session.onKeyboardShown();
        await page.send('Input.insertText', { text: question });
        await sleep(600);
        // A send button often appears only once there is text to send.
        const send = await waitFor(() => find(page, actions.send), 4_000, 250);
        if (process.env.CHAT_WITNESS_TRACE) process.stderr.write(`  send ${send ? `${send.sel} @${Math.round(send.x)},${Math.round(send.y)}` : 'Enter'}\n`);
        if (send) await tap(page, send); else await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        const before = session.log.turnsAdded;
        await waitForReply(page, session.log, before, actions);
        replies.push(session.log.turnsAdded - before);
      }
    } else {
      const voice = await waitFor(() => find(page, actions.voiceStart), 10_000);
      if (!voice) return { verdict: 'harness_error', records: 0, detail: 'no voice control on the page' };
      await tap(page, voice);
      // The fake microphone plays the spoken question; the provider answers aloud and writes the turns.
      for (const s of actions.voiceConfirm) { const c = await waitFor(() => find(page, [s]), 4_000); if (c) await tap(page, c); }
      await sleep(actions.voiceListenMs);
      const end = await find(page, actions.voiceEnd);
      if (end) await tap(page, end);
      await sleep(8_000);
      replies.push(session.log.turnsAdded);
    }
    const left = MIN_CHAT_MS - (Date.now() - startedAt);
    if (left > 0) await sleep(left);
    const limited = replies.some(n => n === 0) ? await providerLimited(page) : null;
    const log = await session.shutdown();
    return verdictOf(log, { replies, expectSecondTurn: mode === 'typed', limited });
  } catch (err) {
    await session.shutdown().catch(() => undefined);
    return { verdict: 'harness_error', records: 0, detail: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160) };
  } finally {
    page.close();
  }
}

/** A failed check worth a second try: anything but a pass, or a canary profile that is signed out. */
export function needsRecheck(c: Check): boolean {
  return c.verdict !== 'ok' && c.verdict !== 'signed_out';
}

async function main(): Promise<void> {
  const profile = arg('profile');
  const out = arg('out');
  if (!profile || !out) throw new Error('usage: live-check --profile <dir> --out <file>');
  const providers = (arg('providers')?.split(',') ?? ALL) as SupportedProvider[];
  const modes = (arg('modes')?.split(',') ?? ['typed', 'voice']) as Array<'typed' | 'voice'>;
  const broken = arg('break-markers');
  if (broken) {
    if (!ALL.includes(broken as SupportedProvider)) throw new Error(`--break-markers: unknown provider ${broken}`);
    // Self-test: this provider's markers match nothing, as after a page change the app has not caught up with.
    Object.assign(TURN_MARKERS[broken as SupportedProvider], { candidates: [{ sel: '[data-provian-self-test-never-matches]', key: null }] });
  }
  const browser = await launchChrome({ profile, headless: arg('headful') === null, fakeAudioWav: arg('voice-wav') ?? undefined, audible: arg('audible') !== null });
  const results: ProviderResult[] = [];
  const line = (r: ProviderResult, pass: string) => process.stderr.write(`${r.provider}${pass}: typed ${r.typed.verdict}/${r.typed.records}${r.voice ? `, voice ${r.voice.verdict}/${r.voice.records}` : ''}\n`);
  try {
    for (const p of providers) {
      const actions = PROVIDER_ACTIONS[p];
      const typed = modes.includes('typed') ? await runMode(browser.port, p, 'typed', actions) : { verdict: 'harness_error' as const, records: 0, detail: 'not run' };
      const voice = !actions.hasVoice ? null : modes.includes('voice') ? await runMode(browser.port, p, 'voice', actions) : null;
      results.push({ provider: p, checked_at_ms: Date.now(), typed, voice });
      line(results.at(-1)!, '');
    }
    // The second pass: each failed check once more; its result stands.
    for (const r of results) {
      const p = r.provider as SupportedProvider;
      const typed = modes.includes('typed') && needsRecheck(r.typed) ? await runMode(browser.port, p, 'typed', PROVIDER_ACTIONS[p]) : null;
      const voice = r.voice && needsRecheck(r.voice) ? await runMode(browser.port, p, 'voice', PROVIDER_ACTIONS[p]) : null;
      if (!typed && !voice) continue;
      if (typed) r.typed = typed;
      if (voice) r.voice = voice;
      r.checked_at_ms = Date.now();
      line(r, ' (recheck)');
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(out, JSON.stringify({ finished_at_ms: Date.now(), results }, null, 2));
}

// Exit once the result is written: a page socket or child handle left open would otherwise keep the
// process alive until the canary's one-hour timeout, which then reports the whole run as failed.
main().then(() => process.exit(0), (err) => { process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`); process.exit(1); });
