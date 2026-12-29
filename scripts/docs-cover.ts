import { readFileSync, writeFileSync } from 'node:fs';
import { MARK_GROUND, MARK_LINES, MARK_VIEW } from '@web/theme/mark.ts';
import { Check, GitMerge, type LucideIcon, Sparkles, TriangleAlert } from 'lucide-react';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const NAME = 'open-desk';
const SAYS = ['Errors become tickets.', 'Tickets follow the fix', 'until it is live.'];
const CHART = 'Errors per day on an example ticket';

const DAYS = 36;
const MERGED = 26;
const LIVE = 31;
const ERRORS = [
  2, 1, 1, 3, 1, 2, 4, 2, 3, 5, 3, 4, 6, 5, 7, 9, 6, 10, 8, 12, 11, 17, 20, 28, 33, 30, 35, 32, 28, 34, 31,
];

type Step = { day: number; icon: LucideIcon; tone: string; who: string; does: string };

const STORY: readonly Step[] = [
  { day: 0, icon: TriangleAlert, tone: 'danger', who: 'First error', does: 'opens SHOP-1' },
  { day: 12, icon: Sparkles, tone: 'paper', who: 'Your AI', does: 'finds the cause' },
  { day: MERGED, icon: GitMerge, tone: 'paper', who: 'Fix merged', does: 'still failing' },
  { day: LIVE, icon: Check, tone: 'success', who: 'Fix live', does: 'closes SHOP-1' },
];

const out = 'docs/images/cover.png';
const font = readFileSync(
  'node_modules/@fontsource-variable/schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2',
).toString('base64');

const style = `
${readFileSync('web/src/theme/tokens.css', 'utf8')}
@font-face { font-family: Cover; font-weight: 400 900; src: url(data:font/woff2;base64,${font}); }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { position: relative; width: 1280px; height: 640px; padding: 48px 64px; background: var(--deep);
  color: var(--deep-on); font: 420 22px/28px Cover; letter-spacing: -0.012em; }
header { display: flex; align-items: center; gap: 12px; margin-right: 8px; color: var(--deep-quiet); font-size: 20px; }
header svg { width: 38px; fill: var(--deep-paper); }
header path + path { fill: none; stroke: var(--deep-ink); stroke-width: 2.6; stroke-linecap: round; }
header b { flex: 1; color: var(--deep-on); font-size: 30px; font-weight: 700; letter-spacing: -0.021em; }
h1 { margin-top: 40px; font-size: 70px; font-weight: 650; line-height: 1.12; letter-spacing: -0.037em; }
.days, .story { position: absolute; left: 64px; display: grid; grid-template-columns: repeat(${DAYS}, 24px); gap: 8px; }
.days { bottom: 188px; align-items: end; }
.days i { height: calc(var(--errors) * 9px); min-height: 3px; border-radius: 5px 5px 2px 2px; background: var(--deep-word); }
.days .late { background: var(--deep-danger); }
.days .none { border-radius: 0; }
.story { top: 479px; list-style: none; }
.story li { position: relative; color: var(--deep-quiet); white-space: nowrap; }
.story li:not(:last-child)::before { content: ''; position: absolute; top: 22px; right: -2px; left: 52px; height: 3px;
  background: var(--deep-line); }
.story b { display: block; color: var(--deep-on); font-weight: 650; }
.story span { display: grid; width: 46px; height: 46px; margin-bottom: 13px; place-items: center; border-radius: 50%;
  background: var(--deep-paper); color: var(--deep-ink); }
.story .danger { background: var(--deep-danger); }
.story .success { background: var(--deep-success); }
`;

function look(day: number): string {
  if (day >= LIVE) return 'none';
  return day >= MERGED ? 'late' : 'early';
}

const bars = Array.from(
  { length: DAYS },
  (_, day) => `<i class="${look(day)}" style="--errors: ${ERRORS[day] ?? 0}"></i>`,
);

const steps = STORY.map(({ day, icon, tone, who, does }, at) => {
  const until = STORY[at + 1]?.day ?? DAYS;
  const drawn = renderToStaticMarkup(createElement(icon, { strokeWidth: 2.2 }));
  return `<li style="grid-column: ${day + 1} / ${until + 1}"><span class="${tone}">${drawn}</span><b>${who}</b>${does}</li>`;
});

const cover = `<!doctype html>
<html lang="en" data-theme="light">
<style>${style}</style>
<header>
  <svg viewBox="${MARK_VIEW}"><path d="${MARK_GROUND}" /><path d="${MARK_LINES}" /></svg><b>${NAME}</b>${CHART}
</header>
<h1>${SAYS.join('<br>')}</h1>
<div class="days">${bars.join('')}</div>
<ol class="story">${steps.join('')}</ol>
</html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 2 });
  await page.setContent(cover);
  await page.evaluate("document.fonts.load('1em Cover')");
  const picture = await page.screenshot();
  writeFileSync(out, picture);
  console.log(`${out}: ${Math.round(picture.length / 1000)} KB`);
} finally {
  await browser.close();
}
