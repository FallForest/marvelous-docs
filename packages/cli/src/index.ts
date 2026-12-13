#!/usr/bin/env node
import { main } from './cli.js';
import { CliError, messageOf } from './errors.js';

const args = process.argv.slice(2);
if (args[0] === '--') args.shift(); // pnpm cli -- ...
try {
  await main(args);
} catch (error) {
  const exitCode = error instanceof CliError ? error.exitCode : 1;
  const message = messageOf(error);
  process.stderr.write((args.includes('--json') ? JSON.stringify({ ok: false, error: message, exitCode }) : 'mdocs: ' + message) + '\n');
  process.exitCode = exitCode;
}
