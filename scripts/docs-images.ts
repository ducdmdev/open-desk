import { mkdirSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { EXAMPLE_PROJECT, FIXED_ERROR, keyOf, reaches, shopTickets, signIn } from '@scripts/example-shop.ts';
import { type Browser, chromium, type Page } from 'playwright';

const base = process.env.DESK_URL ?? 'http://localhost:5185';
const out = 'docs/images';
const LARGEST_BYTES = 200_000;
const VIEWPORT = { width: 1440, height: 900 };

function lateAfternoon(clock: DateUtility): string {
  const hoursAhead = ((17 - clock.now().toZonedDateTimeISO('UTC').hour + 36) % 24) - 12;
  return hoursAhead === 0 ? 'Etc/GMT' : `Etc/GMT${hoursAhead > 0 ? '-' : '+'}${Math.abs(hoursAhead)}`;
}

async function openPage(browser: Browser, login: string, timezoneId: string): Promise<Page> {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    colorScheme: 'light',
    reducedMotion: 'reduce',
    timezoneId,
  });
  const page = await context.newPage();
  await page.goto(`${base}/login`);
  await page.getByTestId('sign-in-github').click();
  await page.getByRole('link', { name: login }).click();
  await page.waitForURL((url) => url.origin === base && !url.pathname.startsWith('/login'));
  return page;
}

function predicted(filter: number, left: number, up: number, corner: number): number {
  if (filter === 1) return left;
  if (filter === 2) return up;
  if (filter === 3) return (left + up) >> 1;
  if (filter !== 4) return 0;
  const near = (value: number) => Math.abs(left + up - corner - value);
  if (near(left) <= near(up) && near(left) <= near(corner)) return left;
  return near(up) <= near(corner) ? up : corner;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const framed = Buffer.alloc(body.length + 8);
  framed.writeUInt32BE(data.length, 0);
  body.copy(framed, 4);
  framed.writeUInt32BE(crc32(body), body.length + 4);
  return framed;
}

function withoutRowFilters(png: Buffer): Buffer {
  const header = png.subarray(16, 29);
  const pixel = header[9] === 6 ? 4 : 3;
  const stride = header.readUInt32BE(0) * pixel;
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT')
      data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(data));
  const plain = Buffer.alloc(rows.length);
  for (let start = 0; start < rows.length; start += stride + 1) {
    for (let x = 1; x <= stride; x += 1) {
      const left = x > pixel ? (plain[start + x - pixel] ?? 0) : 0;
      const up = start > 0 ? (plain[start - stride - 1 + x] ?? 0) : 0;
      const corner = start > 0 && x > pixel ? (plain[start - stride - 1 + x - pixel] ?? 0) : 0;
      plain[start + x] = (rows[start + x] ?? 0) + predicted(rows[start] ?? 0, left, up, corner);
    }
  }
  return Buffer.concat([
    png.subarray(0, 8),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(plain, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function shot(page: Page, path: string, ready: string, name: string): Promise<void> {
  await page.goto(`${base}${path}`);
  await page.getByTestId(ready).first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.evaluate('document.fonts.ready');
  const file = `${out}/${name}.png`;
  const picture = withoutRowFilters(await page.screenshot({ animations: 'disabled' }));
  writeFileSync(file, picture);
  console.log(`${file}: ${Math.round(picture.length / 1000)} KB`);
  if (picture.length > LARGEST_BYTES) throw new Error(`${file} is larger than ${LARGEST_BYTES / 1000} KB`);
}

mkdirSync(out, { recursive: true });
const scope = createScope();
const clock = await scope.resolve(dateUtility);
const browser = await chromium.launch();
try {
  const alice = await signIn(base, 'alice');
  const fixed = keyOf(await shopTickets(alice), FIXED_ERROR);
  await reaches(alice, fixed, 'ready-on-staging');
  const page = await openPage(browser, 'alice', lateAfternoon(clock));
  await shot(page, `/today?project=${EXAMPLE_PROJECT}`, 'today-needs', 'today');
  await shot(page, `/tickets/${fixed}`, 'story', 'ticket');
  await shot(page, `/board?project=${EXAMPLE_PROJECT}`, 'board', 'board');
  await shot(page, `/settings/projects/${EXAMPLE_PROJECT}/sources`, 'panel', 'sources');
} finally {
  await browser.close();
  await scope.dispose();
}
