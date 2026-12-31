/**
 * Answers `https://<agent>.provian.ai/.well-known/…` with the two files that agent published.
 *
 * It only passes them through from the relay: the directory is signed by the agent and the statement
 * by Provian, so nothing here can change either. It holds no key and stores nothing.
 */
const FILES = new Set(['http-message-signatures-directory', 'provian-agent']);
const KEPT = ['content-type', 'signature', 'signature-input', 'cache-control'];
const RELAY = 'https://api.provian.ai/v1/agent-hosts';

const plain = (status, error) => new Response(JSON.stringify({ error }), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
});

export default {
  async fetch(request, _env, _ctx, send = fetch) {
    const url = new URL(request.url);
    const file = /^\/\.well-known\/([a-z-]+)$/.exec(url.pathname)?.[1];
    const label = /^([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\.provian\.ai$/.exec(url.hostname)?.[1];
    if (file === undefined || label === undefined || !FILES.has(file)) return plain(404, 'not_found');
    if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'method_not_allowed');
    let answer;
    try {
      answer = await send(`${RELAY}/${label}.provian.ai/${file}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    } catch {
      return plain(503, 'agent_host_unavailable');
    }
    if (answer.status !== 200) return plain(answer.status === 404 || answer.status === 429 ? answer.status : 503, answer.status === 404 ? 'directory_not_published' : 'agent_host_unavailable');
    const headers = new Headers({ 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' });
    for (const name of KEPT) {
      const value = answer.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return new Response(request.method === 'HEAD' ? null : answer.body, { status: 200, headers });
  },
};
