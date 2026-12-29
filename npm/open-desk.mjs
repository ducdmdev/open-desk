#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const GUIDE = 'https://github.com/ducdmdev/open-desk';
const DEFAULT_PORT = '5185';
const USAGE = `usage: npx open-desk [--port ${DEFAULT_PORT}]

Starts the demo of open-desk in Docker. Ctrl+C stops it, and nothing is kept.
To install a desk for your team: ${GUIDE}/blob/main/docs/install.md`;

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

function fail(message) {
  console.error(message);
  process.exit(1);
}

function read() {
  try {
    return parseArgs({
      options: {
        port: { type: 'string', default: DEFAULT_PORT },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    }).values;
  } catch (error) {
    return fail(`${error.message}\n\n${USAGE}`);
  }
}

const { port, help, version: asked } = read();
if (help) {
  console.log(USAGE);
  process.exit(0);
}
if (asked) {
  console.log(version);
  process.exit(0);
}
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
  fail('--port must be a number from 1 to 65535');

const docker = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' });
if (docker.error)
  fail('open-desk needs Docker, and it is not installed: https://docs.docker.com/get-started/get-docker/');
if (docker.status !== 0) fail('Docker is installed but does not answer. Start it and try again.');

const image = `ghcr.io/ducdmdev/open-desk-demo:${version}`;
console.log(`Starting ${image}. The first start fetches the image.`);
const demo = spawn(
  'docker',
  ['run', '--rm', '--publish', `127.0.0.1:${port}:${port}`, '--env', `DESK_DEMO_PORT=${port}`, image],
  { stdio: 'inherit' },
);
process.on('SIGINT', () => undefined);
process.on('SIGTERM', () => demo.kill('SIGTERM'));
demo.on('exit', (code) => process.exit(code ?? 0));
