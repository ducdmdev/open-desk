import { setTimeout as pause } from 'node:timers/promises';
import type { DateUtility } from '@desk/utilities/date.ts';
import { z } from 'zod';

export const EXAMPLE_PROJECT = 'SHOP';
export const FIXED_ERROR = 'stock.reserve';
export const FIXED_VERSION = '2.4.2';
const BROKEN_VERSION = '2.4.1';
const GITHUB_TIME_STEP_MS = 1_000;
const LOOK_AGAIN_MS = 2_000;

export type Answer = { status: number; body: string };
export type Person = (method: string, path: string, data?: object, headers?: Record<string, string>) => Promise<Answer>;

type Place = 'staging' | 'production';

export type ShopVersions = {
  answer(request: Request): Response;
  release(place: Place, version: string): void;
};

export type ExampleShop = {
  base: string;
  fakeGithub: string;
  versionsUrl: string;
  versions: ShopVersions;
  alice: Person;
  bob: Person;
  clock: DateUtility;
};

const Created = z.object({ issued: z.object({ token: z.string() }) });
const Minted = z.object({ plaintext: z.string() });
const Listed = z.object({ tickets: z.array(z.object({ key: z.string(), title: z.string() })) });
const Answered = z.object({ result: z.object({ isError: z.boolean().nullish() }) });
const Revised = z.object({ project: z.object({ revision: z.number() }) });
const Merged = z.object({ merge_commit_sha: z.string() });
const Standing = z.object({ ticket: z.object({ status: z.object({ key: z.string() }) }) });

type Tickets = z.infer<typeof Listed>['tickets'];

type Failure = {
  message: string;
  type: string;
  operation: string;
  service: string;
  code?: string;
  level?: 'fatal';
  version: string;
  hoursAgo: readonly number[];
  stacktrace?: string;
};

const BASKET_TRACE = [
  "TypeError: Cannot read properties of undefined (reading 'total')",
  '    at basketTotal (/app/src/checkout/basket.js:41:18)',
  '    at placeOrder (/app/src/checkout/order.js:88:12)',
  '    at async handle (/app/src/server/routes.js:23:5)',
].join('\n');

const REMINDER_TRACE = [
  'Traceback (most recent call last):',
  '  File "/app/shop/jobs/reminder.py", line 17, in run',
  '  File "/app/shop/models/basket.py", line 21, in total',
  "KeyError: 'price'",
].join('\n');

const STOCK_TRACE = [
  'StockError: Stock could not be reserved',
  '    at reserveStock (/app/src/basket/stock.js:27:11)',
  '    at addToBasket (/app/src/basket/add.js:54:9)',
].join('\n');

const checkout = {
  message: "Cannot read properties of undefined (reading 'total')",
  type: 'TypeError',
  operation: 'POST /checkout',
  service: 'shop-web',
  stacktrace: BASKET_TRACE,
};

const basket = {
  message: 'Stock could not be reserved',
  type: 'StockError',
  code: 'stock.reserve',
  operation: 'POST /basket',
  service: 'shop-web',
  stacktrace: STOCK_TRACE,
};

const FAILURES: readonly Failure[] = [
  { ...checkout, version: '2.4.0', hoursAgo: [150, 126, 103, 78, 56, 41] },
  { ...checkout, version: '2.4.1', hoursAgo: [30, 28, 25, 22, 19, 16, 13, 11, 9, 7, 5, 4, 3, 2, 1, 1] },
  {
    message: 'Card payment timed out',
    type: 'PaymentTimeout',
    code: 'payment.timeout',
    operation: 'POST /pay',
    service: 'shop-web',
    version: '2.4.1',
    hoursAgo: [26, 20, 14, 8, 6, 3],
  },
  {
    message: "'price'",
    type: 'KeyError',
    operation: 'basket.total',
    service: 'shop-worker',
    stacktrace: REMINDER_TRACE,
    version: '2.4.1',
    hoursAgo: [29, 12, 4],
  },
  {
    message: 'Voucher was already used',
    type: 'VoucherError',
    code: 'voucher.used',
    operation: 'POST /basket/voucher',
    service: 'shop-web',
    version: '2.4.0',
    hoursAgo: [52, 33],
  },
  { ...basket, version: '2.4.0', hoursAgo: [144, 120, 117, 97, 93, 73, 70, 68, 50, 46] },
  { ...basket, version: '2.4.1', hoursAgo: [30, 27, 26, 21, 15, 10, 2] },
  {
    message: 'Order confirmation mail could not be sent',
    type: 'MailError',
    operation: 'mail.confirmation',
    service: 'shop-worker',
    level: 'fatal',
    version: '2.4.1',
    hoursAgo: [6],
  },
];

function expectStatus(answer: Answer, allowed: readonly number[], what: string): Answer {
  if (allowed.includes(answer.status)) return answer;
  throw new Error(`${what}: ${answer.status} ${answer.body}`);
}

export function createShopVersions(): ShopVersions {
  const running = new Map<string, string>([
    ['/staging', BROKEN_VERSION],
    ['/production', BROKEN_VERSION],
  ]);
  return {
    answer: (request) => {
      const version = running.get(new URL(request.url).pathname);
      return version === undefined
        ? Response.json({ error: 'not_found' }, { status: 404 })
        : Response.json({ appVersion: version });
    },
    release: (place, version) => {
      running.set(`/${place}`, version);
    },
  };
}

export async function signIn(base: string, login: string): Promise<Person> {
  const cookies = new Map<string, string>();
  const ask = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (name !== undefined && value !== undefined) cookies.set(name, value);
    }
    return response;
  };
  const next = async (url: string): Promise<URL> => {
    const response = await ask(url);
    const location = response.headers.get('location');
    if (location === null)
      throw new Error(`sign-in of ${login} stopped at ${new URL(url).pathname}: ${response.status}`);
    return new URL(location, url);
  };
  const provider = await next(`${base}/api/auth/github/start`);
  provider.pathname = `${provider.pathname}/select`;
  provider.searchParams.set('login', login);
  await next((await next(provider.href)).href);
  return async (method, path, data, headers = {}) => {
    const response = await ask(`${base}${path}`, {
      method,
      headers: { origin: base, 'content-type': 'application/json', ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.text() };
  };
}

async function change(person: Person, method: string, path: string, data: object): Promise<Answer> {
  return expectStatus(await person(method, path, data), [200, 201], `${method} ${path}`);
}

async function source(person: Person, key: string, displayName: string, kind: string): Promise<string | null> {
  const body = { key, displayName, kind, environment: 'production', settings: {} };
  const made = await person('POST', `/api/projects/${EXAMPLE_PROJECT}/error-sources`, body);
  const answer = expectStatus(made, [201, 409], `source ${key}`);
  return answer.status === 201 ? Created.parse(JSON.parse(answer.body)).issued.token : null;
}

async function report(shop: ExampleShop, token: string): Promise<void> {
  for (const { hoursAgo, ...error } of FAILURES) {
    for (const hours of hoursAgo) {
      const occurredAt = shop.clock.now().subtract({ hours, minutes: 3 }).toString();
      const data = { ...error, occurredAt };
      const answer = await shop.alice('POST', '/api/ingest/errors', data, { authorization: `Bearer ${token}` });
      expectStatus(answer, [202], error.message);
    }
  }
}

export async function shopTickets(person: Person): Promise<Tickets> {
  const answer = await person('GET', `/api/tickets?project=${EXAMPLE_PROJECT}&limit=200`);
  return Listed.parse(JSON.parse(expectStatus(answer, [200], 'tickets').body)).tickets;
}

export function keyOf(list: Tickets, words: string): string {
  const found = list.find((ticket) => ticket.title.includes(words));
  if (found === undefined) throw new Error(`no ticket for ${words}`);
  return found.key;
}

async function client(shop: ExampleShop, person: Person, name: string) {
  const minted = await change(person, 'POST', '/api/tokens', { name, ttlDays: 90 });
  const token = Minted.parse(JSON.parse(minted.body)).plaintext;
  return async (tool: string, args: object): Promise<void> => {
    const response = await fetch(`${shop.base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    });
    const { body } = expectStatus({ status: response.status, body: await response.text() }, [200], tool);
    const json =
      body
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice('data: '.length) ?? body;
    if (Answered.parse(JSON.parse(json)).result.isError === true) throw new Error(`${tool}: ${body}`);
  };
}

export async function openExampleShop(shop: ExampleShop): Promise<string | null> {
  const project = {
    key: EXAMPLE_PROJECT,
    name: 'Online shop',
    repos: [{ repo: 'acme/shop', issues: 'off' }],
    replaceStart: true,
  };
  expectStatus(await shop.alice('POST', '/api/projects', project), [201, 409], 'project');
  const token = await source(shop.alice, 'shop-web', 'Shop web', 'http');
  await source(shop.alice, 'shop-api', 'Shop API', 'otlp');
  if (token !== null) await report(shop, token);
  return token;
}

export async function fillExampleShop(shop: ExampleShop): Promise<void> {
  const list = await shopTickets(shop.alice);
  const broken = keyOf(list, 'TypeError');
  const payment = keyOf(list, 'payment.timeout');
  const price = keyOf(list, 'KeyError');
  const voucher = keyOf(list, 'voucher.used');
  const stock = keyOf(list, FIXED_ERROR);

  for (const [key, severity] of [
    [broken, 'S1'],
    [payment, 'S2'],
    [price, 'S3'],
    [voucher, 'S3'],
  ]) {
    await change(shop.bob, 'PATCH', `/api/tickets/${key}`, { severity });
  }
  const feature = await change(shop.alice, 'POST', '/api/tickets', {
    type: 'feature',
    project: 'SHOP',
    title: 'Show the delivery date in the basket',
    summary: 'Customers ask when their order arrives.',
    expectedResult: 'The basket shows the delivery date for the address.',
    acceptanceCriteria: 'The date is shown before the order is placed.',
    assignees: ['alice'],
  });
  const delivery = z.object({ ticket: z.object({ key: z.string() }) }).parse(JSON.parse(feature.body)).ticket.key;
  await change(shop.bob, 'POST', '/api/tickets', {
    type: 'task',
    project: 'SHOP',
    title: 'Move the product pictures to the new file store',
    summary: 'The old store is switched off in March.',
    acceptanceCriteria: 'Every product picture loads from the new store.',
  });
  await change(shop.alice, 'POST', `/api/tickets/${delivery}/status`, { status: 'ready' });
  await change(shop.alice, 'PATCH', `/api/tickets/${stock}`, { severity: 'S2' });
  await change(shop.alice, 'PUT', `/api/tickets/${stock}/assignees`, { assignees: ['alice'] });
  await change(shop.alice, 'POST', `/api/tickets/${stock}/status`, { status: 'ready' });
  await change(shop.alice, 'POST', `/api/tickets/${stock}/status`, { status: 'in-progress' });

  await change(shop.bob, 'PUT', `/api/tickets/${price}/assignees`, { assignees: ['bob'] });
  await change(shop.bob, 'POST', `/api/tickets/${price}/status`, { status: 'ready' });
  await change(shop.bob, 'POST', `/api/tickets/${price}/status`, { status: 'in-progress' });
  await change(shop.bob, 'POST', `/api/tickets/${voucher}/status`, {
    status: 'closed',
    comment: 'The basket asks for a new code now.',
  });

  const own = await client(shop, shop.alice, 'laptop');
  const theirs = await client(shop, shop.bob, 'desktop');
  await own('add_comment', {
    key: broken,
    body: 'The total is read before the basket has loaded. `basketTotal` needs a guard.',
  });
  await theirs('add_comment', {
    key: price,
    body: 'An old basket has no price. I add a default in `basket.py`.',
  });
  await own('add_comment', {
    key: stock,
    body: 'Two baskets take the last piece at once. `reserveStock` needs one step.',
  });
  await own('ask_person', {
    key: payment,
    question: 'The provider answers after 30 seconds. Should the shop wait or retry?',
  });
  await change(shop.bob, 'POST', `/api/tickets/${broken}/comments`, {
    body: 'I can reproduce it with an empty basket.',
  });
  await change(shop.alice, 'PUT', '/api/setup/closed', {});
  await mergeFix(shop, stock);
  await reaches(shop.alice, stock, 'fix-merged');
  shop.versions.release('staging', FIXED_VERSION);
  await reaches(shop.alice, stock, 'ready-on-staging');
}

async function onGithub(shop: ExampleShop, knob: string, data: object): Promise<string> {
  const response = await fetch(`${shop.fakeGithub}/__${knob}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  return expectStatus({ status: response.status, body: await response.text() }, [201], knob).body;
}

async function mergeFix(shop: ExampleShop, key: string): Promise<void> {
  const held = expectStatus(await shop.alice('GET', `/api/projects/${EXAMPLE_PROJECT}`), [200], 'project');
  const { project } = Revised.parse(JSON.parse(held.body));
  const environment = (name: string, statusKey: string | null) => ({
    key: name.toLowerCase(),
    name,
    versionUrl: `${shop.versionsUrl}/${name.toLowerCase()}`,
    versionField: 'appVersion',
    repo: 'acme/shop',
    isClosing: statusKey === null,
    statusKey,
    graceMs: 0,
    pollIntervalMs: 60_000,
    enabled: true,
  });
  await change(shop.alice, 'PUT', `/api/projects/${EXAMPLE_PROJECT}/environments`, {
    revision: project.revision,
    environments: [environment('Staging', 'ready-on-staging'), environment('Production', null)],
  });
  await pause(GITHUB_TIME_STEP_MS);
  const title = `fix: reserve stock in one step (${key})`;
  const pull = Merged.parse(JSON.parse(await onGithub(shop, 'pulls', { title, author: 'alice' })));
  await onGithub(shop, 'tags', { tag: `v${BROKEN_VERSION}` });
  await onGithub(shop, 'tags', { tag: `v${FIXED_VERSION}`, contains: [pull.merge_commit_sha] });
}

export async function reaches(person: Person, key: string, status: string): Promise<void> {
  for (let tries = 0; tries < 120; tries += 1) {
    const answer = await person('GET', `/api/tickets/${key}`);
    if (Standing.parse(JSON.parse(answer.body)).ticket.status.key === status) return;
    await pause(LOOK_AGAIN_MS);
  }
  throw new Error(`${key} did not reach ${status}`);
}
