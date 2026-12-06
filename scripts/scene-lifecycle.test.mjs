import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// An app built with the iOS 27 SDK that does not use the UIScene life cycle is stopped at launch on
// iOS 27 (it crashed in UIKit's "no scene life cycle adoption" check on the iOS 27.2 simulator). The
// committed iOS project uses a scene delegate, and the config plugin reproduces exactly that on prebuild.
const require = createRequire(import.meta.url);
const { removeAppDelegateWindow, SCENE_MANIFEST, SCENE_FILE } = require('../plugins/withSceneLifecycle.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const appDelegate = read('ios/Provian/AppDelegate.swift');

// The Expo SDK template's app delegate: the committed one with its window block put back.
const TEMPLATE_WINDOW = `#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)
#endif
`;
const template = appDelegate.replace('    // The window and React Native start in ProvianSceneDelegate when the scene connects.\n', TEMPLATE_WINDOW);

describe('iOS scene life cycle', () => {
  it('the app delegate makes no window; the scene delegate does and starts React Native in it', () => {
    expect(appDelegate).not.toMatch(/UIWindow\(/);
    expect(appDelegate).not.toMatch(/startReactNative/);
    const scene = read(`ios/Provian/${SCENE_FILE}`);
    expect(scene).toMatch(/class ProvianSceneDelegate: UIResponder, UIWindowSceneDelegate/);
    expect(scene).toMatch(/UIWindow\(windowScene: windowScene\)/);
    expect(scene).toMatch(/factory\.startReactNative\(\s*withModuleName: "main",\s*in: window/);
    // Links still reach the app delegate (Expo's subscribers and React Native's Linking).
    expect(scene).toMatch(/openURLContexts/);
    expect(scene).toMatch(/appDelegate\.application\(UIApplication\.shared, open: context\.url/);
    expect(scene).toMatch(/appDelegate\.application\(UIApplication\.shared, continue: userActivity/);
  });

  it('the committed scene delegate is the plugin source, and the target compiles it', () => {
    expect(read(`ios/Provian/${SCENE_FILE}`)).toBe(read(`plugins/native/ios/${SCENE_FILE}`));
    expect(read('ios/Provian.xcodeproj/project.pbxproj')).toMatch(new RegExp(`${SCENE_FILE} in Sources`));
    expect(JSON.parse(read('app.json')).expo.plugins).toContain('./plugins/withSceneLifecycle');
  });

  it('Info.plist names the scene delegate, as the plugin writes it', () => {
    const plist = read('ios/Provian/Info.plist');
    expect(plist).toMatch(/<key>UIApplicationSceneManifest<\/key>/);
    expect(plist).toContain(`<string>${SCENE_MANIFEST.UISceneConfigurations.UIWindowSceneSessionRoleApplication[0].UISceneDelegateClassName}</string>`);
    expect(plist).toMatch(/<key>UIApplicationSupportsMultipleScenes<\/key>\s*<false\/>/);
  });

  it('a prebuilt app delegate becomes exactly the committed one, once; one without the window block is refused', () => {
    expect(template).not.toBe(appDelegate);
    expect(removeAppDelegateWindow(template)).toBe(appDelegate);
    expect(removeAppDelegateWindow(appDelegate)).toBe(appDelegate);
    expect(() => removeAppDelegateWindow('import Expo\n')).toThrow('window block');
  });
});
