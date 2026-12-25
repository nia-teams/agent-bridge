#!/usr/bin/env node
import { formatError } from '@nia-teams/agent-bridge-core';
import { main } from '../dist/cli.js';

main(process.argv.slice(2)).catch(error => {
  console.error(formatError(error));
  process.exitCode = 1;
});
