import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as forward, type Server } from 'node:http';
import { createServer as createPort } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { diskWebSource } from '@desk/http/static.ts';
import { createWebApp } from '@desk/http/web-app.ts';
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { startPostgres } from '@tests/foundation.ts';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PROXIED = /^\/(api|mcp|oauth|otlp|health|\.well-known)(\/|\?|$)/;
const CALLBACK = 'http://127.0.0.1:53682/callback';
const WAIT = { timeout: 30_000 };

const Address = z.object({ port: z.number() });
const Users = z.object({ users: z.array(z.object({ id: z.string().nonempty(), handle: z.string() })) });
const Who = z.object({ handle: z.string() });
const Projects = z.object({ projects: z.array(z.object({ key: z.string() })) });

let built = '';
let origin = '';
let web: Server;
let browser: Browser;
let database: Awaited<ReturnType<typeof startPostgres>>;
const children: ChildProcess[] = [];
const contexts: BrowserContext[] = [];
const problems: string[] = [];

function freePort(): Promise<number> {
  return new Promise((found, failed) => {
    const probe = createPort();
    probe.once('error', failed);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = Address.parse(probe.address());
      probe.close(() => found(port));
    });
  });
}

function run(script: string, env: Record<string, string>): { child: ChildProcess; output: () => string } {
  let output = '';
  const child = spawn('bun', ['--no-env-file', 'run', script], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NODE_ENV: 'development', ...env },
  });
  child.stdout?.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk;
  });
  children.push(child);
  return { child, output: () => output };
}

async function up(address: string, program: ReturnType<typeof run>): Promise<void> {
  for (let tries = 0; tries < 240; tries += 1) {
    if (program.child.exitCode !== null) break;
    const answered = await fetch(address).then(
      (response) => response.status < 500,
      () => false,
    );
    if (answered) return;
    await new Promise((later) => setTimeout(later, 250));
  }
  throw new Error(`${address} did not come up: ${program.output().slice(-4000)}`);
}

async function emptyDatabase(adminUrl: string): Promise<string> {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  try {
    await admin.unsafe('CREATE DATABASE desk_first_run');
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = '/desk_first_run';
  return url.toString();
}

async function webServer(deskPort: number): Promise<{ server: Server; port: number }> {
  const app = createWebApp({ version: 'test', source: diskWebSource(built) });
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url ?? '/';
    if (PROXIED.test(path)) {
      const options = { host: '127.0.0.1', port: deskPort, path, method: incoming.method, headers: incoming.headers };
      const onward = forward(options, (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      });
      onward.on('error', () => outgoing.destroy());
      incoming.pipe(onward);
      return;
    }
    void (async () => {
      const answer = await app.fetch(new Request(new URL(path, 'http://localhost').href));
      outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
      outgoing.end(new Uint8Array(await answer.arrayBuffer()));
    })();
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  return { server, port: Address.parse(server.address()).port };
}

beforeAll(async () => {
  built = await mkdtemp(join(tmpdir(), 'desk-first-run-'));
  await promisify(execFile)(
    'bun',
    ['x', 'vite', 'build', '--config', 'web/vite.config.ts', '--outDir', built, '--emptyOutDir'],
    { cwd: ROOT, env: { ...process.env, NODE_ENV: 'production' } },
  );
  database = await startPostgres();
  const databaseUrl = await emptyDatabase(database.adminUrl);
  const [deskPort, githubPort] = [await freePort(), await freePort()];
  const front = await webServer(deskPort);
  web = front.server;
  origin = `http://localhost:${front.port}`;
  const github = `http://127.0.0.1:${githubPort}`;
  const signIn = { DESK_AUTH_PROVIDER: 'fake', GITHUB_OAUTH_BASE_URL: github, DESK_GITHUB_ORG: 'acme' };
  const provider = run('./scripts/fake-github-oauth.ts', signIn);
  await up(`${github}/user`, provider);
  const desk = run('./src/main.ts', {
    ...signIn,
    DESK_PORT: String(deskPort),
    DESK_DATABASE_URL: databaseUrl,
    DESK_PUBLIC_URL: origin,
    DESK_SESSION_SECRET: 'first-run-session-secret',
    GITHUB_API_BASE_URL: github,
    DESK_GITHUB_ALLOW_MODE: 'org-or-list',
    DESK_BOOTSTRAP_ADMIN_LOGIN: 'alice',
  });
  await up(`http://127.0.0.1:${deskPort}/health`, desk);
  browser = await chromium.launch();
}, 300_000);

afterAll(async () => {
  for (const context of contexts) await context.close();
  await browser?.close();
  for (const child of children) child.kill();
  web?.closeAllConnections();
  web?.close();
  await database?.stop();
  if (built !== '') await rm(built, { recursive: true, force: true });
}, 60_000);

async function anotherBrowser(login: string): Promise<Page> {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) problems.push(message.text());
  });
  await page.goto(`${origin}/today`);
  await page.getByRole('link', { name: /^Sign in with/ }).click();
  await page.getByRole('link', { name: login, exact: true }).click();
  await page.waitForURL(`${origin}/today`);
  return page;
}

const panel = (page: Page) => page.getByTestId('panel-text');

async function says(page: Page, sentence: string): Promise<void> {
  await expect.poll(() => panel(page).innerText(), WAIT).toContain(sentence);
}

async function shows(page: Page, testId: string, text: string): Promise<void> {
  await expect.poll(() => page.getByTestId(testId).innerText(), WAIT).toContain(text);
}

async function peopleOf(page: Page) {
  return Users.parse(await (await page.request.get(`${origin}/api/users`)).json()).users;
}

async function projectKeys(page: Page): Promise<string[]> {
  const answer = await page.request.get(`${origin}/api/projects`);
  return Projects.parse(await answer.json()).projects.map((project) => project.key);
}

async function makeAdmin(page: Page, handle: string): Promise<void> {
  const found = (await peopleOf(page)).find((user) => user.handle === handle);
  const answer = await page.request.patch(`${origin}/api/users/${found?.id}`, {
    headers: { origin },
    data: { role: 'admin' },
  });
  expect(answer.status()).toBe(200);
}

async function signInClient(page: Page, url: string): Promise<string> {
  type Stored = NonNullable<Awaited<ReturnType<OAuthClientProvider['clientInformation']>>>;
  type Issued = NonNullable<Awaited<ReturnType<OAuthClientProvider['tokens']>>>;
  const held: { client?: Stored; tokens?: Issued; verifier?: string; asked?: URL } = {};
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return CALLBACK;
    },
    get clientMetadata() {
      return { client_name: 'Claude Code', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' };
    },
    clientInformation: () => held.client,
    saveClientInformation: (client) => {
      held.client = client;
    },
    tokens: () => held.tokens,
    saveTokens: (tokens) => {
      held.tokens = tokens;
    },
    redirectToAuthorization: (asked) => {
      held.asked = asked;
    },
    saveCodeVerifier: (verifier) => {
      held.verifier = verifier;
    },
    codeVerifier: () => held.verifier ?? '',
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(url), { authProvider: provider });
  const first = transport();
  await expect(new Client({ name: 'Claude Code', version: '1' }).connect(first)).rejects.toBeInstanceOf(
    UnauthorizedError,
  );
  const consent = await page.context().newPage();
  let returned = '';
  await consent.route(`${CALLBACK}**`, (route) => {
    returned = route.request().url();
    return route.fulfill({ contentType: 'text/plain', body: 'Signed in.' });
  });
  await consent.goto(String(held.asked));
  await consent.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect.poll(() => returned, WAIT).toContain('code=');
  await consent.close();
  await first.finishAuth(new URL(returned).searchParams);
  const client = new Client({ name: 'Claude Code', version: '1' });
  await client.connect(transport());
  try {
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    return Who.parse(who.structuredContent).handle;
  } finally {
    await client.close();
  }
}

describe('the first run of an empty desk, with its real server and the fake GitHub', () => {
  test('goes from the empty database to a connected AI client, for whoever comes back and for 2 admins at once', async () => {
    const alice = await anotherBrowser('alice');
    await says(alice, 'What is your product called?');
    const bob = await anotherBrowser('bob');
    await says(bob, 'Nothing reports to this desk yet.');
    await says(bob, 'Alice can connect a program.');
    await makeAdmin(alice, 'bob');

    await alice.getByTestId('project-name-input').fill('Online shop');
    await alice.getByTestId('project-key').fill('SHOP');
    await alice.getByTestId('project-save').click();
    await alice.getByTestId('offer-http').waitFor();
    expect(await projectKeys(alice)).toEqual(['SHOP']);
    await bob.reload();
    await says(bob, 'How do its errors get here?');

    await alice.getByTestId('offer-http').click();
    await alice.getByTestId('issued-source-curl').waitFor();
    await says(bob, 'The first error opens a ticket here.');
    await shows(bob, 'first-error', 'The token cannot be shown again. A new token ends it.');
    expect(await bob.getByTestId('issued-source-token-value').count()).toBe(0);

    await alice.getByTestId('send-test-error').click();
    await says(alice, 'Your first error is in.');
    await says(bob, 'Your first error is in.');
    await expect
      .poll(() => alice.getByTestId('first-ticket').getByRole('link').getAttribute('href'), WAIT)
      .toBe('/tickets/SHOP-1?at=new');
    await shows(alice, 'first-ticket', 'Backlog');
    await alice.getByTestId('issued-source-dismiss').click();

    await shows(alice, 'guide-client', 'Waiting for Claude Code.');
    await alice.getByTestId('copy-client-lines').click();
    const lines = await alice.getByTestId('client-lines').innerText();
    const url = /claude mcp add --transport http desk (\S+)/.exec(lines)?.[1] ?? '';
    expect(url).toBe(`${origin}/mcp`);
    expect(await signInClient(alice, url)).toBe('alice');

    await shows(alice, 'guide-client', 'Claude Code is connected. Ask it: “What needs me on the desk?”');
    await says(alice, '1 thing can still be added.');
    await shows(alice, 'next-steps', 'Repositories');
    const missing = await alice.getByTestId('next-steps').innerText();
    expect(missing).not.toContain('Your AI client');
    expect(missing).not.toContain('People');

    await bob.reload();
    await shows(bob, 'next-steps', 'Your AI client');
    expect(await bob.getByTestId('first-run').count()).toBe(0);
    expect(await peopleOf(bob)).toHaveLength(2);
    expect(problems).toEqual([]);
  }, 180_000);
});
