'use strict';

const path = require('node:path');
const { transformIOSCopy } = require('./ios-wallet-copy.cjs');

// Wrap Expo's configured worker, including its JSON path. A Babel plugin alone would
// miss JSON locales. Platform and both input files participate in Metro's cache.
const worker = require(require('expo/metro-config').unstable_transformerPath);

module.exports = {
  ...worker,
  transform(config, root, filename, data, options) {
    if (options.platform === 'ios') {
      const relative = path.relative(root, path.resolve(root, filename)).split(path.sep).join('/');
      if (relative.startsWith('src/')) {
        const source = data.toString('utf8');
        const next = transformIOSCopy(relative, source);
        if (next !== source) data = Buffer.from(next);
      }
    }
    return worker.transform(config, root, filename, data, options);
  },
};
