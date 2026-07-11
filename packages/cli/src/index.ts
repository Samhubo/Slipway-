#!/usr/bin/env node
import { startServer } from '@slipway/server';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const portFlag = args.indexOf('--port');
const port = portFlag !== -1 ? Number(args[portFlag + 1]) : 4177;
const noOpen = args.includes('--no-open');
const projectDir = process.cwd();

const { url } = await startServer({ projectDir, port });
console.log(`\n  ⛵ Slipway running at ${url}`);
console.log(`     project: ${projectDir}\n`);

if (!noOpen) {
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(opener, [url], { stdio: 'ignore', detached: true }).unref();
}
