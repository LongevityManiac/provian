/** The link that asks a person for a receipt, and the address they come back to. Each refusal stands beside a request that passes. */
import { describe, expect, it } from 'vitest';
import {
  checkReceiptRequest, readReceiptRequest, readReceiptReturn, receiptRequestLink, receiptReturnHost, receiptReturnUrl,
  RECEIPT_REQUEST_LINK, RECEIPT_REQUEST_MAX_CHARS, type ReceiptLinkRequest,
} from './receipt-request';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const DAY = 86_400_000;
const base: ReceiptLinkRequest = {
  v: 1, app: 'Example', return_url: 'https://work.example.com/back?invoice=7', state: 'inv_7.a~b-C', from_ms: NOW - 7 * DAY, to_ms: NOW,
};
const full: ReceiptLinkRequest = {
  ...base, network_fee: 'https://work.example.com/network-fee', title: 'Décembre ✓', project: 'Site', client: 'Dana & Co', milestone: 'M1', records: ['acme/site', 'Notes, drafts'],
  figures: [{ from_ms: NOW - DAY, to_ms: NOW, measures: { active_ms: 3_600_000, commits: 4, directed_share_bps: 2_500 }, models: ['claude-opus-5-6'] }],
  notes: ['Two parts.\nBoth done.'],
};
const r = (link: string): string => link.slice(`${RECEIPT_REQUEST_LINK}#r=`.length);
const encode = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const problem = (over: object): string => {
  const read = readReceiptRequest(encode({ ...base, ...over }), NOW);
  return read.ok ? 'accepted' : read.problem;
};

describe('the link', () => {
  it('carries the request in the fragment and reads back as it was', () => {
    const link = receiptRequestLink(full, NOW);
    expect(new URL(link).origin + new URL(link).pathname + new URL(link).search).toBe('https://app.provian.ai/receipt-request');
    expect(readReceiptRequest(r(link), NOW)).toEqual({ ok: true, request: full, host: 'work.example.com' });
  });

  it('RED: the builder refuses what the app would refuse, and names the part', () => {
    expect(() => receiptRequestLink({ ...base, return_url: 'http://work.example.com/' }, NOW)).toThrow('receipt_request_invalid: return_url');
    expect(() => receiptRequestLink(undefined as never, NOW)).toThrow('receipt_request_invalid: link');
    // Control: the same request over https.
    expect(receiptRequestLink(base, NOW)).toContain('#r=');
  });

  it('RED: one longer than the limit is refused on both ends', () => {
    const long = { ...base, notes: Array.from({ length: 10 }, () => '漢'.repeat(2_000)) };
    expect(checkReceiptRequest(long, NOW).ok).toBe(true); // control: nothing else is wrong with it
    expect(() => receiptRequestLink(long, NOW)).toThrow('longer than');
    expect(encode(long).length).toBeGreaterThan(RECEIPT_REQUEST_MAX_CHARS);
    expect(readReceiptRequest(encode(long), NOW)).toEqual({ ok: false, problem: 'link' });
  });

  it('RED: text that is not base64url, UTF-8 or a JSON object is refused', () => {
    const latin = Buffer.from(JSON.stringify(base).replace('Example', 'Caf\u00e9'), 'latin1').toString('base64url');
    for (const bad of ['', '%7B%7D', `${encode(base)}=`, encode('{'), encode('null'), encode('[]'), encode('"x"'), latin]) {
      expect(readReceiptRequest(bad, NOW)).toEqual({ ok: false, problem: 'link' });
    }
    expect(readReceiptRequest(encode(base), NOW).ok).toBe(true);
  });
});

describe('what a request may hold', () => {
  it('accepts only a fee address on the exact return host, up to 500 characters', () => {
    const longest = 'https://work.example.com/fee?state='.padEnd(500, 'a');
    expect(problem({ network_fee: longest })).toBe('accepted');
    for (const network_fee of [
      null, 1, '', longest + 'x', '/fee', 'http://work.example.com', 'https://work.example.com:443',
      'https://sub.work.example.com', 'https://work.example.com.evil.test/', 'https://example.com/',
      'https://user@work.example.com', 'https://work.example.com@evil.test', 'https://work.example.com/#',
      'https://work.example.com/fee#x', 'https://evil.test\\@work.example.com', 'https://work.example.com/ fee',
    ]) expect(problem({ network_fee })).toBe('network_fee');
    expect(() => receiptRequestLink({ ...base, network_fee: 'https://other.example/' }, NOW)).toThrow('network_fee');
  });

  it('RED: an unknown field refuses the whole request, also inside figures, and so do prototype keys', () => {
    expect(problem({ amount: 5 })).toBe('unknown_field');
    const withKey = (key: string): string => encode(JSON.stringify(base).replace('{', `{"${key}":{"app":"x"},`));
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(readReceiptRequest(withKey(key), NOW)).toEqual({ ok: false, problem: 'unknown_field' });
    }
    const figure = full.figures?.[0];
    expect(problem({ figures: [{ ...figure, note: 'x' }] })).toBe('figures');
    expect(problem({ figures: [{ ...figure, measures: { ...figure?.measures, earned: 5 } }] })).toBe('figures');
    expect(readReceiptRequest(encode(JSON.stringify({ ...base, figures: [figure] }).replace('"active_ms"', '"__proto__"')), NOW).ok).toBe(false);
    expect(problem({ figures: [figure] })).toBe('accepted');
  });

  it.each([
    [{ v: 2 }, 'version'], [{ v: '1' }, 'version'],
    [{ app: '' }, 'app'], [{ app: '  ' }, 'app'], [{ app: 'x'.repeat(61) }, 'app'], [{ app: 7 }, 'app'], [{ app: '--- !' }, 'app'], [{ app: '\u3000' }, 'app'], [{ app: '\u0301\u0301' }, 'app'], [{ app: '\u{1f9fe}' }, 'app'], [{ app: 'moc.\u202eelpmaxe' }, 'app'], [{ app: 'a\u200bb' }, 'app'],
    [{ state: '' }, 'state'], [{ state: 'a b' }, 'state'], [{ state: 'a&b' }, 'state'], [{ state: 'x'.repeat(201) }, 'state'], [{ state: 1 }, 'state'],
    [{ from_ms: 0 }, 'dates'], [{ from_ms: 1.5 }, 'dates'], [{ from_ms: '1' }, 'dates'], [{ from_ms: NOW, to_ms: NOW - 1 }, 'dates'], [{ from_ms: NOW + 1, to_ms: NOW + 2 }, 'dates'],
    [{ title: 'x'.repeat(201) }, 'names'], [{ client: null }, 'names'], [{ project: 'a\nb' }, 'names'], [{ milestone: '\ud800' }, 'names'],
    [{ records: 'acme' }, 'records'], [{ records: [''] }, 'records'], [{ records: [1] }, 'records'], [{ records: Array(21).fill('a') }, 'records'],
    [{ notes: [''] }, 'notes'], [{ notes: ['x'.repeat(2_001)] }, 'notes'], [{ notes: Array(11).fill('a') }, 'notes'], [{ notes: ['a\u0000'] }, 'notes'],
    [{ figures: {} }, 'figures'], [{ figures: [null] }, 'figures'],
  ] as [object, string][])('RED: %j is refused as %s', (over, expected) => {
    expect(problem(over)).toBe(expected);
  });

  it('control: each of those fields passes with a right value', () => {
    expect(problem({ ...full, records: [], notes: ['a\r\n\tb'], title: '', to_ms: NOW + DAY, state: 'x'.repeat(200), app: 'x'.repeat(60) })).toBe('accepted');
  });

  it('RED: figures outside the request\'s dates, or with an impossible number, are refused', () => {
    const figure = (over: object): string => problem({ figures: [{ from_ms: NOW - DAY, to_ms: NOW, measures: { commits: 1 }, ...over }] });
    expect(figure({})).toBe('accepted');
    for (const bad of [
      { from_ms: base.from_ms - 1 }, { to_ms: NOW + 1 }, { from_ms: NOW, to_ms: NOW - 1 }, { measures: {} }, { measures: { commits: -1 } }, { measures: { commits: 0.5 } },
      { measures: { commits: '1' } }, { measures: { directed_share_bps: 10_001 } }, { models: [] }, { models: ['é'] }, { models: ['x'.repeat(81)] },
    ]) expect(figure(bad)).toBe('figures');
  });
});

describe('characters nobody can see', () => {
  const names = (text: string): string[] => [problem({ app: text }), problem({ title: text }), problem({ records: [text] }), problem({ notes: [text] })];
  const refused = ['app', 'names', 'records', 'notes'];

  it('RED: a name or note that holds one is refused, alone and inside a word', () => {
    for (const c of [
      '\u00ad', '\u034f', '\u061c', '\u115f', '\u17b4', '\u180e', '\u200b', '\u200e', '\u200f', '\u202e', '\u2060', '\u2066', '\u2800', '\u3164', '\ufeff', '\uffa0', '\ufff9', '\u{1d173}', '\u{e0041}', '\u{e0100}',
    ]) {
      expect([c.codePointAt(0)?.toString(16), names(c)]).toEqual([c.codePointAt(0)?.toString(16), refused]);
      expect(names(`a${c}b`)).toEqual(refused);
    }
  });

  it('RED: a joiner or a variation selector alone, doubled, or at an edge is refused', () => {
    for (const bad of ['\u200c', '\u200d', '\ufe0f', 'a\u200d', '\u200da', 'a \u200db', 'a\u200c\u200cb', 'a\ufe0f\ufe0f']) expect(names(bad)).toEqual(refused);
  });

  it('control: Persian, Hindi and emoji are written with joiners and pass', () => {
    for (const good of ['می\u200cخواهم', 'क्\u200dष', '👩\u200d💻', '❤\ufe0f\u200d🔥', '1\ufe0f\u20e3', 'é', '日本', 'Dana & Co']) {
      expect(names(good).slice(1)).toEqual(Array(3).fill('accepted'));
      expect(problem({ app: `Dana ${good}` })).toBe('accepted'); // an app's name needs a letter or digit beside its emoji
    }
  });

  it('refuses every code point Unicode says to ignore', () => {
    const ignorable = /\p{Default_Ignorable_Code_Point}/u;
    const missed: string[] = [];
    for (let c = 0; c < 0x110000; c += 1) {
      const text = String.fromCodePoint(c);
      if (ignorable.test(text) && checkReceiptRequest({ ...base, app: `${text}a` }, NOW).ok) missed.push(c.toString(16));
    }
    expect(missed).toEqual([]);
  });
});

describe('the return address', () => {
  it.each([
    'javascript:alert(1)', 'data:text/html,x', 'http://work.example.com/', 'HTTPS://work.example.com/', '//work.example.com/', 'intent://work.example.com/#Intent;end',
    'https://user@work.example.com/', 'https://app.provian.ai@evil.example/', 'https://work.example.com:8443/', 'https://work.example.com/#x', 'https://work.example.com\\@evil.example/',
    'https://Work.example.com/', 'https://wörk.example/', 'https://work.example.com/a b', 'https://work.example.com/\n', 'https://localhost/', 'https://127.0.0.1/', 'https://0x7f.1/',
    'https://[::1]/', 'https://work.example.com./', 'https://-a.example/', 'https://a..example/', 'https://app.provian.ai/receipt-request', 'https://provian.ai/', 'https://api.provian.ai/x', 'https://feed.provian.ai/', 'https:/work.example.com/', 'https:///x', 'https://',
    'https://work.example.com/?state=1', 'https://work.example.com/?a=1&receipt_id=x', 'https://work.example.com/?%73tate=1', 'https://work.example.com/?error', 'https://work.example.com/?a=%E0%A4%A',
    `https://work.example.com/${'a'.repeat(2_000)}`,
  ])('RED: refuses %s', (url) => {
    expect(receiptReturnHost(url)).toBeNull();
    expect(problem({ return_url: url })).toBe('return_url');
  });

  it('control: takes a plain https address, and a browser reads the same host from it', () => {
    for (const url of ['https://work.example.com', 'https://work.example.com/', 'https://a.co/x/y?b=1&c=%20', 'https://work.example.com?b=1', 'https://xn--pypal-4ve.com/x', 'https://work.provian.ai/x/../y?u=https://z.example/@', 'https://security.provian.ai/', 'https://atlas.provian.ai/', 'https://notprovian.ai/']) {
      expect(receiptReturnHost(url)).toBe(new URL(url).hostname);
    }
  });
});

describe('coming back', () => {
  const done = { status: 'confirming', receipt_id: `rcp_${'a'.repeat(32)}`, link_key: 'K'.repeat(43), records: ['acme/site', 'Notes, drafts & 100%'] } as const;

  it('keeps the app\'s own query, and gives the receipt, its key and the chosen projects back', () => {
    const url = new URL(receiptReturnUrl(base, done));
    expect([url.host, url.searchParams.get('invoice'), url.searchParams.get('state'), url.hash]).toEqual(['work.example.com', '7', base.state, `#k=${done.link_key}`]);
    // The key is never in the part a server is sent.
    expect(url.pathname + url.search).not.toContain(done.link_key);
    expect(readReceiptReturn(url.href, base.state)).toEqual(done);
    // On a server the address has no fragment.
    expect(readReceiptReturn(url.href.split('#')[0], base.state)).toEqual({ ...done, link_key: null });
  });

  it('tells everything, nothing and too much apart', () => {
    const back = (records: readonly string[] | null) => readReceiptReturn(receiptReturnUrl({ ...base, return_url: 'https://a.example' }, { ...done, records }), base.state);
    expect(back(null)).toMatchObject({ records: null });
    expect(back([])).toMatchObject({ records: [] });
    expect(back(Array(20).fill('漢'.repeat(200)))).toMatchObject({ receipt_id: done.receipt_id, records: null });
  });

  it('RED: half a character in a project\'s name does not stop the person from going back', () => {
    const url = receiptReturnUrl(base, { ...done, records: ['acme/\ud800site', 'ok 👩\u200d💻'] });
    expect(readReceiptReturn(url, base.state)).toMatchObject({ receipt_id: done.receipt_id, records: ['acme/\ufffdsite', 'ok 👩\u200d💻'] });
  });

  it('a no carries nothing but the state', () => {
    const url = receiptReturnUrl(base, { status: 'declined' });
    expect(url).toBe(`${base.return_url}&state=${base.state}&error=declined`);
    expect(readReceiptReturn(url, base.state)).toEqual({ status: 'declined' });
  });

  it('RED: an address for another request, or one that was changed, is no answer', () => {
    const url = receiptReturnUrl(base, done);
    expect(readReceiptReturn(url, 'other')).toBeNull();
    expect(readReceiptReturn(url.replace(`state=${base.state}`, 'state='), '')).toBeNull();
    for (const bad of [
      url.replace('state=', 'stat='), url.replace('#', `&state=${base.state}#`), url.replace('#', `&receipt_id=rcp_${'b'.repeat(32)}#`), url.replace('rcp_a', 'rcp_z'), url.replace('confirming', 'paid'),
      url.replace('#', '&error=declined#'), url.replace('#', '&x=%E0%A4%A#'), 'https://work.example.com/back', '',
    ]) expect(readReceiptReturn(bad, base.state)).toBeNull();
    expect(readReceiptReturn(url, base.state)).toEqual(done);
  });
});
