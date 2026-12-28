#!/usr/bin/env node
'use strict';

// The review skill's entry to the self-improve commands that pi-light-kit's
// runtime owns: status, history, evidence and review decisions.
const { run } = require('../../../extensions/kit-runtime/self-improve/self-improve-cli.cjs');

const result = run(process.argv.slice(2));
process.stdout.write(`${result.text}\n`);
process.exitCode = result.code;
