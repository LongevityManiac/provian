// The website CSP: per-page inline-script hashes (provian-website/scripts/csp-hashes.mjs) and the
// nginx guard that keeps the security headers on every response. Each guard is fed a violating
// input here (in-suite RED controls): a location that declares its own add_header without the
// include (the shape the .apk download had), an empty export, an export with no inline script,
// an inline handler, a javascript: URL. The real nginx.conf and security-headers.conf are read
// from their one source, never copied into this file.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NGINX_CONF,
  SECURITY_HEADERS_INCLUDE,
  assertNoUnhashableScript,
  buildMap,
  inlineScripts,
  nginxHeaderProblems,
  scriptHash,
  urlsFor,
} from '../provian-website/scripts/csp-hashes.mjs';

const SECURITY_HEADERS = path.resolve('provian-website/nginx-security-headers.conf');
const tmpDirs = [];
function exportDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csp-export-'));
  tmpDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const page = (...scripts) =>
  `<!DOCTYPE html><html><head><script src="/_next/static/chunks/main.js" async=""></script>${scripts
    .map((s) => `<script>${s}</script>`)
    .join('')}</head><body><p>hi</p></body></html>`;

describe('inline script hashes', () => {
  it('hashes the exact script text (the CSP spec example) and skips src scripts', () => {
    expect(scriptHash("alert('Hello, world.');")).toBe("'sha256-qznLcsROx4GACP2dm0UCKCzCG+HiZ1guq6ZZDob/Tng='");
    expect(inlineScripts(page('a()', 'b()'))).toEqual(['a()', 'b()']);
  });

  it('a slash URL maps under the doubled-slash path try_files builds, as well as the URL and the file', () => {
    expect(urlsFor('library/index.html')).toEqual(['/library/', '/library/index.html', '/library//index.html']);
    expect(urlsFor('index.html')).toEqual(['/', '/index.html', '//index.html']);
    expect(urlsFor('legal/privacy.html')).toEqual(['/legal/privacy.html']);
  });

  it('builds one entry per served URL plus the /a/ and /p/ single-page prefixes', () => {
    const dir = exportDir({
      'index.html': page('home()'),
      'a/index.html': page('agent()'),
      'p/index.html': page('promise()'),
      'legal/privacy.html': '<html><body>no script</body></html>',
    });
    const { text, pages, scripts } = buildMap(dir);
    expect(pages).toBe(4);
    expect(scripts).toBe(3);
    expect(text).toContain(`"/" " ${scriptHash('home()')}";`);
    expect(text).toContain(`"/a//index.html" " ${scriptHash('agent()')}";`);
    expect(text).toContain(`"~^/a/" " ${scriptHash('agent()')}";`);
    expect(text).toContain(`"~^/p/" " ${scriptHash('promise()')}";`);
    expect(text).toContain('"/legal/privacy.html" "";');
  });

  it('RED: an empty export and an export with no inline script refuse', () => {
    expect(() => buildMap(exportDir({}))).toThrow(/no HTML pages/);
    expect(() => buildMap(exportDir({ 'index.html': '<html></html>', 'a/index.html': '<html></html>', 'p/index.html': '<html></html>' }))).toThrow(/no inline script/);
  });

  it('RED: markup no hash can allow refuses; the same strings inside a script body do not', () => {
    expect(() => assertNoUnhashableScript('<button onclick="go()">x</button>')).toThrow(/event-handler/);
    expect(() => assertNoUnhashableScript('<a href="javascript:void(0)">x</a>')).toThrow(/javascript:/);
    expect(() => assertNoUnhashableScript('<script>var s = \'<a onclick="x">\'; var j = "href=javascript:"</script>')).not.toThrow();
  });
});

describe('every response keeps the security headers', () => {
  it('the real nginx.conf: the server block and every location with its own add_header include them', () => {
    expect(nginxHeaderProblems(fs.readFileSync(NGINX_CONF, 'utf8'))).toEqual([]);
  });

  it('RED: a location that declares its own add_header without the include is reported', () => {
    const conf = `map $uri $provian_csp_hashes { default ""; include /etc/nginx/csp/csp.map; }
server {
    ${SECURITY_HEADERS_INCLUDE}
    location ~* \\.apk$ {
        default_type application/vnd.android.package-archive;
        add_header Content-Disposition "attachment";
        try_files $uri =404;
    }
    location / { try_files $uri =404; }
}`;
    expect(nginxHeaderProblems(conf)).toEqual(['location ~* \\.apk$: declares add_header without including the security headers']);
  });

  it('RED: a server block without the include, or no CSP map, is reported', () => {
    expect(nginxHeaderProblems('server { add_header X-A "b"; }')).toEqual([
      'the CSP map does not include /etc/nginx/csp/csp.map;',
      'the server block does not include the security headers',
    ]);
    // A commented-out include does not count.
    expect(nginxHeaderProblems(`map $uri $x { include /etc/nginx/csp/csp.map; }\nserver { # ${SECURITY_HEADERS_INCLUDE}\n}`)).toEqual([
      'the server block does not include the security headers',
    ]);
  });

  it('the headers file sets HSTS, the hashed CSP with the required directives, Permissions-Policy and COOP', () => {
    const headers = fs.readFileSync(SECURITY_HEADERS, 'utf8');
    expect(headers).toContain('add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;');
    const csp = headers.match(/add_header Content-Security-Policy "([^"]+)" always;/)?.[1] ?? '';
    for (const directive of [
      "default-src 'self'",
      "script-src 'self'$provian_csp_hashes;",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ]) expect(csp).toContain(directive);
    expect(csp).not.toMatch(/'unsafe-eval'|script-src[^;]*'unsafe-inline'/);
    expect(headers).toMatch(/add_header Permissions-Policy "[^"]+" always;/);
    expect(headers).toContain('add_header Cross-Origin-Opener-Policy "same-origin" always;');
  });
});
