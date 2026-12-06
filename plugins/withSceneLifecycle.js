/**
 * The UIScene life cycle for iOS. An app built with the iOS 27 SDK that does not use scenes is
 * stopped at launch on iOS 27 (UIKit's "no scene life cycle adoption" trap), so:
 *  - ProvianSceneDelegate.swift (plugins/native/ios) is added to the app target; it makes the
 *    window and starts React Native in it, and routes URLs and universal links to the app delegate;
 *  - the app delegate no longer makes a window of its own;
 *  - Info.plist names the scene delegate (one scene, no multiple windows).
 */
const { withDangerousMod, withXcodeProject, withInfoPlist } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

const SCENE_FILE = 'ProvianSceneDelegate.swift';
const SCENE_SOURCE = fs.readFileSync(path.join(__dirname, 'native', 'ios', SCENE_FILE), 'utf8');

const SCENE_MANIFEST = {
  UIApplicationSupportsMultipleScenes: false,
  UISceneConfigurations: {
    UIWindowSceneSessionRoleApplication: [
      {
        UISceneConfigurationName: 'Default Configuration',
        UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).ProvianSceneDelegate',
      },
    ],
  },
};

const WINDOW_BLOCK = /#if os\(iOS\) \|\| os\(tvOS\)\n[ \t]*window = UIWindow\(frame: UIScreen\.main\.bounds\)\n[ \t]*factory\.startReactNative\(\n[ \t]*withModuleName: "main",\n[ \t]*in: window,\n[ \t]*launchOptions: launchOptions\)\n#endif\n/;
const SCENE_NOTE = '    // The window and React Native start in ProvianSceneDelegate when the scene connects.\n';

/** The template app delegate, without its own window: the scene makes it. Idempotent. */
function removeAppDelegateWindow(contents) {
  if (contents.includes(SCENE_NOTE)) return contents;
  if (!WINDOW_BLOCK.test(contents)) throw new Error('AppDelegate.swift has no window block for the scene life cycle to replace');
  return contents.replace(WINDOW_BLOCK, SCENE_NOTE);
}

module.exports = function withSceneLifecycle(config) {
  config = withInfoPlist(config, cfg => {
    cfg.modResults.UIApplicationSceneManifest = SCENE_MANIFEST;
    return cfg;
  });
  config = withDangerousMod(config, ['ios', async cfg => {
    const projectName = cfg.modRequest.projectName || 'Provian';
    const iosDir = path.join(cfg.modRequest.platformProjectRoot, projectName);
    fs.writeFileSync(path.join(iosDir, SCENE_FILE), SCENE_SOURCE);
    const appDelegate = path.join(iosDir, 'AppDelegate.swift');
    fs.writeFileSync(appDelegate, removeAppDelegateWindow(fs.readFileSync(appDelegate, 'utf8')));
    return cfg;
  }]);
  return withXcodeProject(config, cfg => {
    const project = cfg.modResults;
    const projectName = cfg.modRequest.projectName || 'Provian';
    const present = Object.values(project.pbxFileReferenceSection()).some(f => f && typeof f === 'object' && f.name === SCENE_FILE);
    if (!present) {
      const groupKey = project.pbxGroupByName(projectName)
        ? project.findPBXGroupKey({ name: projectName })
        : project.findPBXGroupKey({ path: projectName });
      project.addSourceFile(`${projectName}/${SCENE_FILE}`, null, groupKey);
    }
    return cfg;
  });
};
module.exports.removeAppDelegateWindow = removeAppDelegateWindow;
module.exports.SCENE_MANIFEST = SCENE_MANIFEST;
module.exports.SCENE_FILE = SCENE_FILE;
