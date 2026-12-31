/** The rules a site writes for an agent by name, and the proof that a disallowed page is never asked for. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateRequesterKey, signChallengeEnvelope } from './challenge';
import { createSignedFetch, verifySignedRequest } from './http-signature';
import { generateRequestKey, loadOrCreateRequestKey } from './request-key';
import { disallowedBy, robotsRulesFor } from './robots';
import { agentNameFor, agentNameOf } from './web-bot-auth';

const NAME = 'Provian-Atlas';
const blocked = (robots: string, target: string): string | null => disallowedBy(robotsRulesFor(robots, NAME), target)?.path ?? null;

describe('which rules name this agent', () => {
  it.each([
    ['the two lines on his page', 'User-agent: Provian-Atlas\nDisallow: /', '/x', '/'],
    ['any letter case, spacing and comments', '\uFEFFUSER-AGENT :provian-atlas # him\r\n  disallow:/x   # here\r\n', '/x/y', '/x'],
    ['a version after the name', 'User-agent: Provian-Atlas/1.0\nDisallow: /x', '/x', '/x'],
    ['one group for several bots', 'User-agent: Other\nUser-agent: Provian-Atlas\nUser-agent: Third\nDisallow: /x', '/x', '/x'],
    ['a second group for the same name', 'User-agent: Provian-Atlas\nDisallow: /a\n\nUser-agent: *\nAllow: /\n\nUser-agent: Provian-Atlas\nDisallow: /x', '/x', '/x'],
    ['a sitemap line inside a group', 'User-agent: Provian-Atlas\nSitemap: https://a.test/s.xml\nDisallow: /x', '/x', '/x'],
    ['rules for every bot do not apply', 'User-agent: *\nDisallow: /', '/x', null],
    ['rules for every bot do not apply beside his own', 'User-agent: *\nDisallow: /\n\nUser-agent: Provian-Atlas\nDisallow: /y', '/x', null],
    ['another bot\'s rules do not apply', 'User-agent: Provian-Atlas-2\nDisallow: /\n\nUser-agent: Provian\nDisallow: /', '/x', null],
    ['a rule before any name applies to nobody', 'Disallow: /\nUser-agent: Provian-Atlas\nDisallow:', '/x', null],
    ['no robots.txt text', '', '/x', null],
    ['a web page in its place', '<!doctype html><p>User-agent: Provian-Atlas</p>', '/x', null],
  ])('%s', (_, robots, target, rule) => { expect(blocked(robots, target)).toBe(rule); });
});

describe('which pages a rule covers', () => {
  const named = (...lines: string[]) => ['User-agent: Provian-Atlas', ...lines].join('\n');
  it.each([
    ['the longest match wins', named('Disallow: /shop', 'Allow: /shop/open'), '/shop/open/1', null],
    ['whatever the order', named('Allow: /shop/open', 'Disallow: /shop'), '/shop/x', '/shop'],
    ['allow wins a tie', named('Disallow: /x', 'Allow: /x'), '/x', null],
    ['a star is any run', named('Disallow: /*/private/*.pdf'), '/a/b/private/c/d.pdf?x=1', '/*/private/*.pdf'],
    ['a final dollar is the end', named('Disallow: /*.pdf$'), '/a.pdf?x=1', null],
    ['a final dollar matches the end', named('Disallow: /*.pdf$'), '/a.pdf.pdf', '/*.pdf$'],
    ['the end is not counted twice', named('Disallow: /ab*b$'), '/ab', null],
    ['an exact path', named('Disallow: /x$'), '/xy', null],
    ['the query is part of the page', named('Disallow: /s?q='), '/s?q=1', '/s?q='],
    ['one spelling per octet', named('Disallow: /%7eme/%e2%82%ac'), '/~me/%E2%82%AC', '/%7eme/%e2%82%ac'],
    ['letters outside ASCII', named('Disallow: /€'), '/%E2%82%AC/1', '/€'],
    ['an address inside the query', named('Disallow: /r?u=https%3A%2F%2Fa.com'), '/r?u=https://a.com', '/r?u=https%3A%2F%2Fa.com'],
    ['a star written as a character', named('Disallow: /file-%2A.html'), '/file-*.html', '/file-%2A.html'],
    ['a star written as a character is not any run', named('Disallow: /file-%2A.html'), '/file-1.html', null],
    ['a dollar written as a character', named('Disallow: /a%24'), '/a$b', '/a%24'],
    ['characters the browser encodes', named('Disallow: /{id}'), '/%7Bid%7D', '/{id}'],
    ['either side encoded', named('Disallow: /@me(1)'), '/%40me%281%29', '/@me(1)'],
    ['a longer spelling is not a longer rule', named('Disallow: /%61%62', 'Allow: /abc'), '/abcd', null],
    ['robots.txt itself is always open', named('Disallow: /'), '/robots.txt', null],
  ])('%s', (_, robots, target, rule) => { expect(blocked(robots, target)).toBe(rule); });

  it('RED: no line can keep it busy', () => {
    const start = Date.now();
    expect(blocked(`User-agent: *\nDisallow: /${' '.repeat(400_000)}x\n${'#'.repeat(100_000)}\u2028\nUser-agent: Provian-Atlas\nDisallow: /x`, '/x')).toBe('/x');
    expect(blocked(named(`Disallow: /${'*a'.repeat(200)}b`), `/${'a'.repeat(5_000)}`)).toBeNull();
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('an agent\'s name', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-robots-'));
  afterEach(() => vi.restoreAllMocks());
  it('comes from its provian.ai hostname', () => {
    expect(agentNameOf('atlas.provian.ai')).toBe(NAME);
    expect(agentNameOf('blue-heron7')).toBe('Provian-Blue-Heron7');
    expect(agentNameFor('wallet_aw_94ee6b1e-3ffc', { home })).toBe('Provian-Aw-94ee6b1e-3ffc');
  });
});

describe('a signed request', () => {
  const key = generateRequestKey();
  const GATE = generateRequesterKey({ kid: 'k1' });
  /** A site that records every request it gets. Its page asks for a burn. */
  const site = (robots: (url: URL) => Response | Promise<Response>) => {
    const seen: { path: string; headers: Record<string, string> }[] = [];
    const present = vi.fn(async () => ({ token: 'T' }));
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ path: `${url.origin}${url.pathname}${url.search}`, headers: Object.fromEntries(new Headers(init?.headers)) });
      if (url.pathname.endsWith('robots.txt')) return robots(url);
      const now = Math.floor(Date.now() / 1000);
      const challenge = Buffer.from(JSON.stringify(signChallengeEnvelope({
        audience: 'site.test', challenge: 'z'.repeat(64), issuedAt: now - 5, expiresAt: now + 600, requester: { type: 'domain', id: 'site.test', kid: 'k1' },
      }, GATE.privateKeyPem))).toString('base64url');
      return new Headers(init?.headers).has('provian-presentation') ? new Response('in') : new Response('{}', { status: 401, headers: { 'provian-challenge': challenge } });
    }) as typeof fetch;
    const go = createSignedFetch({ requestKey: key, agentName: NAME, present, fetchFn, resolveHost: async () => ['93.184.216.34'], fetchRequesterKeys: async () => [GATE.publicJwk] });
    return { seen, present, go };
  };
  const named = 'User-agent: *\nAllow: /\n\nUser-agent: Provian-Atlas\nDisallow: /private';

  it('RED: a page that disallows this agent is never asked for, and nothing is burned', async () => {
    const s = site(() => new Response(named));
    await expect(s.go('https://site.test/private/a?b=1')).rejects.toMatchObject({ code: 'ROBOTS_DISALLOWED', message: expect.stringMatching(/Provian-Atlas.*Disallow: \/private.*not sent and nothing was burned/) });
    expect(s.seen.map((r) => r.path)).toEqual(['https://site.test/robots.txt']);
    expect(s.present).not.toHaveBeenCalled();
  });

  it('a page it may open gets the agent\'s name on every request, whatever name the caller passes', async () => {
    const s = site(() => new Response(named));
    expect(await (await s.go('https://site.test/open', { headers: { 'User-Agent': 'Googlebot' } })).text()).toBe('in');
    await s.go('https://site.test/open');
    // One look at robots.txt, then two requests per call.
    expect(s.seen.map((r) => new URL(r.path).pathname)).toEqual(['/robots.txt', '/open', '/open', '/open', '/open']);
    expect(new Set(s.seen.map((r) => r.headers['user-agent']))).toEqual(new Set([NAME]));
    for (const r of s.seen) {
      const url = new URL(r.path);
      expect(verifySignedRequest({ method: 'GET', authority: url.host, path: url.pathname, headers: r.headers }, key.publicJwk)).toBe(true);
    }
  });

  it.each([404, 403, 410])('a site whose robots.txt answers %i has no rules', async (status) => {
    const s = site(() => new Response('', { status }));
    expect((await s.go('https://site.test/private')).status).toBe(200);
  });

  it.each([
    ['503', () => new Response('', { status: 503 })],
    ['429', () => new Response('', { status: 429 })],
    ['no answer', () => { throw new Error('socket closed'); }],
    ['a redirect to http', () => new Response(null, { status: 301, headers: { location: 'http://site.test/robots.txt' } })],
    ['a redirect with no end', () => new Response(null, { status: 302, headers: { location: '/robots.txt' } })],
    ['a redirect to a private address', () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/robots.txt' } })],
  ])('RED: a robots.txt that can\'t be read (%s) stops the request, and it is asked again next time', async (_, robots) => {
    const s = site(robots as () => Response);
    await expect(s.go('https://site.test/open')).rejects.toMatchObject({ code: 'ROBOTS_UNREADABLE' });
    expect(s.seen.every((r) => r.path === 'https://site.test/robots.txt')).toBe(true);
    expect(s.present).not.toHaveBeenCalled();
    const before = s.seen.length;
    await expect(s.go('https://site.test/open')).rejects.toMatchObject({ code: 'ROBOTS_UNREADABLE' });
    expect(s.seen.length).toBeGreaterThan(before);
  });

  it('follows a redirected robots.txt', async () => {
    const s = site((url) => (url.host === 'site.test' ? new Response(null, { status: 301, headers: { location: 'https://www.site.test/robots.txt' } }) : new Response(named)));
    await expect(s.go('https://site.test/private')).rejects.toMatchObject({ code: 'ROBOTS_DISALLOWED' });
    expect(s.seen.map((r) => new URL(r.path).host)).toEqual(['site.test', 'www.site.test']);
  });

  it('a rule past 512 KiB is not read, and a rule cut in half is dropped', async () => {
    const head = 'User-agent: Provian-Atlas\nDisallow: /private\n';
    const s = site(() => new Response(`${head}${'#'.repeat(512 * 1024 - head.length - 12)}\nDisallow: /open-not-this`));
    expect((await s.go('https://site.test/open')).status).toBe(200);
    await expect(s.go('https://site.test/private')).rejects.toMatchObject({ code: 'ROBOTS_DISALLOWED' });
  });

  it('takes the name from the wallet the key belongs to, and refuses to send without one', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-robots-'));
    const seen: (string | null)[] = [];
    const fetchFn = (async (_: unknown, init?: RequestInit) => { seen.push(new Headers(init?.headers).get('user-agent')); return new Response('', { status: 404 }); }) as typeof fetch;
    const rest = { fetchFn, resolveHost: async () => ['93.184.216.34'] };
    await createSignedFetch({ requestKey: loadOrCreateRequestKey('wallet_aw_94ee6b1e-3ffc', { home }), ...rest })('https://site.test/');
    expect(seen).toEqual(['Provian-Aw-94ee6b1e-3ffc', 'Provian-Aw-94ee6b1e-3ffc']);
    // A directory on another host names no Provian agent, so the wallet does.
    await createSignedFetch({ requestKey: loadOrCreateRequestKey('wallet_aw_94ee6b1e-3ffc', { home }), signatureAgent: '"https://bots.example.com"', ...rest })('https://site.test/');
    expect(seen.pop()).toBe('Provian-Aw-94ee6b1e-3ffc');
    expect(() => createSignedFetch({ requestKey: key, ...rest })).toThrow(/agentName/);
    expect(() => createSignedFetch({ requestKey: key, signatureAgent: '"https://bots.example.com"', ...rest })).toThrow(/agentName/);
    expect(() => createSignedFetch({ requestKey: key, agentName: 'Bad name\r\nX: 1', ...rest })).toThrow(/letters/);
  });
});
