#!/usr/bin/env node
/**
 * The script-src hashes of every exported page, written as the nginx map nginx.conf reads.
 *
 *   node scripts/csp-hashes.mjs <export dir> <output dir>
 *
 * The site is a static export with inline scripts (the Next.js bootstrap and RSC payload, the
 * Genesis-close head script). The Content-Security-Policy in nginx-security-headers.conf allows
 * script only from the site itself plus the exact inline scripts of the page being served: this
 * script hashes each inline <script> of each exported HTML file (SHA-256 of its exact text) and
 * writes `csp.map`, mapping every URL that serves that file to its hash list. A page served at a
 * URL the map does not name gets no inline script at all.
 *
 * It fails the build instead of writing a policy that would break a page or allow too much:
 *   - an export with no HTML pages, or no inline script anywhere (an empty population),
 *   - an inline event-handler attribute (onclick=...) or a javascript: URL, which no hash allows,
 *   - a script element whose text cannot be delimited,
 *   - an nginx.conf that would drop the security headers somewhere: the server block and every
 *     location that sets an add_header of its own must include security-headers.conf (nginx
 *     drops every inherited add_header in a location that declares one), and the CSP map must
 *     read the generated file.
 *
 * Writes <output dir>/csp.map (the Dockerfile copies it to /etc/nginx/csp/csp.map).
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * nginx.conf locations that serve one file for a whole prefix (the client-rendered /a/<id> and
 * /p/<id> pages). Every URL under the prefix gets that file's hashes; an exported page with its
 * own exact entry (e.g. /a/atlas/) keeps its own.
 */
export const SINGLE_PAGE_PREFIXES = [
  { prefix: '/a/', file: 'a/index.html' },
  { prefix: '/p/', file: 'p/index.html' },
]

export const NGINX_CONF = join(dirname(fileURLToPath(import.meta.url)), '..', 'nginx.conf')
export const SECURITY_HEADERS_INCLUDE = 'include /etc/nginx/provian/security-headers.conf;'
export const CSP_MAP_INCLUDE = 'include /etc/nginx/csp/csp.map;'

const SCRIPT_OPEN = /<script\b([^>]*)>/gi
const SCRIPT_CLOSE = /<\/script\s*>/i
const EVENT_HANDLER_ATTR = /<[a-z][^>]*\son[a-z]+\s*=/i
const JAVASCRIPT_URL = /\b(?:href|src|action|formaction)\s*=\s*["']?\s*javascript:/i

function fail(message) {
  throw new Error(`csp-hashes: ${message}`)
}

/** The inline (no src) script texts of one HTML document, in document order. */
export function inlineScripts(html, label = 'document') {
  const out = []
  SCRIPT_OPEN.lastIndex = 0
  let m
  while ((m = SCRIPT_OPEN.exec(html)) !== null) {
    const attrs = m[1]
    const start = m.index + m[0].length
    const rest = html.slice(start)
    const close = SCRIPT_CLOSE.exec(rest)
    if (!close) fail(`${label}: a <script> element has no closing tag`)
    SCRIPT_OPEN.lastIndex = start + close.index + close[0].length
    if (/\ssrc\s*=/i.test(attrs)) continue
    out.push(rest.slice(0, close.index))
  }
  return out
}

/** The CSP source expression for one inline script's text. */
export function scriptHash(text) {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`
}

/** Refuse markup the policy can never allow (no hash covers a handler attribute or a javascript: URL). */
export function assertNoUnhashableScript(html, label = 'document') {
  // Script bodies may legitimately contain these strings as data; check the markup outside them.
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
  if (EVENT_HANDLER_ATTR.test(markup)) fail(`${label}: inline event-handler attribute; the CSP blocks it`)
  if (JAVASCRIPT_URL.test(markup)) fail(`${label}: javascript: URL; the CSP blocks it`)
}

/** nginx config text with comments removed (a `#` inside a quoted string is kept). */
function stripNginxComments(conf) {
  let out = ''
  let quote = null
  for (let i = 0; i < conf.length; i++) {
    const c = conf[i]
    if (quote) {
      out += c
      if (c === '\\') {
        out += conf[i + 1] ?? ''
        i++
      } else if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
      out += c
    } else if (c === '#') {
      while (i < conf.length && conf[i] !== '\n') i++
      out += '\n'
    } else out += c
  }
  return out
}

/**
 * Every place in an nginx config that would send a response without the security headers: the
 * server block, or a location that declares an add_header of its own, not including
 * security-headers.conf; and a missing CSP map include. Returns readable problems (none = ok).
 */
export function nginxHeaderProblems(conf) {
  const text = stripNginxComments(conf)
  const problems = []
  if (!text.includes(CSP_MAP_INCLUDE)) problems.push(`the CSP map does not ${CSP_MAP_INCLUDE}`)
  // A block's own directives are the statements at its depth, outside nested blocks.
  const stack = []
  let servers = 0
  let statement = ''
  let quote = null
  for (const c of text) {
    if (quote) {
      statement += c
      if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
      statement += c
    } else if (c === '{') {
      stack.push({ head: statement.trim().replace(/\s+/g, ' '), own: '' })
      statement = ''
    } else if (c === '}') {
      const block = stack.pop()
      if (!block) return [...problems, 'unbalanced braces']
      statement = ''
      const includes = block.own.includes(SECURITY_HEADERS_INCLUDE)
      if (/^server$/.test(block.head)) {
        servers++
        if (!includes) problems.push('the server block does not include the security headers')
      } else if (/^location\b/.test(block.head) && /(^|[;\s])add_header\s/.test(block.own) && !includes) {
        problems.push(`${block.head}: declares add_header without including the security headers`)
      }
    } else {
      statement += c
      if (c === ';') {
        if (stack.length) stack[stack.length - 1].own += ` ${statement.trim().replace(/\s+/g, ' ')}`
        statement = ''
      }
    }
  }
  if (stack.length) problems.push('unbalanced braces')
  if (servers === 0) problems.push('no server block found')
  return problems
}

/**
 * The values $uri can hold when nginx sends an exported HTML file (its path relative to the
 * export root): the page URL, the file path, and the path `try_files ... $uri/index.html` builds
 * from a slash URL, which keeps the doubled slash (/library/ -> /library//index.html).
 */
export function urlsFor(relPath) {
  const p = '/' + relPath.split(sep).join('/')
  if (p.endsWith('/index.html')) {
    const dir = p.slice(0, -'index.html'.length)
    return [dir, p, `${dir}/index.html`]
  }
  return [p]
}

function htmlFiles(dir, root = dir) {
  const files = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) files.push(...htmlFiles(full, root))
    else if (name.endsWith('.html')) files.push(relative(root, full))
  }
  return files.sort()
}

/** nginx map entries: exact URL -> " 'sha256-…' …" (leading space; empty for a page with no inline script). */
export function buildMap(exportDir) {
  const files = htmlFiles(exportDir)
  if (files.length === 0) fail(`no HTML pages under ${exportDir}`)
  const byFile = new Map()
  let scriptCount = 0
  for (const rel of files) {
    const html = readFileSync(join(exportDir, rel), 'utf8')
    assertNoUnhashableScript(html, rel)
    const hashes = [...new Set(inlineScripts(html, rel).map(scriptHash))]
    scriptCount += hashes.length
    byFile.set(posix.normalize(rel.split(sep).join('/')), hashes)
  }
  if (scriptCount === 0) fail('no inline script in any page: the export is not what this policy was built for')

  const lines = []
  const seen = new Set()
  const entry = (key, hashes) => {
    if (seen.has(key)) fail(`duplicate map key ${key}`)
    seen.add(key)
    const value = hashes.map((h) => ` ${h}`).join('')
    if (/["\\\n]/.test(key) || /["\\\n]/.test(value)) fail(`unquotable map entry for ${key}`)
    lines.push(`    "${key}" "${value}";`)
  }
  for (const [rel, hashes] of byFile) for (const url of urlsFor(rel)) entry(url, hashes)
  for (const { prefix, file } of SINGLE_PAGE_PREFIXES) {
    const hashes = byFile.get(file)
    if (!hashes) fail(`single-page fallback ${file} is not in the export`)
    // Regex entries are tried after every exact key, so an exported page under the prefix keeps its own.
    lines.push(`    "~^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" "${hashes.map((h) => ` ${h}`).join('')}";`)
  }
  return { text: `# Generated by scripts/csp-hashes.mjs from the export. Do not edit.\n${lines.join('\n')}\n`, pages: files.length, scripts: scriptCount }
}

function main(argv) {
  const [exportDir, outDir] = argv
  if (!exportDir || !outDir) fail('usage: node scripts/csp-hashes.mjs <export dir> <output dir>')
  const problems = nginxHeaderProblems(readFileSync(NGINX_CONF, 'utf8'))
  if (problems.length) fail(`nginx.conf would drop the security headers:\n  ${problems.join('\n  ')}`)
  const { text, pages, scripts } = buildMap(exportDir)
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'csp.map'), text)
  console.log(`csp-hashes: ${pages} page(s), ${scripts} distinct inline script hash(es) -> ${join(outDir, 'csp.map')}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2))
}
