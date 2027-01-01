#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const names = ['agent-sdk', 'mcp', 'cli'];
const versions = Object.fromEntries(names.map(name => {
  const { version } = JSON.parse(readFileSync(path.join(root, `provian-${name}/package.json`), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid published version for @provian/${name}`);
  return [name, version];
}));

const git = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
const candidates = git.split('\0').filter(file =>
  (/\.(?:md|txt|ts|tsx|mjs|cjs|js|sh|ps1|json|yml|yaml|cmd)$/.test(file) || file.startsWith('.githooks/'))
  && !/(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|ossNotices\.generated\.ts)$/.test(file)
  && !/^(?:contracts\/|docs\/(?:audit|archive)\/|provian-backend\/bootstrap-bundle\/|provian-agent-sdk\/dist-bundle\/)/.test(file)
  // Preserve the byte-pinned source header and patterns that remove legacy installations.
  && file !== 'provian-mcp/src/index.ts'
  && !file.startsWith('provian-agent-sdk/src/observer/retired-lanes-cleanup')
  && file !== 'scripts/pin-package-setup.mjs'
);

// Public launchers resolve the current release. Actual package metadata, locked
// dependencies and the Registry entry continue to identify a particular build.
function updated(text) {
  return text
    .replace(/((?:\\[nrt]|\b)(?:npx|npm\s+(?:i|install|exec))\s+(?:(?:--?[\w-]+)\s+)*["']?)(@provian\/(?:agent-sdk|mcp|cli))(?:@[\w.~-]+)?(?=[\s'"`,;)\]}]|$)/g, '$1$2@latest')
    .replace(/(["']npx["']\s*,\s*\[?\s*(?:["']--?[\w-]+["']\s*,\s*)*["'])(@provian\/(?:agent-sdk|mcp|cli))(?:@[\w.~-]+)?(?=["'])/g, '$1$2@latest')
    .replace(/((?:["']command["']|\bcommand)\s*:\s*["']npx["']\s*,\s*(?:["']args["']|args)\s*:\s*\[\s*(?:["']--?[\w-]+["']\s*,\s*)*["'])(@provian\/(?:agent-sdk|mcp|cli))(?:@[\w.~-]+)?(?=["'])/g, '$1$2@latest')
    // The command and args can be stored separately in an MCP config.
    .replace(/((?:["']args["']|\bargs)\s*:\s*\[\s*(?:["']--?[\w-]+["']\s*,\s*)*["'])(@provian\/(?:agent-sdk|mcp|cli))(?:@[\w.~-]+)?(?=["'])/g, '$1$2@latest');
}

function selfTest() {
  for (const name of names) {
    const spec = `@provian/${name}`;
    for (const suffix of ['', '@0.0.1', '@latest', '@1.2.3-beta.1']) {
      for (const line of [
        'npx -y PKG', "npx -y 'PKG'", 'npx "PKG"', 'npm exec PKG', 'npm install --save-exact PKG',
        '["npx", "-y", "PKG"]', '{"command":"npx","args":["-y","PKG"]}',
        "{ command: 'npx', args: ['PKG', 'observe'] }",
        "spawnSync('npx', ['PKG', 'observe'])", 'first\\nnpx PKG',
      ]) {
        const expected = line.replace('PKG', spec + '@latest');
        if (updated(line.replace('PKG', spec + suffix)) !== expected || updated(expected) !== expected)
          throw new Error(`Incorrect launch line for ${spec}: ${line}`);
      }
    }
    for (const line of [`import { fn } from '${spec}';`, `"${spec}": "1.2.3"`, `npx ${spec}-other`, `released ${spec}@1.2.3`]) {
      if (updated(line) !== line) throw new Error(`Changed a non-launch reference for ${spec}`);
    }
  }
}

if (process.argv.includes('--self-test')) selfTest();
const write = process.argv.includes('--write');
const registryPath = path.join(root, 'provian-mcp/server.json');
const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
const pkg = registry.packages?.find(item => item.registryType === 'npm' && item.identifier === '@provian/mcp');
if (!pkg) throw new Error('The MCP Registry manifest requires an npm package entry');
const registryDrift = registry.version !== versions.mcp || pkg.version !== versions.mcp;
if (registryDrift && write) {
  registry.version = versions.mcp;
  pkg.version = versions.mcp;
  writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');
}

const versionFields = [
  ['provian-agent-sdk/src/version.ts', 'SDK_VERSION', 'agent-sdk'],
  ['provian-backend/src/core/sdk-version.ts', 'SDK_LATEST', 'agent-sdk'],
  ['provian-backend/src/core/mcp-version.ts', 'MCP_LATEST', 'mcp'],
  ['provian-mcp/src/core/tools.ts', 'PROVIAN_MCP_VERSION', 'mcp'],
  ['provian-backend/src/mcp/core/tools.ts', 'PROVIAN_MCP_VERSION', 'mcp'],
];
const drift = registryDrift ? ['provian-mcp/server.json'] : [];
for (const [file, constant, name] of versionFields) {
  const full = path.join(root, file);
  const text = readFileSync(full, 'utf8');
  const pattern = new RegExp(`(export const ${constant} = )'[^']+';`, 'g');
  if ([...text.matchAll(pattern)].length !== 1) throw new Error(`Expected one ${constant} in ${file}`);
  const next = text.replace(pattern, (_, prefix) => `${prefix}'${versions[name]}';`);
  if (text === next) continue;
  if (write) writeFileSync(full, next);
  drift.push(file);
}
for (const file of candidates) {
  const full = path.join(root, file);
  const text = readFileSync(full, 'utf8');
  const next = updated(text);
  if (text === next) continue;
  if (write) writeFileSync(full, next);
  drift.push(file);
}
if (!write && drift.length) {
  console.error('Run node scripts/pin-package-setup.mjs --write. Setup command drift in:\n' + drift.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Latest launch commands and release versions ${write ? 'updated' : 'verified'} for ${names.length} packages (${drift.length} changed files)`);
}
