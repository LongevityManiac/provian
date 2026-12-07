#!/usr/bin/env node
/**
 * sitemap.mjs - after `next build`, write out/sitemap.xml from the export itself.
 *
 * The sitemap lists every page the site serves for indexing, so a new page is
 * picked up on the next build with no list to maintain. A page is listed when
 * all of these hold:
 *   - it is an exported page (out/<path>/index.html);
 *   - none of its robots/googlebot meta tags says noindex;
 *   - its canonical link names its own URL;
 *   - nginx serves it as itself: not under a location that adds
 *     `X-Robots-Tag: noindex` (the /a/<id> agent lookups), and not at an exact
 *     location that redirects.
 * The old self-contained /legal/*.html copies are not index.html pages and
 * carry noindex, so they never qualify.
 *
 * The build fails if the sitemap would be empty or would leave out the
 * homepage, or if public/robots.txt does not point at the sitemap.
 *
 * Usage: node scripts/sitemap.mjs [outDir]      (default: ./out)
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SITE_ORIGIN = 'https://provian.ai'
export const SITEMAP_URL = `${SITE_ORIGIN}/sitemap.xml`
const siteRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
export const NGINX_CONF = join(siteRoot, 'nginx.conf')
export const ROBOTS_TXT = join(siteRoot, 'public', 'robots.txt')

/** Every robots/googlebot meta value in a page. */
export function robotsDirectives(html) {
  const values = []
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const name = /\bname\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase()
    if (name !== 'robots' && name !== 'googlebot') continue
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]
    if (content !== undefined) values.push(content)
  }
  return values
}

/** True when any robots/googlebot directive excludes the page (noindex or none). */
export function isNoindex(html) {
  return robotsDirectives(html).some((value) =>
    value
      .toLowerCase()
      .split(',')
      .map((d) => d.trim())
      .some((d) => d === 'noindex' || d === 'none'),
  )
}

export function canonicalOf(html) {
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel\s*=\s*["']canonical["']/i.test(tag)) continue
    return /\bhref\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? null
  }
  return null
}

/**
 * The nginx locations that change how a page is served: prefix (`^~`) and
 * exact (`=`) locations whose block adds a noindex X-Robots-Tag, and exact
 * locations that redirect. A noindex header outside any location block would
 * apply to every page, so it is reported as `serverNoindex`.
 */
export function nginxIndexRules(conf) {
  const text = conf.replace(/#[^\n]*/g, '')
  const noindexPrefixes = []
  const exact = new Map()
  const blocks = []
  const re = /location\s+(\^~|=)\s+(\S+)\s*\{/g
  let m
  while ((m = re.exec(text)) !== null) {
    let depth = 1
    let i = re.lastIndex
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth += 1
      else if (text[i] === '}') depth -= 1
      i += 1
    }
    const body = text.slice(re.lastIndex, i - 1)
    blocks.push([m.index, i])
    const noindex = /X-Robots-Tag\s+["']?[^;]*noindex/i.test(body)
    if (m[1] === '^~') {
      if (noindex) noindexPrefixes.push(m[2])
    } else {
      exact.set(m[2], { noindex, redirect: /\breturn\s+30[1278]\b/.test(body) })
    }
  }
  let outside = text
  for (const [start, end] of blocks.reverse()) outside = outside.slice(0, start) + outside.slice(end)
  const serverNoindex = /X-Robots-Tag\s+["']?[^;]*noindex/i.test(outside)
  return { noindexPrefixes, exact, serverNoindex }
}

/** Why nginx keeps a path out of the index, or null when it serves the page for indexing. */
export function nginxExclusion(path, rules) {
  if (rules.serverNoindex) return 'nginx adds a server-level noindex header'
  const exact = rules.exact.get(path)
  if (exact) {
    if (exact.redirect) return 'nginx redirects this URL'
    if (exact.noindex) return 'nginx serves it with a noindex header'
    return null
  }
  const prefix = rules.noindexPrefixes.find((p) => path.startsWith(p))
  return prefix ? `nginx serves ${prefix}* with a noindex header` : null
}

/** URL paths of every exported page, from out/<path>/index.html. */
export function exportedPages(outDir) {
  const pages = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name === 'index.html') {
        const rel = relative(outDir, dir).split(sep).join('/')
        pages.push(rel === '' ? '/' : `/${rel}/`)
      }
    }
  }
  walk(outDir)
  return pages
}

export function collectSitemap(outDir, nginxConf) {
  const rules = nginxIndexRules(nginxConf)
  const urls = []
  const excluded = []
  for (const path of exportedPages(outDir)) {
    const html = readFileSync(join(outDir, path, 'index.html'), 'utf8')
    const url = `${SITE_ORIGIN}${path}`
    let reason = null
    if (isNoindex(html)) reason = 'robots meta says noindex'
    else if (canonicalOf(html) !== url) reason = `canonical is ${canonicalOf(html) ?? 'missing'}`
    else reason = nginxExclusion(path, rules)
    if (reason) excluded.push({ path, reason })
    else urls.push(url)
  }
  urls.sort((a, b) => (a === `${SITE_ORIGIN}/` ? -1 : b === `${SITE_ORIGIN}/` ? 1 : a.localeCompare(b)))
  return { urls, excluded }
}

const escapeXml = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

export function renderSitemap(urls) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${escapeXml(u)}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n')
}

/** Problems that must fail the build; empty when the sitemap is sound. */
export function sitemapProblems(urls, robotsTxt) {
  const problems = []
  if (urls.length === 0) problems.push('the sitemap lists no pages')
  else if (!urls.includes(`${SITE_ORIGIN}/`)) problems.push('the sitemap leaves out the homepage')
  const pointer = new RegExp(`^\\s*Sitemap:\\s*${SITEMAP_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mi')
  if (!pointer.test(robotsTxt)) problems.push(`robots.txt does not say "Sitemap: ${SITEMAP_URL}"`)
  return problems
}

function main() {
  const outDir = process.argv[2] ?? join(siteRoot, 'out')
  if (!existsSync(join(outDir, 'index.html'))) {
    console.error(`sitemap: ${outDir} holds no exported site; run \`next build\` first`)
    process.exit(1)
  }
  const { urls, excluded } = collectSitemap(outDir, readFileSync(NGINX_CONF, 'utf8'))
  const problems = sitemapProblems(urls, readFileSync(ROBOTS_TXT, 'utf8'))
  if (problems.length > 0) {
    for (const p of problems) console.error(`sitemap: ${p}`)
    process.exit(1)
  }
  writeFileSync(join(outDir, 'sitemap.xml'), renderSitemap(urls))
  console.log(`sitemap: out/sitemap.xml lists ${urls.length} page(s); left out ${excluded.length}:`)
  for (const { path, reason } of excluded) console.log(`  ${path} (${reason})`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
