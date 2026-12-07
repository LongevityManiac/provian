import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Xcode 27 refuses pod targets below iOS 15 (RNSVG's filter target and AsyncStorage's resource
// bundle still declare 12.4 and 13.4). The config plugin raises every pod target below the app's
// own floor to that floor inside the Podfile's post_install, so a prebuild keeps the fix.
const require = createRequire(import.meta.url);
const { addDeploymentTargetFloor, MARKER } = require('../plugins/withPodDeploymentTargetFloor.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const committed = readFileSync(path.join(root, 'ios/Podfile'), 'utf8');
const app = JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'));

describe('pod iOS deployment target floor', () => {
  const template = committed.slice(0, committed.indexOf(`    ${MARKER}`)) + committed.slice(committed.indexOf('  end\nend'));

  it('the committed Podfile carries the floor, after react_native_post_install, and the plugin is registered', () => {
    expect(committed).toContain(MARKER);
    expect(committed.indexOf(MARKER)).toBeGreaterThan(committed.indexOf('react_native_post_install('));
    expect(committed).toMatch(/Gem::Version\.new\(current\) >= Gem::Version\.new\(app_ios_floor\)/);
    expect(app.expo.plugins).toContain('./plugins/withPodDeploymentTargetFloor');
  });

  it('a prebuilt Podfile without it gets exactly what is committed, once', () => {
    expect(template).not.toContain(MARKER);
    const added = addDeploymentTargetFloor(template);
    expect(added).toBe(committed);
    expect(addDeploymentTargetFloor(added)).toBe(added);
  });

  it('refuses a Podfile with no react_native_post_install call instead of silently skipping', () => {
    expect(() => addDeploymentTargetFloor('platform :ios, "15.1"\n')).toThrow('react_native_post_install');
  });
});
