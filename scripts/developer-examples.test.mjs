import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
function run(example, args, preload) {
  return execFileSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(preload),
    'examples/build-a-pe/' + example, ...args,
  ], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    // Set fictional values for the variables formerly used by the live examples.
    env: { RELAY_URL: 'https://invalid.example', AGENT_PRIVATE_KEY: 'fixture',
      WALLET_ID: 'fixture', AGENT_API_KEY: 'fixture', AGENT_API_SECRET: 'fixture',
      RPC_URL: 'https://invalid.example', CHALLENGE_PAYLOAD: '{}',
      PRESENTATION_TOKEN: 'fixture', CHALLENGE_ENVELOPE: '{}' },
  });
}

test('the offline demo distinguishes exact bytes without copying a path', () => {
  const offline = 'globalThis.fetch = () => { throw Error("unexpected request") }';
  const match = run('via-sdk.ts', ['total=42'], offline);
  expect(match).toContain('MATCH — same bytes');
  expect(match).not.toContain('/private/');
  expect(match).not.toContain('fixture');
  expect(run('via-sdk.ts', ['total=042'], offline)).toContain('CHANGED');
  expect(run('via-sdk.ts', [], offline)).toContain('CHANGED');
});

test('the relay demo only reads public metadata even with credentials in the shell', () => {
  const fake = `
    import { readFileSync } from 'node:fs';
    const expected = ['/v1/schema/pe', '/v1/present/floor'];
    globalThis.fetch = async (url, options) => {
      const path = expected.shift();
      if (!path || url !== 'https://api.provian.ai' + path ||
          options.redirect !== 'error' || options.method || options.headers || options.body)
        throw Error('unexpected network request');
      return path.endsWith('/pe')
        ? new Response(readFileSync('provian-agent-sdk/schema/pe-schema.json'))
        : Response.json({ floors: { reputation: { floor_pvt: 42 }, pe_fact: { floor_pvt: 7 } } });
    };
    process.on('exit', () => { if (expected.length) process.exitCode = 1; });
  `;
  const result = run('via-http.ts', [], fake);
  expect(result).toContain('[schema] version=');
  expect(result).toContain('[floor] reputation=42 PVT');
  expect(result).not.toContain('fixture');
  expect(() => run('via-http.ts', [], 'globalThis.fetch = async () => new Response(null, {status:503})'))
    .toThrow(/HTTP 503/);
});

test('the contributor instructions match the checkout and expose both test paths', () => {
  const version = readFileSync(root + '.nvmrc', 'utf8').trim();
  for (const guide of ['README.md', 'CONTRIBUTING.md']) {
    const doc = readFileSync(root + guide, 'utf8');
    expect(doc).toContain(version);
    for (const cmd of ['npm run test:app', 'npm run setup:tests', 'npm run typecheck', 'npm test'])
      expect(doc).toContain(cmd);
  }
});
