#!/usr/bin/env node
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { ensureObserverForCommand } = require('@provian/agent-sdk');
ensureObserverForCommand(process.argv[2]);
const { run } = require('../dist/cli/commands.js');
const { exitCodeOf } = require('../dist/cli/exit-code.js');

run(process.argv).then(result => {
  if (result !== null) {
    console.log(JSON.stringify(result));
    process.exit(exitCodeOf(process.argv[2], result));
  }
}).catch(err => {
  console.log(JSON.stringify({ status: 'error', error: err.message }));
  process.exit(1);
});
