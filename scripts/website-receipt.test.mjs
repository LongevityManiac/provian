// The work receipt page (provian-website/src/app/receipt): what a link opens, what counts as
// verified, what a client's answer sends, and that the link's key is never sent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDecipheriv } from 'node:crypto';
import fs from 'node:fs';
import { answerRequestOf, confirmAnswer, readEvidence, readReceipt, startAnswer } from '../provian-website/src/lib/receipt/api';
import { openAnswer, openNames, readLink, sealAnswer, sealedOf } from '../provian-website/src/lib/receipt/private';
import { browserReceiptCrypto, checkReceipt, outcomeOf, PUBLIC_BASE_RPCS } from '../provian-website/src/lib/receipt/verify';
import { answerEntry, baseReply, evidence, ID, LINK_KEY, NAMES, pinsFor, seal } from './website-receipt.fixture.mjs';

// Loaded by address, so the app's own type check does not take in the SDK.
const sdk = (path) => import(new URL(`../provian-agent-sdk/src/${path}.ts`, import.meta.url).href);
const { nodeReceiptCrypto } = await sdk('receipt');
const { receiptSigningText } = await sdk('receipt-wire');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** RPCs by position: a function answers as a node does, `null` does not answer. */
const nodes = (e, ...replies) => {
  const asked = [];
  const fetchFn = async (url, init) => {
    asked.push(url);
    const reply = replies[PUBLIC_BASE_RPCS.indexOf(url)];
    if (!reply) throw new TypeError('Failed to fetch');
    return json({ jsonrpc: '2.0', id: 1, result: reply(e, JSON.parse(init.body)) });
  };
  return { asked, options: { pins: pinsFor(), fetchFn } };
};
const linkKey = async () => (await readLink(`?id=${ID}`, `#k=${LINK_KEY}`)).key;

describe('the link', () => {
  it('opens the names and notes with the key from the fragment', async () => {
    const { id, key } = await readLink(`?id=${ID}`, `#k=${LINK_KEY}`);
    expect(id).toBe(ID);
    expect(key.extractable).toBe(false);
    expect(await openNames(key, evidence().receipt)).toEqual(NAMES);
  });

  it('opens nothing with another key, another receipt or a note for a hidden line', async () => {
    const { receipt } = evidence();
    const { key: other } = await readLink('', `#k=${Buffer.alloc(32, 8).toString('base64url')}`);
    expect(await openNames(other, receipt)).toBeNull();
    const key = await linkKey();
    expect(await openNames(key, { ...receipt, receipt_id: `rcp_${'1f'.repeat(16)}` })).toBeNull();
    expect(await openNames(key, { ...receipt, private: seal({ notes: { 5: 'hidden' } }, ID) })).toBeNull();
  });

  it.each([['', ''], ['?id=rcp_12', '#k=short'], [`?id=${ID}&k=${LINK_KEY}`, '']])('has no key in %s%s', async (search, hash) => {
    expect((await readLink(search, hash)).key).toBeNull();
  });
});

describe('the verdict', () => {
  it('is verified only after every check passed, the Base reads included', async () => {
    const e = evidence({ answers: (r) => [answerEntry(r)] });
    const base = nodes(e, baseReply);
    const outcome = await checkReceipt(e, undefined, base.options);
    expect(outcome.kind).toBe('verified');
    expect(outcome.checks).toHaveLength(7);
    expect(outcome.rpc).toBe(PUBLIC_BASE_RPCS[0]);
  });

  it('is never verified when a check is missing, not run, waiting or failed', async () => {
    const e = evidence();
    const { report } = await checkReceipt(e, undefined, nodes(e, baseReply).options);
    for (const { check } of report.checks) {
      expect(outcomeOf({ ...report, checks: report.checks.filter((c) => c.check !== check) }).kind).toBe('unread');
      const as = (result) => outcomeOf({ ...report, checks: report.checks.map((c) => (c.check === check ? { ...c, result } : c)) }).kind;
      expect([as('not_run'), as('waiting'), as('fail')]).toEqual(['unread', 'unread', 'failed']);
    }
    expect(outcomeOf({ ...report, checks: [] }).kind).toBe('unread');
  });

  it('asks the next RPC when one does not answer, and gives no verdict when none does', async () => {
    const e = evidence();
    const second = nodes(e, null, baseReply);
    expect(await checkReceipt(e, undefined, second.options)).toMatchObject({ kind: 'verified', rpc: PUBLIC_BASE_RPCS[1] });
    const none = nodes(e);
    expect((await checkReceipt(e, undefined, none.options)).kind).toBe('unread');
    expect(new Set(none.asked)).toEqual(new Set(PUBLIC_BASE_RPCS));
    const wrongNetwork = nodes(e, (x, call) => (call.method === 'eth_chainId' ? '0x1' : baseReply(x, call)));
    expect((await checkReceipt(e, undefined, wrongNetwork.options)).kind).toBe('unread');
  });

  it('is confirming before the anchor, and asks past a node that is behind', async () => {
    const early = evidence({ anchored: false });
    expect((await checkReceipt(early, undefined, nodes(early, baseReply).options)).kind).toBe('confirming');
    const e = evidence();
    const behind = (x, call) => baseReply({ ...x, batches: [] }, call);
    expect((await checkReceipt(e, undefined, nodes(e, behind, baseReply).options)).rpc).toBe(PUBLIC_BASE_RPCS[1]);
    expect((await checkReceipt(e, undefined, nodes(e, behind).options)).kind).toBe('confirming');
  });

  it('fails a changed receipt without asking any RPC, and one whose root is not the one on Base', async () => {
    const e = evidence();
    const changed = structuredClone(e);
    changed.receipt.lines[0].count += 1;
    const quiet = nodes(e, baseReply);
    expect((await checkReceipt(changed, undefined, quiet.options)).kind).toBe('failed');
    expect(quiet.asked).toEqual([]);
    const elsewhere = (x, call) => baseReply({ ...x, batches: x.batches.map((b) => ({ ...b, anchor: { ...b.anchor, merkle_root: `0x${'ee'.repeat(32)}` } })) }, call);
    expect((await checkReceipt(e, undefined, nodes(e, elsewhere).options)).kind).toBe('failed');
    // The published pins do not know this fixture's key.
    expect((await checkReceipt(e, [])).kind).toBe('failed');
  });

  it('reads signatures as the published verifier does', async () => {
    const e = evidence();
    const text = receiptSigningText(e.receipt, e.burn.tx_hash);
    const { value } = e.signature;
    const asBit = `${value.slice(0, 130)}${(parseInt(value.slice(130), 16) - 27).toString(16).padStart(2, '0')}`;
    for (const signature of [value, asBit, `${value.slice(0, 130)}05`, `0x${'00'.repeat(65)}`, '0x12']) {
      expect(await browserReceiptCrypto.recoverEip191(text, signature)).toBe(await nodeReceiptCrypto.recoverEip191(text, signature));
    }
    expect(await browserReceiptCrypto.recoverEip191(text, value)).toBe(e.receipt.issuer.address);
    const [header, payload, signature] = e.statement.split('.');
    const { x } = e.keys[0];
    for (const [input, sig] of [[`${header}.${payload}`, signature], [`${header}.${payload}A`, signature], [`${header}.${payload}`, 'AAAA']]) {
      expect(browserReceiptCrypto.verifyEd25519(input, sig, x)).toBe(nodeReceiptCrypto.verifyEd25519(input, sig, x));
    }
    expect(browserReceiptCrypto.verifyEd25519(`${header}.${payload}`, signature, x)).toBe(true);
  });
});

describe('an answer', () => {
  it('is encrypted under the link key for this receipt, with a fresh salt', async () => {
    const key = await linkKey();
    const first = await sealAnswer(key, ID, 'client@example.com', 'Looks right.');
    const again = await sealAnswer(key, ID, 'client@example.com', 'Looks right.');
    expect(first.email_salt).toMatch(/^[0-9a-f]{32}$/);
    expect(again.email_salt).not.toBe(first.email_salt);
    expect(again.sealed.iv).not.toBe(first.sealed.iv);
    const openWith = (aad) => {
      const data = Buffer.from(first.sealed.ciphertext, 'base64url');
      const d = createDecipheriv('aes-256-gcm', Buffer.from(LINK_KEY, 'base64url'), Buffer.from(first.sealed.iv, 'base64url'));
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString());
    };
    expect(openWith(`${ID}\nanswer`)).toEqual({ email: 'client@example.com', email_salt: first.email_salt, text: 'Looks right.' });
    expect(() => openWith(ID)).toThrow();
  });

  it('shows an address only when it is the one that was confirmed', async () => {
    const key = await linkKey();
    const e = evidence({ answers: (r) => [answerEntry(r, { text: 'Thank you.' }), answerEntry(r, { written: 'someone@else.example' })] });
    const { report } = await checkReceipt(e, [], { pins: pinsFor() });
    const opened = await Promise.all(report.answers.map((a) => openAnswer(key, ID, sealedOf(e.answers, a), a)));
    expect(opened).toEqual([{ email: 'client@example.com', text: 'Thank you.' }, { email: null, text: null }]);
    // A malformed entry beside a good one is passed over.
    expect(sealedOf([null, {}, ...e.answers], report.answers[0])).toEqual(e.answers[0].sealed);
  });

  it('names lines only on a question, in order', async () => {
    const key = await linkKey();
    const draft = { answer: 'approved', lines: [3, 1], email: ' Client@Example.com ', text: '' };
    const approved = await answerRequestOf(key, ID, draft, 'pt-BR');
    expect(approved).toMatchObject({ email: 'client@example.com', language: 'pt' });
    expect(approved).not.toHaveProperty('lines');
    expect((await answerRequestOf(key, ID, { ...draft, answer: 'questioned' }, 'en')).lines).toEqual([1, 3]);
    expect(await answerRequestOf(key, ID, { ...draft, answer: 'questioned', lines: [] }, 'en')).not.toHaveProperty('lines');
  });
});

describe('what leaves the browser', () => {
  const sent = [];
  let e;
  beforeEach(() => {
    sent.length = 0;
    e = evidence();
    vi.stubGlobal('fetch', async (url, init = {}) => {
      sent.push({ url: String(url), init });
      if (!String(url).startsWith('https://api.provian.ai/')) return json({ jsonrpc: '2.0', id: 1, result: baseReply(e, JSON.parse(init.body)) });
      if (String(url).endsWith('/evidence')) return json(e);
      if (String(url).endsWith('/confirm')) return json({ ...answerEntry(e.receipt), pe_id: null });
      if (init.method === 'POST') return json({ answer_id: `ans_${'0a'.repeat(16)}`, code_sent: true, expires_at_ms: 1 });
      return json({ receipt: e.receipt, answers: [] });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('never holds the key, in any form, nor the client’s words', async () => {
    const { id, key } = await readLink(`?id=${ID}`, `#k=${LINK_KEY}`);
    await openNames(key, (await readReceipt(id)).receipt);
    await checkReceipt(await readEvidence(id), undefined, { pins: pinsFor() });
    const { answerId } = await startAnswer(id, await answerRequestOf(key, id, { answer: 'approved', lines: [], email: 'client@example.com', text: 'Private words' }, 'en'));
    await confirmAnswer(id, answerId, '123456');
    expect(sent.length).toBeGreaterThan(6);
    const raw = Buffer.from(LINK_KEY, 'base64url');
    const said = sent.map(({ url, init }) => `${url} ${JSON.stringify(init)}`).join('\n');
    // The control: this is where the key and the words would show.
    expect(said).toContain('client@example.com');
    for (const secret of [LINK_KEY, raw.toString('base64'), raw.toString('hex'), 'Private words', NAMES.client]) expect(said).not.toContain(secret);
    for (const { init } of sent) expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
  });

  it('shows nothing from a reply for another receipt, and passes on the relay’s reason', async () => {
    await expect(readReceipt(`rcp_${'1f'.repeat(16)}`)).rejects.toMatchObject({ reason: 'wrong_receipt' });
    e.receipt.lines[0].count += 1;
    await expect(readReceipt(ID)).rejects.toMatchObject({ reason: 'wrong_receipt' });
    vi.stubGlobal('fetch', async () => json({ error: 'code_wrong' }, 403));
    await expect(confirmAnswer(ID, `ans_${'0a'.repeat(16)}`, '000000')).rejects.toMatchObject({ reason: 'code_wrong' });
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    await expect(readEvidence(ID)).rejects.toMatchObject({ reason: 'unreachable' });
  });
});

it('only the receipt page may read an address other than the site and the relay', () => {
  const conf = fs.readFileSync('provian-website/nginx.conf', 'utf8');
  expect(conf).toMatch(/map \$uri \$provian_csp_connect \{\s*default\s+"";\s*"~\^\/receipt\/"\s+" https:";\s*\}/);
  expect(fs.readFileSync('provian-website/nginx-security-headers.conf', 'utf8')).toContain("connect-src 'self' https://api.provian.ai$provian_csp_connect;");
});
