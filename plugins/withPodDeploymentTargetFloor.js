const { withPodfile } = require('@expo/config-plugins');

// Xcode 27 refuses to build a target whose iOS deployment target is below iOS 15, and some pods
// still declare older ones (RNSVG's filter target 12.4, AsyncStorage's resource bundle 13.4). The app
// itself runs on the Podfile platform (podfile_properties ios.deploymentTarget, 15.1 by default), so no
// pod needs to target anything older: every pod target below it is raised to it. Pods already at or
// above it are left as they are.
const MARKER = '# Provian: no pod targets an iOS older than the app does.';
const HOOK = `
    ${MARKER}
    app_ios_floor = podfile_properties['ios.deploymentTarget'] || '15.1'
    installer.pods_project.targets.each do |pod_target|
      pod_target.build_configurations.each do |build_configuration|
        current = build_configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        next if current.nil? || Gem::Version.new(current) >= Gem::Version.new(app_ios_floor)
        build_configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = app_ios_floor
      end
    end`;

/** Adds the floor to the Podfile's post_install hook, after react_native_post_install. Idempotent. */
function addDeploymentTargetFloor(contents) {
  if (contents.includes(MARKER)) return contents;
  const call = /(\n([ \t]*)react_native_post_install\([\s\S]*?\n\2\))/;
  if (!call.test(contents)) throw new Error('Podfile has no react_native_post_install call to follow with the iOS deployment target floor');
  return contents.replace(call, `$1${HOOK}`);
}

module.exports = config => withPodfile(config, cfg => {
  cfg.modResults.contents = addDeploymentTargetFloor(cfg.modResults.contents);
  return cfg;
});
module.exports.addDeploymentTargetFloor = addDeploymentTargetFloor;
module.exports.MARKER = MARKER;
