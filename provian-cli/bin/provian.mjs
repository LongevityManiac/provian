#!/usr/bin/env node
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { ensureObserverForCommand } = require('@provian/agent-sdk');
ensureObserverForCommand(process.argv[2]);
const { run } = require('../dist/cli/commands.js');

run(process.argv).then(result => {
  if (result !== null) {
    console.log(JSON.stringify(result));
    // 3: a PE export that verifies but is incomplete (`provian pes verify`).
    // 4: a receipt check that could not be run (`provian receipt check`).
    const receiptUnavailable = process.argv[2] === 'receipt' && result.status === 'unavailable';
    process.exit(result.status === 'error' ? 1 : result.status === 'incomplete' ? 3 : receiptUnavailable ? 4 : 0);
  }
}).catch(err => {
  console.log(JSON.stringify({ status: 'error', error: err.message }));
  process.exit(1);
});
