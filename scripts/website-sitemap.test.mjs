// The website sitemap (provian-website/scripts/sitemap.mjs): built from the export, it lists every
// page served for indexing and nothing served as noindex. Each exclusion and each build-failing
// check is fed a violating input here (in-suite RED controls). The real nginx.conf and robots.txt
// are read from their one source, never copied into this file.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NGINX_CONF,
  ROBOTS_TXT,
  SITEMAP_URL,
  SITE_ORIGIN,
  collectSitemap,
  isNoindex,
  nginxExclusion,
  nginxIndexRules,
  renderSitemap,
  sitemapProblems,
} from '../provian-website/scripts/sitemap.mjs';

const tmpDirs = [];
function exportDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitemap-export-'));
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

const page = (urlPath, extraHead = '') =>
  `<!DOCTYPE html><html><head><meta name="robots" content="index, follow"/>` +
  `<link rel="canonical" href="${SITE_ORIGIN}${urlPath}"/>${extraHead}</head><body></body></html>`;

const realNginx = fs.readFileSync(NGINX_CONF, 'utf8');

describe('robots meta', () => {
  it('a page is noindex when any robots or googlebot tag says noindex or none', () => {
    expect(isNoindex(page('/x/'))).toBe(false);
    expect(isNoindex(page('/x/', '<meta name="robots" content="noindex"/>'))).toBe(true);
    expect(isNoindex(page('/x/', '<meta name="googlebot" content="NOINDEX, nofollow"/>'))).toBe(true);
    expect(isNoindex(page('/x/', '<meta name="robots" content="none"/>'))).toBe(true);
  });
});

describe('nginx rules (the real nginx.conf)', () => {
  const rules = nginxIndexRules(realNginx);

  it('serves /a/<id> agent lookups with noindex, and /a/ and /a/atlas/ as themselves', () => {
    expect(rules.serverNoindex).toBe(false);
    expect(nginxExclusion('/a/someagent/', rules)).toMatch(/noindex/);
    expect(nginxExclusion('/a/', rules)).toBeNull();
    expect(nginxExclusion('/a/atlas/', rules)).toBeNull();
    expect(nginxExclusion('/library/', rules)).toBeNull();
  });

  it('an exact location that redirects keeps its URL out', () => {
    expect(nginxExclusion('/home/', rules)).toMatch(/redirect/);
  });

  it('a noindex header outside any location excludes every page', () => {
    const conf = `server {\n  add_header X-Robots-Tag "noindex" always;\n  location / { try_files $uri =404; }\n}`;
    const r = nginxIndexRules(conf);
    expect(r.serverNoindex).toBe(true);
    expect(nginxExclusion('/', r)).toMatch(/server-level/);
  });

  it('a commented-out noindex header changes nothing', () => {
    const r = nginxIndexRules(`server {\n  # add_header X-Robots-Tag "noindex" always;\n}`);
    expect(r.serverNoindex).toBe(false);
  });
});

describe('collectSitemap', () => {
  it('lists indexable pages, homepage first, and leaves out each kind of noindex or duplicate page', () => {
    const dir = exportDir({
      'index.html': page('/'),
      'library/index.html': page('/library/'),
      'a/index.html': page('/a/'),
      'a/atlas/index.html': page('/a/atlas/'),
      'a/ghost/index.html': page('/a/ghost/'),
      'invited/index.html': page('/invited/', '<meta name="robots" content="noindex, nofollow"/>'),
      'dupe/index.html': page('/library/'),
      'legal/privacy.html': '<html><head><meta name="robots" content="noindex"></head></html>',
    });
    const { urls, excluded } = collectSitemap(dir, realNginx);
    expect(urls).toEqual([
      `${SITE_ORIGIN}/`,
      `${SITE_ORIGIN}/a/`,
      `${SITE_ORIGIN}/a/atlas/`,
      `${SITE_ORIGIN}/library/`,
    ]);
    expect(excluded.map((e) => e.path).sort()).toEqual(['/a/ghost/', '/dupe/', '/invited/']);
    expect(urls.some((u) => u.includes('/legal/'))).toBe(false);
  });
});

describe('build checks', () => {
  it('the real robots.txt points at the sitemap', () => {
    expect(sitemapProblems([`${SITE_ORIGIN}/`], fs.readFileSync(ROBOTS_TXT, 'utf8'))).toEqual([]);
  });

  it('fails on an empty sitemap, a missing homepage, or a robots.txt without the pointer', () => {
    const robots = `User-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`;
    expect(sitemapProblems([], robots)).toEqual(['the sitemap lists no pages']);
    expect(sitemapProblems([`${SITE_ORIGIN}/faq/`], robots)).toEqual(['the sitemap leaves out the homepage']);
    expect(sitemapProblems([`${SITE_ORIGIN}/`], 'User-agent: *\nAllow: /\n')).toHaveLength(1);
    expect(sitemapProblems([`${SITE_ORIGIN}/`], `Sitemap: ${SITE_ORIGIN}/other.xml\n`)).toHaveLength(1);
  });

  it('renders a sitemaps.org urlset with escaped locations', () => {
    const xml = renderSitemap([`${SITE_ORIGIN}/`, `${SITE_ORIGIN}/q?a=1&b=2`]);
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(xml).toContain(`<loc>${SITE_ORIGIN}/</loc>`);
    expect(xml).toContain('a=1&amp;b=2');
  });
});
