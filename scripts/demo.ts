import { closeSync, openSync, readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { diskWebSource } from '@desk/http/static.ts';
import { createWebApp } from '@desk/http/web-app.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import {
  createShopVersions,
  EXAMPLE_PROJECT,
  type ExampleShop,
  FIXED_ERROR,
  FIXED_VERSION,
  fillExampleShop,
  keyOf,
  openExampleShop,
  shopTickets,
  signIn,
} from '@scripts/example-shop.ts';
import { createFakeGithubApi, generateFakeGithubAppKey } from '@scripts/fake-github-api.ts';
import { createFakeGithubOAuth } from '@scripts/fake-github-oauth.ts';
import { z } from 'zod';

type DemoPlace = 'desk' | 'sign-in' | 'release' | 'web';

const DESK_ROOTS = ['/api', '/mcp', '/health', '/oauth', '/otlp', '/.well-known'];
const SIGN_IN_ROOTS = ['/login/oauth', '/user'];
const RELEASE_PATH = '/demo/release';
const SERVER_LOG = '/tmp/server.log';
const LOG_LINES_AFTER_A_CRASH = 20;
const DESK = 'http://127.0.0.1:3600';
const GITHUB_API_PORT = 3597;
const VERSIONS_PORT = 3596;
const START_TRIES = 240;
const START_STEP_MS = 500;
const LONGEST_IDLE_SECONDS = 255;
const OWN_ERROR = JSON.stringify({ message: 'Hello from my own program', operation: 'first.try' });

const DemoEnv = z.object({
  DESK_DATABASE_URL: z.string().nonempty(),
  DESK_DEMO_PORT: z.coerce.number().int().min(1).max(65535),
  APP_VERSION: z.string().nonempty(),
});

export function demoPlaceOf(path: string): DemoPlace {
  const under = (root: string): boolean => path === root || path.startsWith(`${root}/`);
  if (DESK_ROOTS.some(under)) return 'desk';
  if (SIGN_IN_ROOTS.some(under)) return 'sign-in';
  return path === RELEASE_PATH ? 'release' : 'web';
}

export function deskEnv(input: {
  publicUrl: string;
  databaseUrl: string;
  sessionSecret: string;
  appKey: string;
  version: string;
}): Record<string, string> {
  return {
    APP_VERSION: input.version,
    DESK_PORT: new URL(DESK).port,
    DESK_DATABASE_URL: input.databaseUrl,
    DESK_PUBLIC_URL: input.publicUrl,
    DESK_SESSION_SECRET: input.sessionSecret,
    DESK_AUTH_PROVIDER: 'fake',
    DESK_GITHUB_ALLOW_MODE: 'org-or-list',
    DESK_GITHUB_ORG: 'acme',
    DESK_BOOTSTRAP_ADMIN_LOGIN: 'alice',
    GITHUB_OAUTH_BASE_URL: input.publicUrl,
    GITHUB_API_BASE_URL: `http://127.0.0.1:${GITHUB_API_PORT}`,
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY: input.appKey,
    DESK_ISSUE_SYNC_INTERVAL: '10s',
    DESK_DEPLOYMENT: 'demo',
  };
}

export function welcome(publicUrl: string, sourceToken: string): string {
  return [
    '',
    'The demo of open-desk runs. Everything in it is made up, and nothing leaves your computer.',
    '',
    `  Open it          ${publicUrl}`,
    '                   Sign in with GitHub is a stand-in: choose alice.',
    `  Connect an AI    claude mcp add --transport http desk ${publicUrl}/mcp`,
    `  Ship the fix     curl -X POST ${publicUrl}${RELEASE_PATH}`,
    '                   Production then runs the fix, and within 2 minutes its ticket closes.',
    `  Send an error    curl ${publicUrl}/api/ingest/errors -H 'Authorization: Bearer ${sourceToken}' \\`,
    `                     -H 'Content-Type: application/json' -d '${OWN_ERROR}'`,
    '                   Your own program sends it the same way, and it becomes a ticket.',
    '  Stop             Ctrl+C. Nothing is kept.',
    '',
  ].join('\n');
}

function lastLines(path: string): string {
  return readFileSync(path, 'utf8').trimEnd().split('\n').slice(-LOG_LINES_AFTER_A_CRASH).join('\n');
}

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url)).status === 200;
  } catch {
    return false;
  }
}

async function untilReady(url: string): Promise<void> {
  for (let tries = 0; tries < START_TRIES; tries += 1) {
    if (await answers(url)) return;
    await pause(START_STEP_MS);
  }
  throw new Error(`the desk did not start; its last lines:\n${lastLines(SERVER_LOG)}`);
}

async function release(shop: ExampleShop): Promise<Response> {
  const key = await shopTickets(shop.alice).then(
    (tickets) => keyOf(tickets, FIXED_ERROR),
    () => null,
  );
  if (key === null)
    return new Response('The example shop is still being filled. Try again in a minute.\n', { status: 409 });
  shop.versions.release('production', FIXED_VERSION);
  return new Response(
    `Production runs ${FIXED_VERSION} now. ${key} closes within 2 minutes: ${shop.base}/tickets/${key}\n`,
  );
}

async function run(): Promise<void> {
  const env = DemoEnv.parse(process.env);
  const publicUrl = `http://localhost:${env.DESK_DEMO_PORT}`;
  const scope = createScope();
  const clock = await scope.resolve(dateUtility);
  const bytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
  const appKey = generateFakeGithubAppKey();
  const github = createFakeGithubApi(clock, {
    appId: '1',
    installationId: '1',
    appPublicKeyPem: appKey.publicKeyPem,
    repo: 'acme/shop',
  });
  const signInPages = createFakeGithubOAuth({ random: { bytes }, org: 'acme' });
  const web = createWebApp({ version: env.APP_VERSION, source: diskWebSource('dist/web') });
  const versions = createShopVersions();

  const log = openSync(SERVER_LOG, 'w');
  const desk = Bun.spawn(['bun', 'server.js'], {
    env: {
      PATH: process.env.PATH ?? '',
      ...deskEnv({
        publicUrl,
        databaseUrl: env.DESK_DATABASE_URL,
        sessionSecret: Buffer.from(bytes(32)).toString('hex'),
        appKey: appKey.privateKeyPem,
        version: env.APP_VERSION,
      }),
    },
    stdout: log,
    stderr: log,
  });
  closeSync(log);
  const stop = (): void => {
    desk.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  desk.exited.then((code) => {
    console.error(`the desk stopped with ${code}; its last lines:\n${lastLines(SERVER_LOG)}`);
    process.exit(1);
  });

  Bun.serve({ hostname: '127.0.0.1', port: GITHUB_API_PORT, fetch: (request) => github.fetch(request) });
  Bun.serve({ hostname: '127.0.0.1', port: VERSIONS_PORT, fetch: versions.answer });
  const held: { shop: ExampleShop | null } = { shop: null };
  Bun.serve({
    port: env.DESK_DEMO_PORT,
    idleTimeout: LONGEST_IDLE_SECONDS,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const place = demoPlaceOf(pathname);
      if (place === 'desk') {
        return fetch(new Request(`${DESK}${pathname}${search}`, request), { redirect: 'manual', decompress: false });
      }
      if (place === 'sign-in') return signInPages.fetch(request);
      if (place === 'web') return web.fetch(request);
      if (request.method !== 'POST') return new Response('Send a POST.\n', { status: 405 });
      return held.shop === null ? new Response('The desk is starting.\n', { status: 409 }) : release(held.shop);
    },
  });

  await untilReady(`${DESK}/health`);
  const shop: ExampleShop = {
    base: publicUrl,
    fakeGithub: `http://127.0.0.1:${GITHUB_API_PORT}`,
    versionsUrl: `http://127.0.0.1:${VERSIONS_PORT}`,
    versions,
    alice: await signIn(publicUrl, 'alice'),
    bob: await signIn(publicUrl, 'bob'),
    clock,
  };
  held.shop = shop;
  const token = await openExampleShop(shop);
  if (token === null) throw new Error('the example shop was there already');
  console.log(welcome(publicUrl, token));
  await fillExampleShop(shop);
  console.log(`The example project ${EXAMPLE_PROJECT} is complete: staging runs the fix, production does not yet.`);
}

if (import.meta.main) await run();
