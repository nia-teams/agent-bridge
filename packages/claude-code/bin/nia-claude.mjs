#!/usr/bin/env node
import { main } from '../dist/cli.js';
try { await main(process.argv.slice(2)); }
catch (error) { console.error(error instanceof Error ? error.message : 'Nia Claude bridge failed'); process.exitCode = 1; }
