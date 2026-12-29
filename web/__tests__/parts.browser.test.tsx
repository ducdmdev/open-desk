import '@web/styles.css';
import { ask, busy, deskBar, done, failed } from '@web/bar.ts';
import { AnswerBar } from '@web/components/answer-bar.tsx';
import { BrokenDialog } from '@web/components/dead-end.tsx';
import { Level } from '@web/components/level.tsx';
import { ClampedMarkdown } from '@web/components/markdown.tsx';
import { applyTheme } from '@web/theme/theme.ts';
import { Awaits } from '@web/ui/awaits.tsx';
import { Button } from '@web/ui/button.tsx';
import { CopyBlock } from '@web/ui/copy-block.tsx';
import { Dialog, DialogContent, DialogTitle } from '@web/ui/dialog.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Under,
} from '@web/ui/dropdown-menu.tsx';
import { Face, Faces } from '@web/ui/face.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Options } from '@web/ui/options.tsx';
import { Row, Rows } from '@web/ui/row.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { CopyScript, ScriptLines } from '@web/ui/script-lines.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { Line, Lines, Say, Sub, Warn } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { When } from '@web/ui/when.tsx';
import { Word } from '@web/ui/word.tsx';
import { type ReactNode, useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { settled } from './axe-checks.ts';

const button = (name: string) => page.getByRole('button', { name, exact: true });
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const box = (name: string) => page.getByRole('menuitemcheckbox', { name, exact: true });
const menu = () => page.getByRole('menu');
const press = (keys: string) => userEvent.keyboard(keys);
const styleOf = (element: Element) => getComputedStyle(element);
const heightOf = (element: Element) => element.getBoundingClientRect().height;

async function focusAndPress(name: string, keys: string) {
  button(name).element().focus();
  await press(keys);
}

beforeEach(async () => {
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('typefaces and sizes', () => {
  test('sets the body in Schibsted Grotesk and code in Spline Sans Mono, served by the desk', async () => {
    await render(
      <p>
        Plain words and <code>SHOP-41</code>
      </p>,
    );
    await document.fonts.ready;
    await document.fonts.load('420 15px "Schibsted Grotesk"');
    await document.fonts.load('500 14px "Spline Sans Mono"');
    const code = document.querySelector('code');

    expect(styleOf(document.body).fontFamily).toContain('Schibsted Grotesk');
    expect(styleOf(document.body).fontWeight).toBe('420');
    expect(styleOf(document.body).fontSize).toBe('15px');
    expect(styleOf(document.body).lineHeight).toBe('23px');
    expect(code === null ? '' : styleOf(code).fontFamily).toContain('Spline Sans Mono');
    const loaded = [...document.fonts].filter((face) => face.status === 'loaded').map((face) => face.family);
    expect(loaded).toEqual(expect.arrayContaining(['Schibsted Grotesk', 'Spline Sans Mono']));
  });

  test('writes proportional figures, in tables too, and figures of one width where a part asks for them', async () => {
    await render(
      <>
        <table>
          <tbody>
            <tr>
              <td>
                <span data-testid="in-table">$0.04 2.14.0 14:02</span>
              </td>
            </tr>
          </tbody>
        </table>
        <span data-testid="in-text">$0.04 2.14.0 14:02</span>
        <span data-testid="ones" className="tabular-nums">
          1111111111
        </span>
        <span data-testid="eights" className="tabular-nums">
          8888888888
        </span>
      </>,
    );
    await document.fonts.load('420 15px "Schibsted Grotesk"');
    const width = (id: string) => page.getByTestId(id).element().getBoundingClientRect().width;

    expect(styleOf(page.getByTestId('in-table').element()).fontVariantNumeric).toBe('normal');
    expect(width('in-table')).toBeCloseTo(width('in-text'), 1);
    expect(width('ones')).toBeCloseTo(width('eights'), 1);
  });

  test('makes a control 40 px, a compact one 34 and a menu entry 37', async () => {
    await render(
      <>
        <Button>Save</Button>
        <Button size="sm">Compact</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">Entries</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Mute</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>,
    );

    expect(heightOf(button('Save').element())).toBeCloseTo(40, 1);
    expect(heightOf(button('Compact').element())).toBeCloseTo(34, 1);
    await focusAndPress('Entries', '{Enter}');
    await expect.element(item('Mute')).toBeVisible();
    expect(heightOf(item('Mute').element())).toBeCloseTo(37, 1);
  });
});

describe('Button on the page and on the panel', () => {
  test('writes a text button as a link, and underlines no button that carries an icon or opens something', async () => {
    await render(
      <>
        <Button variant="text">Use a token</Button>
        <Button variant="text" aria-expanded={false}>
          The general rules
        </Button>
        <Button variant="text">
          <svg aria-hidden="true" />
          Show all
        </Button>
      </>,
    );
    const lineOf = (name: string) => styleOf(button(name).element()).textDecorationLine;

    expect(lineOf('Use a token')).toBe('underline');
    expect(lineOf('The general rules')).toBe('none');
    expect(lineOf('Show all')).toBe('none');
    expect(styleOf(button('Use a token').element()).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(heightOf(button('Use a token').element())).toBeLessThan(34);
  });

  test('gives the panel its two buttons and a white focus ring', async () => {
    await render(
      <div data-tone="deep" className="bg-deep p-4">
        <Button variant="deep">Load it again</Button>
        <Button variant="deep-outline">Copy prompt</Button>
      </div>,
    );
    const filled = styleOf(button('Load it again').element());
    const outlined = styleOf(button('Copy prompt').element());
    await userEvent.unhover(button('Copy prompt'));

    await userEvent.tab();

    await expect.element(button('Load it again')).toHaveFocus();
    expect(filled.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
    await expect.poll(() => filled.outlineColor).toBe('rgb(255, 255, 255)');
    expect(outlined.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(outlined.color).toBe('rgb(255, 255, 255)');
    expect(outlined.borderTopStyle).toBe('solid');
    expect(outlined.borderTopColor).not.toBe('rgba(0, 0, 0, 0)');
  });

  test('sends the form around it only when it says that it does', async () => {
    const sent: string[] = [];
    await render(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          sent.push('sent');
        }}
      >
        <input aria-label="Name" />
        <input aria-label="Key" />
        <Button variant="text">Look</Button>
        <Button type="submit">Send</Button>
      </form>,
    );

    await button('Look').click();
    expect(sent).toEqual([]);
    await button('Send').click();
    expect(sent).toEqual(['sent']);
    await page.getByRole('textbox', { name: 'Key' }).click();
    await press('{Enter}');
    expect(sent).toEqual(['sent', 'sent']);
    await userEvent.unhover(button('Send'));
  });
});

function Moving() {
  const [status, setStatus] = useState('In review');
  const items = ['In progress', 'In review', 'Closed'].map((name) => (
    <DropdownMenuItem key={name} checked={name === status} onSelect={() => setStatus(name)}>
      {name}
    </DropdownMenuItem>
  ));
  return (
    <>
      <p>
        It is{' '}
        <Word what="status" items={items}>
          {status}
        </Word>
        .
      </p>
      <div data-tone="deep" className="bg-deep p-4">
        <Word what="severity" items={<DropdownMenuItem>S2</DropdownMenuItem>}>
          S1
        </Word>
      </div>
    </>
  );
}

describe('Word', () => {
  test('says the value, opens the choices from the keyboard and gets the focus back', async () => {
    await render(<Moving />);
    const word = button('In review, change status');
    await expect.element(word).toHaveAttribute('title', 'Change status');

    word.element().focus();
    await press('{Enter}');

    await expect.element(menu()).toHaveAccessibleName('In review, change status');
    await expect.element(choice('In review')).toHaveAttribute('aria-checked', 'true');
    await press('{End}');
    await press('{Enter}');

    await expect.element(button('Closed, change status')).toHaveFocus();
    await expect.poll(() => menu().query()).toBeNull();
  });

  test('is underlined in the accent on the page and in white on the panel', async () => {
    await render(<Moving />);
    const onPage = styleOf(button('In review, change status').element());
    const onPanel = styleOf(button('S1, change severity').element());

    expect(onPage.textDecorationLine).toBe('underline');
    expect(onPanel.textDecorationLine).toBe('underline');
    expect(onPanel.color).toBe('rgb(255, 255, 255)');
    expect(onPage.textDecorationColor).not.toBe(onPanel.textDecorationColor);
  });
});

function Entries({ moved }: { moved: string[] }) {
  const [labels, setLabels] = useState<readonly string[]>(['checkout']);
  const toggle = (label: string) =>
    setLabels((current) =>
      current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label],
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline">Entries</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem hint="It still counts, but stays quiet">Mute</DropdownMenuItem>
        <DropdownMenuItem count={1204}>Unassigned</DropdownMenuItem>
        <DropdownMenuGroup label="Labels">
          {['checkout', 'basket'].map((label) => (
            <DropdownMenuItem key={label} stay checked={labels.includes(label)} onSelect={() => toggle(label)}>
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <Under label="Move to another project">
          <DropdownMenuItem onSelect={() => moved.push('Online shop')}>Online shop</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => moved.push('Store kiosk')}>Store kiosk</DropdownMenuItem>
        </Under>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

describe('menu entries', () => {
  test('describe themselves with their hint, name their count and group under a label', async () => {
    await render(<Entries moved={[]} />);

    await focusAndPress('Entries', '{Enter}');

    await expect.element(item('Mute')).toHaveAccessibleDescription('It still counts, but stays quiet');
    await expect.element(item('Unassigned 1,204')).toBeVisible();
    await expect.element(page.getByRole('group', { name: 'Labels' })).toBeVisible();
    await expect.element(box('checkout')).toHaveAttribute('aria-checked', 'true');
    await expect.element(box('basket')).toHaveAttribute('aria-checked', 'false');
  });

  test('keep the menu open while several are chosen', async () => {
    await render(<Entries moved={[]} />);
    await focusAndPress('Entries', '{Enter}');

    await box('basket').click();
    await box('checkout').click();

    await expect.element(box('basket')).toHaveAttribute('aria-checked', 'true');
    await expect.element(box('checkout')).toHaveAttribute('aria-checked', 'false');
    await expect.element(menu()).toBeVisible();
    await press('{Escape}');
    await expect.poll(() => menu().query()).toBeNull();
    await expect.element(button('Entries')).toHaveFocus();
  });

  test('open a menu inside a menu beside it on a wide screen', async () => {
    const moved: string[] = [];
    await render(<Entries moved={moved} />);
    await focusAndPress('Entries', '{Enter}');
    await expect.element(item('Mute')).toHaveFocus();

    await press('{End}');
    await press('{ArrowRight}');

    await expect.element(item('Online shop')).toHaveFocus();
    expect(menu().all()).toHaveLength(2);
    await press('{ArrowDown}');
    await press('{Enter}');

    await expect.poll(() => menu().query()).toBeNull();
    expect(moved).toEqual(['Store kiosk']);
  });

  test('open it in its place on a phone, and bring it into view', async () => {
    await page.viewport(375, 340);
    const moved: string[] = [];
    await render(<Entries moved={moved} />);
    await focusAndPress('Entries', '{Enter}');
    const under = item('Move to another project');
    await expect.element(under).toHaveAttribute('aria-expanded', 'false');

    await press('{End}');
    await press('{Enter}');

    await expect.element(under).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByRole('group', { name: 'Move to another project' })).toBeVisible();
    expect(menu().all()).toHaveLength(1);
    const shown = menu().element().getBoundingClientRect();
    expect(item('Store kiosk').element().getBoundingClientRect().bottom).toBeLessThanOrEqual(shown.bottom);
    await item('Store kiosk').click();

    await expect.poll(() => menu().query()).toBeNull();
    expect(moved).toEqual(['Store kiosk']);
  });
});

describe('Fold', () => {
  test('keeps something rare behind its name, with a note while it is closed', async () => {
    await render(
      <Fold title="Why, and by which model" note="AI guess, high confidence">
        <p>The basket is empty.</p>
      </Fold>,
    );
    const title = button('Why, and by which model');
    await expect.element(title).toHaveAttribute('aria-expanded', 'false');
    await expect.element(page.getByText('AI guess, high confidence')).toBeVisible();
    expect(page.getByText('The basket is empty.').query()).toBeNull();

    await title.click();

    await expect.element(title).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByText('The basket is empty.')).toBeVisible();
    expect(page.getByText('AI guess, high confidence').query()).toBeNull();
    await title.click();
    expect(page.getByText('The basket is empty.').query()).toBeNull();
  });

  test('opens for a mistake inside, and only the reader closes it again', async () => {
    function Refusing() {
      const [mistakes, setMistakes] = useState(0);
      const [wrong, setWrong] = useState(false);
      const save = () => {
        setMistakes(mistakes + 1);
        setWrong(true);
      };
      return (
        <>
          <Button onClick={save}>Save</Button>
          <Button onClick={() => setWrong(false)}>Correct</Button>
          <Fold title="Field and timing" reveal={wrong ? mistakes : 0}>
            <p>Minutes between questions</p>
          </Fold>
        </>
      );
    }
    await render(<Refusing />);
    const title = button('Field and timing');
    const inside = () => page.getByText('Minutes between questions').query();
    expect(inside()).toBeNull();

    await button('Save').click();
    await expect.element(title).toHaveAttribute('aria-expanded', 'true');
    await button('Correct').click();
    await expect.element(title).toHaveAttribute('aria-expanded', 'true');
    await title.click();
    await button('Correct').click();
    expect(inside()).toBeNull();

    await button('Save').click();

    await expect.element(title).toHaveAttribute('aria-expanded', 'true');
  });
});

function Listed({ answered }: { answered: string[] }) {
  return (
    <MemoryRouter>
      <Routes>
        <Route
          path="/"
          element={
            <>
              <Heading note="The first rule that fits decides." actions={<Button>Add rule</Button>}>
                Needs a person
              </Heading>
              <Rows>
                <Row
                  to="/tickets/SHOP-41"
                  level={<Level value="S1" />}
                  title="Checkout fails for guests"
                  meta={<span>SHOP-41</span>}
                  actions={<Button onClick={() => answered.push('review')}>Review</Button>}
                >
                  <p>170 errors in 24 h.</p>
                </Row>
              </Rows>
            </>
          }
        />
        <Route path="/tickets/:key" element={<p>The ticket page</p>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('Heading and Row', () => {
  test('give a part its heading, note and action', async () => {
    await render(<Listed answered={[]} />);

    await expect.element(page.getByRole('heading', { level: 2, name: 'Needs a person' })).toBeVisible();
    await expect.element(page.getByText('The first rule that fits decides.')).toBeVisible();
    await expect.element(button('Add rule')).toBeVisible();
  });

  test('link the whole row from its title and leave its actions to be pressed', async () => {
    const answered: string[] = [];
    await render(<Listed answered={answered} />);
    await expect.element(page.getByRole('link', { name: 'Checkout fails for guests' })).toBeVisible();

    await button('Review').click();
    expect(answered).toEqual(['review']);
    expect(page.getByText('The ticket page').query()).toBeNull();

    await userEvent.click(page.getByRole('listitem'));

    await expect.element(page.getByText('The ticket page')).toBeVisible();
  });

  test('show keyboard focus on the row, not on the title alone', async () => {
    await render(<Listed answered={[]} />);
    await expect.element(page.getByRole('link', { name: 'Checkout fails for guests' })).toBeVisible();
    const row = page.getByRole('listitem').element();
    expect(styleOf(row).outlineStyle).toBe('none');

    button('Add rule').element().focus();
    await userEvent.tab();

    await expect.element(page.getByRole('link', { name: 'Checkout fails for guests' })).toHaveFocus();
    expect(styleOf(row).outlineStyle).toBe('solid');
  });

  test('keep the actions of a row quiet until somebody goes to the row or to one of them', async () => {
    await render(
      <>
        <p>Elsewhere</p>
        <span className="bg-surface-active text-ink-quiet">Quiet</span>
        <span className="bg-line text-ink">Loud</span>
        <Rows>
          <Row
            title="Claude Code"
            actions={
              <>
                <Button variant="ghost" size="sm">
                  End it
                </Button>
                <Button variant="ghost" size="icon" aria-label="More for it">
                  <span aria-hidden>…</span>
                </Button>
              </>
            }
          >
            <p>Used 6 min ago.</p>
          </Row>
        </Rows>
      </>,
    );
    const quiet = styleOf(page.getByText('Quiet', { exact: true }).element());
    const loud = styleOf(page.getByText('Loud', { exact: true }).element());
    const end = button('End it').element();
    const more = button('More for it').element();
    const looks = () => ({
      color: styleOf(end).color,
      fill: styleOf(end).backgroundColor,
      icon: styleOf(more).opacity,
    });
    const bare = 'rgba(0, 0, 0, 0)';

    await userEvent.hover(page.getByText('Elsewhere'));
    await expect.poll(looks).toEqual({ color: quiet.color, fill: bare, icon: '0.75' });

    await userEvent.hover(page.getByText('Used 6 min ago.'));
    await expect.poll(looks).toEqual({ color: loud.color, fill: quiet.backgroundColor, icon: '1' });
    expect(styleOf(more).backgroundColor).toBe(bare);

    await userEvent.hover(end);
    await expect.poll(looks).toEqual({ color: loud.color, fill: loud.backgroundColor, icon: '1' });

    await userEvent.hover(page.getByText('Elsewhere'));
    end.focus();
    await userEvent.tab();
    await userEvent.tab({ shift: true });
    await expect.element(button('End it')).toHaveFocus();
    await expect.poll(looks).toEqual({ color: loud.color, fill: quiet.backgroundColor, icon: '0.75' });
    await userEvent.tab();
    await expect.poll(() => styleOf(more).opacity).toBe('1');

    await page.viewport(390, 844);
    await userEvent.click(page.getByText('Elsewhere'));
    await expect.poll(looks).toEqual({ color: loud.color, fill: quiet.backgroundColor, icon: '0.75' });
  });
});

describe('Hint', () => {
  test('interrupts only when it refuses, and marks each tone with its own icon', async () => {
    await render(
      <>
        <Hint>Calm.</Hint>
        <Hint tone="warning">Warned.</Hint>
        <Hint tone="danger">Refused.</Hint>
        <Hint tone="good">Done.</Hint>
      </>,
    );
    const icons = ['Calm.', 'Warned.', 'Refused.', 'Done.'].map((words) =>
      page.getByText(words).element().parentElement?.querySelector('svg')?.getAttribute('class'),
    );

    await expect.element(page.getByRole('alert')).toHaveTextContent('Refused.');
    expect(page.getByRole('alert').all()).toHaveLength(1);
    expect(new Set(icons.map((classes) => classes?.split(' ')[1])).size).toBe(4);
  });
});

describe('CopyBlock', () => {
  test('shows the lines as they are copied, says what happened and rings a secret', async () => {
    await render(
      <>
        <CopyBlock label="the commands" value={'claude mcp add desk\nclaude mcp login desk'} testId="plain" />
        <CopyBlock label="the token" secret value="dsk_sample_token" testId="secret" />
        <AnswerBar />
      </>,
    );

    await button('Copy the commands').click();

    await expect.element(page.getByText(/^(Copied\.|Not copied\. Select the text and copy it\.)$/)).toBeVisible();
    expect(page.getByTestId('plain').element().querySelector('pre')?.textContent).toBe(
      'claude mcp add desk\nclaude mcp login desk',
    );
    expect(styleOf(page.getByTestId('plain').element()).outlineStyle).toBe('none');
    expect(styleOf(page.getByTestId('secret').element()).outlineStyle).toBe('solid');
  });
});

describe('lines to copy with one button', () => {
  const LINES = 'claude mcp add desk https://desk.example.com/mcp\nclaude mcp login desk';
  const written: string[] = [];
  let refuse = false;

  beforeEach(() => {
    written.length = 0;
    refuse = false;
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (text: string) => {
        if (refuse) throw new Error('refused');
        written.push(text);
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator.clipboard, 'writeText');
    window.getSelection()?.removeAllRanges();
  });

  async function openScript(onCopy: (worked: boolean) => void = () => undefined) {
    await render(
      <>
        <CopyScript label="What to run" name="Copy both lines" text={LINES} testId="script" onCopy={onCopy}>
          Run them in a terminal.
        </CopyScript>
        <ScriptLines label="The file" file secret testId="file" text={`{\n  "a": "${'x'.repeat(200)}"\n}`} />
        <AnswerBar />
      </>,
    );
  }

  test('copy exactly the lines and say that they were copied', async () => {
    const worked: boolean[] = [];
    await openScript((result) => worked.push(result));

    await button('Copy both lines').click();

    await expect.element(button('Copied')).toBeVisible();
    await expect.element(page.getByText('Copied.')).toBeVisible();
    expect(written).toEqual([LINES]);
    expect(worked).toEqual([true]);
    expect(page.getByTestId('script').element().textContent?.trimEnd()).toBe(LINES);
  });

  test('are selected when the browser refuses to copy them', async () => {
    refuse = true;
    const worked: boolean[] = [];
    await openScript((result) => worked.push(result));

    await button('Copy both lines').click();

    await expect.element(page.getByText('Not copied. Select the text and copy it.')).toBeVisible();
    expect(window.getSelection()?.toString().trimEnd()).toBe(LINES);
    expect(worked).toEqual([false]);
  });

  test('keep a file as it is written, scrolled by the keyboard, and ring a secret', async () => {
    await page.viewport(390, 844);
    await openScript();
    const file = page.getByRole('group', { name: 'The file' }).element();

    expect(styleOf(file).overflowX).toBe('auto');
    expect(file.scrollWidth).toBeGreaterThan(file.clientWidth);
    expect(file.getAttribute('tabindex')).toBe('0');
    expect(styleOf(file).outlineStyle).toBe('solid');
    expect(styleOf(page.getByTestId('script').element()).outlineStyle).toBe('none');
    expect(page.getByTestId('script').element().getAttribute('tabindex')).toBeNull();
  });
});

describe('Awaits', () => {
  test('says what it waits for beside a breathing dot', async () => {
    await render(<Awaits>Waiting for Claude Code.</Awaits>);
    const line = page.getByText('Waiting for Claude Code.');

    await expect.element(line).toBeVisible();
    const dot = line.element().previousElementSibling;
    expect(dot?.getAttribute('aria-hidden')).toBe('true');
    expect(dot === null || dot === undefined ? '' : styleOf(dot).animationName).toBe('breathe');
  });
});

function Ticked() {
  const [on, setOn] = useState(false);
  return (
    <>
      <Tick checked={on} onChange={setOn} hint="The desk drops new ones.">
        Ignore errors like this
      </Tick>
      <Tick checked={false} onChange={setOn} disabled>
        Locked
      </Tick>
    </>
  );
}

describe('Tick', () => {
  test('is a checkbox that its label toggles and its hint describes', async () => {
    await render(<Ticked />);
    const tick = page.getByRole('checkbox', { name: 'Ignore errors like this' });
    await expect.element(tick).toHaveAccessibleDescription('The desk drops new ones.');

    await page.getByText('Ignore errors like this').click();

    await expect.element(tick).toHaveAttribute('aria-checked', 'true');
    await expect.element(page.getByRole('checkbox', { name: 'Locked' })).toBeDisabled();
  });
});

function Hiding() {
  const [value, setValue] = useState<'standard' | 'strict' | 'off'>('standard');
  return (
    <Options
      label="What the desk hides"
      value={value}
      onChange={setValue}
      options={[
        { value: 'standard', name: 'Standard', hint: 'Keys and e-mail addresses.' },
        { value: 'strict', name: 'Healthcare, Germany', hint: 'Also names and dates.' },
        { value: 'off', name: 'Off', hint: 'Only passwords and keys.', disabled: true },
      ]}
    />
  );
}

describe('Options', () => {
  test('are radio buttons that carry their consequence', async () => {
    await render(<Hiding />);
    const radio = (name: string) => page.getByRole('radio', { name, exact: true });

    await expect.element(page.getByRole('radiogroup', { name: 'What the desk hides' })).toBeVisible();
    await expect.element(radio('Healthcare, Germany')).toHaveAccessibleDescription('Also names and dates.');
    await page.getByText('Also names and dates.').click();
    await expect.element(radio('Healthcare, Germany')).toBeChecked();

    radio('Healthcare, Germany').element().focus();
    await press('{ArrowDown>}');
    await expect.element(radio('Standard')).toHaveFocus();
    await press('{/ArrowDown}');

    await expect.element(radio('Standard')).toBeChecked();
    await expect.element(radio('Off')).toBeDisabled();
  });
});

function Saving({ saved }: { saved: string[] }) {
  const [name, setName] = useState('Online shop');
  const [kept, setKept] = useState('Online shop');
  const [busy, setBusy] = useState(false);
  return (
    <>
      <input aria-label="Name" value={name} onChange={(event) => setName(event.target.value)} />
      <SaveBar
        changed={name !== kept}
        saving={busy}
        onSave={() => {
          saved.push(name);
          setBusy(true);
          setKept(kept);
        }}
        onDiscard={() => setName(kept)}
      />
      <Button onClick={() => setBusy(false)}>Answer</Button>
    </>
  );
}

describe('SaveBar', () => {
  test('stands only while something changed, discards, and shows that it saves', async () => {
    const saved: string[] = [];
    await render(<Saving saved={saved} />);
    const field = page.getByRole('textbox', { name: 'Name' });
    expect(button('Save').query()).toBeNull();

    await field.fill('Shop');
    await button('Discard').click();

    await expect.element(field).toHaveValue('Online shop');
    expect(button('Save').query()).toBeNull();

    await field.fill('Shop');
    await button('Save').click();

    expect(saved).toEqual(['Shop']);
    await expect.element(button('Save')).toHaveAttribute('aria-busy', 'true');
    await expect.element(button('Discard')).toBeDisabled();
  });
});

describe('Wait', () => {
  test('says that it loads and breathes grey lines that rest with reduced motion', async () => {
    await render(<Wait rows={3} />);
    const holder = page.getByText('Loading').element().parentElement;
    const lines = () => [...(holder?.querySelectorAll('[aria-hidden]') ?? [])];

    expect(holder?.getAttribute('aria-busy')).toBe('true');
    expect(lines()).toHaveLength(3);
    expect(lines().map((line) => styleOf(line).animationName)).toEqual(['breathe', 'breathe', 'breathe']);
    expect(new Set(lines().map((line) => line.getBoundingClientRect().width)).size).toBe(3);

    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    try {
      expect(lines().map((line) => styleOf(line).animationName)).toEqual(['none', 'none', 'none']);
    } finally {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    }
  });
});

describe('marks', () => {
  test('a level says its meaning and S1 stands out solid', async () => {
    await render(
      <>
        <Level value="S1" />
        <Level value="S3" />
        <Level value={null} />
      </>,
    );

    await expect.element(page.getByTitle('S1, outage or data loss')).toHaveTextContent('S1');
    await expect.element(page.getByTitle('S3, there is a way around')).toHaveTextContent('S3');
    expect(page.getByTitle(/^S\d/).all()).toHaveLength(2);
    expect(styleOf(page.getByTitle('S1, outage or data loss').element()).backgroundColor).not.toBe(
      styleOf(page.getByTitle('S3, there is a way around').element()).backgroundColor,
    );
  });

  test('faces show initials, you in the deep tone and the desk quiet', async () => {
    await render(
      <>
        <Face name="Bob Miller" />
        <Faces
          people={[
            { name: 'Anna Novak', kind: 'you' },
            { name: 'Bob Miller' },
            { name: 'Dana Fischer' },
            { name: 'acme desk', kind: 'desk' },
          ]}
        />
      </>,
    );
    const face = (title: string) => page.getByTitle(title, { exact: true }).first().element();

    expect(face('Bob Miller').textContent).toBe('BM');
    expect(page.getByText('You, Bob Miller, Dana Fischer and acme desk').query()).not.toBeNull();
    expect(page.getByText('+2').query()).not.toBeNull();
    expect(styleOf(face('You')).backgroundColor).not.toBe(styleOf(face('Bob Miller')).backgroundColor);
    expect(styleOf(face('You')).color).toBe('rgb(255, 255, 255)');
    expect(page.getByTitle('Dana Fischer', { exact: true }).query()).toBeNull();
  });

  test('a time says how long ago and keeps the exact moment as its title', async () => {
    await render(<When at="2026-12-25T09:00:00.000Z" now="2026-12-25T12:00:00.000Z" />);
    const time = page.getByText('3 h ago');

    await expect.element(time).toHaveAttribute('datetime', '2026-12-25T09:00:00.000Z');
    await expect.element(time).toHaveAttribute('title', expect.stringMatching(/^25 Dec \d\d:\d\d$/));
  });
});

describe('Textarea', () => {
  test('grows with its text, whether typed or set', async () => {
    function Writing() {
      const [text, setText] = useState('');
      return (
        <div className="w-80">
          <Textarea aria-label="Comment" value={text} onChange={(event) => setText(event.target.value)} />
          <Button onClick={() => setText(Array.from({ length: 12 }, (_, line) => `line ${line}`).join('\n'))}>
            Fill
          </Button>
        </div>
      );
    }
    await render(<Writing />);
    const field = page.getByRole('textbox', { name: 'Comment' });
    const empty = heightOf(field.element());

    await field.fill('one\ntwo\nthree\nfour\nfive\nsix');
    const typed = heightOf(field.element());
    await button('Fill').click();

    expect(typed).toBeGreaterThan(empty + 40);
    await expect.poll(() => heightOf(field.element())).toBeGreaterThan(typed + 80);
    expect(field.element().scrollHeight).toBeLessThanOrEqual(field.element().clientHeight);
    await field.fill('');
    expect(heightOf(field.element())).toBe(empty);
  });

  test('does not move the page while somebody types in a long text at its end', async () => {
    await page.viewport(800, 600);
    await render(
      <div>
        <div style={{ height: 900 }} />
        <Textarea
          aria-label="Notes"
          defaultValue={Array.from({ length: 40 }, (_, line) => `line ${line}`).join('\n')}
        />
      </div>,
    );
    const field = page.getByRole('textbox', { name: 'Notes' });
    await expect.poll(() => heightOf(field.element())).toBeGreaterThan(600);
    window.scrollTo(0, document.documentElement.scrollHeight);
    const before = window.scrollY;
    const node = field.element();
    if (!(node instanceof HTMLTextAreaElement)) throw new Error('not a textarea');
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);

    await press('x');

    expect(before).toBeGreaterThan(0);
    expect(window.scrollY).toBe(before);
  });

  test('grows again when its width changes and hands on its ref', async () => {
    let node: HTMLTextAreaElement | null = null;
    await render(
      <div data-testid="frame" className="w-96">
        <Textarea
          aria-label="Rules"
          ref={(element) => {
            node = element;
          }}
          defaultValue={'Run the tests before every pull request and say what you ran. '.repeat(6)}
        />
      </div>,
    );
    const field = page.getByRole('textbox', { name: 'Rules' });
    const wide = heightOf(field.element());

    page.getByTestId('frame').element().setAttribute('style', 'width: 12rem');

    await expect.poll(() => heightOf(field.element())).toBeGreaterThan(wide + 40);
    expect(node).toBe(field.element());
  });
});

function Desk({ children, open = false }: { children?: ReactNode; open?: boolean }) {
  return (
    <>
      <button type="button">Before</button>
      {children}
      {open ? (
        <Dialog open>
          <DialogContent data-testid="above" aria-describedby={undefined}>
            <DialogTitle>New ticket</DialogTitle>
            <input aria-label="Title" />
          </DialogContent>
        </Dialog>
      ) : null}
      <AnswerBar />
    </>
  );
}

const question = (name: string) => page.getByRole('alertdialog', { name });
const region = () => {
  const found = document.querySelector('[data-bar-region]');
  if (found === null) throw new Error('no bar region');
  return found;
};
const rectOf = (element: Element) => element.getBoundingClientRect();
const meet = (first: DOMRect, second: DOMRect) =>
  first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;

describe('the bar', () => {
  afterEach(() => deskBar.reset());

  test('says what is done to a screen reader and goes by itself', async () => {
    await render(<Desk />);
    button('Before').element().focus();

    done('Copied.');

    await expect.element(page.getByRole('status').getByText('Copied.')).toBeVisible();
    await expect.element(button('Before')).toHaveFocus();
    await expect.poll(() => page.getByText('Copied.').query(), { timeout: 10_000 }).toBeNull();
  });

  test('offers Undo with what is done', async () => {
    let undone = 0;
    await render(<Desk />);
    done('SHOP-2 is in review now.', () => {
      undone += 1;
    });

    await button('Undo').click();

    expect(undone).toBe(1);
    await expect.poll(() => page.getByText('SHOP-2 is in review now.').query()).toBeNull();
  });

  test('says that something is on its way until what comes next', async () => {
    await render(<Desk />);

    busy('Saving');
    await expect.element(page.getByRole('status')).toHaveTextContent('Saving');
    expect(page.getByRole('button', { name: 'Close' }).query()).toBeNull();
    done('Saved.');

    await expect.element(page.getByRole('status')).toHaveTextContent('Saved.');
    expect(page.getByText('Saving').query()).toBeNull();
  });

  test('a failure with a way on takes the focus, and Escape gives it back', async () => {
    const answered: string[] = [];
    await render(<Desk />);
    button('Before').element().focus();

    failed('Not saved.', { name: 'Try again', main: true, run: () => answered.push('again') });

    await expect.element(question('Not saved.')).toBeVisible();
    await expect.element(button('Try again')).toHaveFocus();
    await press('{Escape}');
    await expect.poll(() => question('Not saved.').query()).toBeNull();
    await expect.element(button('Before')).toHaveFocus();
    expect(answered).toEqual([]);
  });

  test.each([
    ['Leave without saving?', 'Leave', 'Stay'],
    ['This closes 3 tickets and more than fits beside them.', 'Save and close', 'Keep editing'],
  ])('keeps the answers side by side on a phone: %s', async (text, yes, no) => {
    await page.viewport(390, 844);
    await render(<Desk />);

    ask(text, { name: yes, run: () => undefined }, { name: no, main: true, run: () => undefined });

    await expect.element(question(text)).toBeVisible();
    await settled();
    const first = button(yes).element().getBoundingClientRect();
    const second = button(no).element().getBoundingClientRect();
    expect(second.top).toBe(first.top);
    expect(second.left).toBeGreaterThan(first.right);
  });

  test('a failure leaves the focus in a field somebody types in', async () => {
    await render(
      <Desk>
        <input aria-label="Comment" />
      </Desk>,
    );
    const field = page.getByRole('textbox', { name: 'Comment' });
    field.element().focus();

    failed('Not saved.', { name: 'Try again', main: true, run: () => undefined });

    await expect.element(question('Not saved.')).toBeVisible();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Not saved.');
    await expect.element(field).toHaveFocus();
  });

  test('a failure without a way on is said and stays until it is closed', async () => {
    await render(<Desk />);
    button('Before').element().focus();

    failed('Not copied. Select the text and copy it.');

    await expect.element(page.getByRole('alert')).toHaveTextContent('Not copied.');
    await expect.element(button('Before')).toHaveFocus();
    await button('Close').click();
    await expect.poll(() => page.getByRole('alert').query()).toBeNull();
  });

  test('keeps its × beside the first line, however long the sentence is', async () => {
    await page.viewport(390, 844);
    await render(<Desk />);
    const sentence = 'The GitHub App does not see acme/office. Ask somebody to add it there, then read it again.';

    failed(sentence);

    const words = page.getByRole('alert').getByText(sentence);
    await expect.element(words).toBeVisible();
    const text = rectOf(words.element());
    const close = rectOf(button('Close').element());
    expect(text.height).toBeGreaterThan(40);
    expect(close.top).toBeLessThan(text.top + 8);
    expect(close.left).toBeGreaterThanOrEqual(text.right);
  });

  test('a question stays until it is answered, and Escape stands for the safe answer', async () => {
    const answered: string[] = [];
    await render(<Desk />);
    button('Before').element().focus();
    const leave = () =>
      ask(
        'Leave without saving?',
        { name: 'Leave', run: () => answered.push('leave') },
        { name: 'Stay', main: true, escape: true, run: () => answered.push('stay') },
      );

    leave();
    await expect.element(button('Stay')).toHaveFocus();
    await press('{Escape}');
    await expect.poll(() => question('Leave without saving?').query()).toBeNull();
    leave();
    await button('Leave').click();

    expect(answered).toEqual(['stay', 'leave']);
    await expect.element(button('Before')).toHaveFocus();
  });

  test('a question stands above an open dialog, is reached by keys and leaves the dialog open', async () => {
    const answered: string[] = [];
    await render(<Desk open />);
    await expect.element(page.getByTestId('above')).toBeVisible();
    page.getByRole('textbox', { name: 'Title' }).element().focus();

    ask('Discard it?', { name: 'Discard', run: () => answered.push('discard') });
    await expect.element(question('Discard it?')).toBeVisible();
    await expect.element(page.getByRole('textbox', { name: 'Title' })).toHaveFocus();
    await press('{Tab}');
    await expect.element(question('Discard it?')).toHaveFocus();
    await press('{Tab}');
    await expect.element(button('Discard')).toHaveFocus();
    await press('{Escape}');
    await expect.poll(() => question('Discard it?').query()).toBeNull();
    await expect.element(page.getByTestId('above')).toBeVisible();
    await expect.element(page.getByRole('textbox', { name: 'Title' })).toHaveFocus();

    ask('Discard it?', { name: 'Discard', run: () => answered.push('discard') });
    await button('Discard').click();

    expect(answered).toEqual(['discard']);
    await expect.element(page.getByTestId('above')).toBeVisible();
  });

  test('pressing Undo above an open dialog does not close it', async () => {
    let undone = 0;
    await render(<Desk open />);
    await expect.element(page.getByTestId('above')).toBeVisible();
    done('Moved.', () => {
      undone += 1;
    });

    await button('Undo').click();

    expect(undone).toBe(1);
    await expect.element(page.getByTestId('above')).toBeVisible();
  });

  test('an answer in the bar leaves a dialog that can close open', async () => {
    const answered: string[] = [];
    function Closable() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent data-testid="above" aria-describedby={undefined}>
              <DialogTitle>New ticket</DialogTitle>
              <input aria-label="Title" />
            </DialogContent>
          </Dialog>
          <AnswerBar />
        </>
      );
    }
    await render(<Closable />);
    await expect.element(page.getByTestId('above')).toBeVisible();

    ask('Does a.png show real patients?', { name: 'No, add it', main: true, run: () => answered.push('add') });
    await button('No, add it').click();
    done('Added.', () => answered.push('undo'));
    await button('Undo').click();
    failed('Not saved.');
    await page.getByRole('alert').getByRole('button', { name: 'Close' }).click();

    expect(answered).toEqual(['add', 'undo']);
    expect(page.getByTestId('above').query()).not.toBeNull();
  });

  test('gets out of the way of the field somebody types in', async () => {
    await render(
      <Desk>
        <input aria-label="Comment" style={{ position: 'fixed', right: 24, bottom: 24, width: 300 }} />
      </Desk>,
    );
    const field = page.getByRole('textbox', { name: 'Comment' }).element();

    done('SHOP-2 is in review now.');
    await expect.element(page.getByText('SHOP-2 is in review now.')).toBeVisible();
    const low = rectOf(region()).top;
    (field as HTMLElement).focus();

    await expect
      .poll(() => meet(rectOf(region().querySelector('[data-bar-body]') ?? region()), rectOf(field)))
      .toBe(false);
    expect(rectOf(region()).top).toBeLessThan(low);
  });

  test('stands above a save bar', async () => {
    await render(
      <Desk>
        <div style={{ position: 'fixed', insetInline: 0, bottom: 0 }}>
          <SaveBar changed onSave={() => undefined} onDiscard={() => undefined} />
        </div>
      </Desk>,
    );

    done('Saved.');

    await expect.element(page.getByText('Saved.')).toBeVisible();
    const save = button('Save').element();
    expect(rectOf(region()).bottom).toBeLessThanOrEqual(rectOf(save).top);
  });

  test('says that a dialog stopped working, and the dialog starts anew', async () => {
    let fails = true;
    function Dialogue() {
      if (fails) throw new Error('broken on purpose');
      return <p>A new ticket</p>;
    }
    function Opener() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          <BrokenDialog onBroken={() => setOpen(false)}>{open ? <Dialogue /> : null}</BrokenDialog>
          <AnswerBar />
        </>
      );
    }
    await render(<Opener />);

    await button('Open').click();
    await expect.element(question('That stopped working. The page is still here.')).toBeVisible();
    await expect.element(button('Load it again')).toBeVisible();
    fails = false;
    await button('Open').click();

    await expect.element(page.getByText('A new ticket')).toBeVisible();
  });
});

describe('a text that a person or an AI client wrote', () => {
  const marked = [
    '## Cause',
    '**The sum** reads `basketTotal` before [the voucher](https://x.dev/v) is there, see https://x.dev/log.',
    '',
    '1. open the cart',
    '   - with a voucher',
    '2. pay',
    '',
    '| a | b |',
    '|---|---|',
    '[a page](/tickets/DESK-1) and <img src=x onerror=alert(1)>',
  ].join('\n');

  let container: HTMLElement = document.body;
  const box = () => container;
  const shown = async (text: string) => {
    const screen = await render(
      <div style={{ width: 420 }}>
        <ClampedMarkdown text={text} cited />
      </div>,
    );
    container = screen.container;
  };

  test('shows code, bold, lists, headings and links, and the rest as typed', async () => {
    await shown(marked);

    const links = [...box().querySelectorAll('a')];
    expect(links.map((link) => [link.textContent, link.href, link.target])).toEqual([
      ['the voucher', 'https://x.dev/v', '_blank'],
      ['https://x.dev/log', 'https://x.dev/log', '_blank'],
    ]);
    expect([...box().querySelectorAll('b')].map((bold) => bold.textContent)).toEqual(['Cause', 'The sum']);
    expect(box().querySelector('code')?.textContent).toBe('basketTotal');
    expect(box().querySelectorAll('ol > li')).toHaveLength(2);
    expect(box().querySelectorAll('ol ul > li')).toHaveLength(1);
    expect(box().textContent).toContain(
      '| a | b |\n|---|---|\n[a page](/tickets/DESK-1) and <img src=x onerror=alert(1)>',
    );
    expect(box().querySelector('img')).toBeNull();
  });

  test('cuts after 12 lines, keeps a cut fence as code and shows all on a press', async () => {
    const fenced = ['Look:', '```', ...Array.from({ length: 20 }, (_, at) => `step ${at + 1}`), '```', 'done'];
    await shown(fenced.join('\n'));

    const block = () => box().querySelector('pre')?.textContent ?? '';
    expect(block().split('\n')).toHaveLength(11);
    expect(block().endsWith('step 11…')).toBe(true);
    expect(box().textContent).not.toContain('done');
    await button('Show all').click();

    await expect.element(button('Show less')).toBeVisible();
    expect(block().split('\n')).toHaveLength(20);
    expect(box().querySelector('pre')?.textContent).not.toContain('done');
    expect(box().textContent).toContain('done');
  });

  test('stays inside its box with 20,000 characters and long words', async () => {
    const long = `${'word '.repeat(2_000)}\n\n\`\`\`\n${'x'.repeat(5_000)}\n\`\`\`\n${'*'.repeat(5_000)}`;
    await shown(long);
    await button('Show all').click();

    const wide = [...box().querySelectorAll<HTMLElement>('p, pre')].filter(
      (part) => part.scrollWidth > part.clientWidth,
    );
    expect(wide).toEqual([]);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth);
  });
});

describe('the words of the panel', () => {
  function Panel({ onOpen = () => undefined }: { onOpen?: () => void }) {
    const [on, setOn] = useState(false);
    return (
      <div data-tone="deep" className="bg-deep p-6 text-deep-on">
        <Say>Checkout fails for guests.</Say>
        <Sub>170 errors in 24 h.</Sub>
        <Lines>
          <Line
            on={on}
            short="5 yours"
            onClick={() => {
              setOn(!on);
              onOpen();
            }}
          >
            5 tickets are yours
          </Line>
          <Line on={false} onClick={() => undefined} more={<a href="#s1">2 at S1</a>}>
            23 are unassigned
          </Line>
        </Lines>
        <Warn>Office logs take in no errors.</Warn>
      </div>
    );
  }

  test('say the one heading of the page, quieter words, lines that open something and a warning', async () => {
    let opened = 0;
    await render(
      <Panel
        onOpen={() => {
          opened += 1;
        }}
      />,
    );

    await expect.element(page.getByRole('heading', { level: 1, name: 'Checkout fails for guests.' })).toBeVisible();
    await button('5 tickets are yours').click();
    await expect.element(button('5 tickets are yours')).toHaveAttribute('aria-pressed', 'true');
    expect(opened).toBe(1);
    await expect.element(page.getByText('Office logs take in no errors.')).toBeVisible();
    await expect.element(page.getByRole('link', { name: '2 at S1' })).toBeVisible();
  });

  test('take their shorter form on a phone, in 2 columns', async () => {
    await page.viewport(390, 844);

    await render(<Panel />);

    await expect.element(button('5 yours')).toBeVisible();
    const lines = button('5 yours').element().closest('div');
    expect(styleOf(lines ?? document.body).gridTemplateColumns.split(' ')).toHaveLength(2);
    expect(heightOf(button('5 yours').element())).toBeGreaterThanOrEqual(44);
  });
});
