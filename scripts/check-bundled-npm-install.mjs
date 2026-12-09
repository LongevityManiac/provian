#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [tarball, shrinkwrap] = process.argv.slice(2);
if (!tarball || !shrinkwrap) {
  throw new Error('Usage: node scripts/check-bundled-npm-install.mjs <tarball> <release/npm-shrinkwrap.json>');
}

const expectedBytes = readFileSync(shrinkwrap);
const expected = JSON.parse(expectedBytes);
const packagePath = `node_modules/${expected.name}`;
const scratch = mkdtempSync(path.join(tmpdir(), 'provian-npm-pack-'));
const readJson = (file) => JSON.parse(readFileSync(path.join(scratch, file), 'utf8'));

try {
  writeFileSync(path.join(scratch, 'package.json'), '{"name":"provian-pack-check","version":"1.0.0","private":true}\n');
  // An empty cache and offline mode catch dependency resolution outside the tarball.
  execFileSync('npm', [
    'install', path.resolve(tarball), '--offline', '--cache', path.join(scratch, 'cache'),
    '--ignore-scripts', '--package-lock=true', '--include=optional', '--no-audit', '--no-fund',
  ], { cwd: scratch, stdio: 'inherit' });

  const manifest = readJson(`${packagePath}/package.json`);
  if (manifest.name !== expected.name || manifest.version !== expected.version || manifest.bundleDependencies !== true) {
    throw new Error('Tarball package identity or dependency bundling differs from the release lock');
  }
  const packagedBytes = readFileSync(path.join(scratch, packagePath, 'npm-shrinkwrap.json'));
  if (!packagedBytes.equals(expectedBytes)) throw new Error('Packed shrinkwrap differs from the release lock');

  const installed = readJson('package-lock.json').packages;
  const prefix = `${packagePath}/`;
  let bundled = 0;
  for (const [entryPath, entry] of Object.entries(installed)) {
    if (entryPath === '' || entryPath === packagePath) continue;
    const pin = expected.packages[entryPath.slice(prefix.length)];
    if (!entryPath.startsWith(prefix) || entry.inBundle !== true || pin?.version !== entry.version) {
      throw new Error(`Installed dependency ${entryPath}@${entry.version} is outside the locked bundle`);
    }
    if (readJson(`${entryPath}/package.json`).version !== pin.version) {
      throw new Error(`Installed dependency bytes at ${entryPath} do not match the locked version`);
    }
    bundled++;
  }
  // The Solana codecs list the TypeScript compiler as a peer for consumers of their declarations.
  const typeScriptIsPeerOnly = Object.values(expected.packages).every((entry) => !entry.dependencies?.typescript);
  for (const [entryPath, pin] of Object.entries(expected.packages)) {
    const compilerPeer = typeScriptIsPeerOnly && entryPath.split('node_modules/').at(-1) === 'typescript';
    if (entryPath && !pin.optional && !pin.devOptional && !compilerPeer && !installed[prefix + entryPath]) {
      throw new Error(`Required locked dependency ${entryPath}@${pin.version} is missing from the bundle`);
    }
  }
  console.log(`${expected.name}@${expected.version} installed offline with ${bundled} locked bundled dependencies`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
