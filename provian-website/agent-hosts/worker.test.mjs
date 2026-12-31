import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

const ask = async (url, reply, init) => {
  const sent = [];
  const res = await worker.fetch(new Request(url, init), {}, {}, async (to) => { sent.push(to); if (reply instanceof Error) throw reply; return reply; });
  return { res, sent };
};
const directory = () => new Response('{"keys":[]}', { headers: {
  'content-type': 'application/http-message-signatures-directory+json', signature: 'sig1=:AA==:', 'signature-input': 'sig1=("@authority";req)', 'cache-control': 'public, max-age=300', 'set-cookie': 'x=1' } });

test('passes the signed file through with its signature and nothing else of the relay', async () => {
  const { res, sent } = await ask('https://atlas.provian.ai/.well-known/http-message-signatures-directory', directory());
  assert.deepEqual(sent, ['https://api.provian.ai/v1/agent-hosts/atlas.provian.ai/http-message-signatures-directory']);
  assert.equal(await res.text(), '{"keys":[]}');
  assert.equal(res.headers.get('signature'), 'sig1=:AA==:');
  assert.equal(res.headers.get('content-type'), 'application/http-message-signatures-directory+json');
  assert.equal(res.headers.get('set-cookie'), null);
});

test('serves two files, on one label, by GET, and asks the relay for nothing else', async () => {
  for (const [url, status, init] of [
    ['https://atlas.provian.ai/', 404], ['https://atlas.provian.ai/.well-known/acme-challenge', 404],
    ['https://a.b.provian.ai/.well-known/provian-agent', 404], ['https://atlas.provian.ai.evil.com/.well-known/provian-agent', 404],
    ['https://atlas.provian.ai/.well-known/provian-agent', 405, { method: 'POST' }],
  ]) {
    const { res, sent } = await ask(url, directory(), init);
    assert.equal(res.status, status);
    assert.equal(sent.length, 0);
  }
});

test('an outage is an outage, not "nothing published"', async () => {
  const url = 'https://atlas.provian.ai/.well-known/provian-agent';
  assert.equal((await ask(url, new Response('', { status: 404 }))).res.status, 404);
  assert.equal((await ask(url, new Response('', { status: 500 }))).res.status, 503);
  assert.equal((await ask(url, new Error('down'))).res.status, 503);
});
