import '@web/styles.css';
import { AnswerBar } from '@web/components/answer-bar.tsx';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useState } from 'react';
import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { barButton, barSays, barText } from './settings-desk-parts.ts';

const button = (name: string) => page.getByRole('button', { name, exact: true });

async function asker() {
  const world = { value: 'first', heard: [] as string[] };
  function Asker() {
    const question = useQuestionAbout(() => world.value);
    const [, setTurn] = useState(0);
    const ask = (since?: string) =>
      question.put({
        text: 'Delete it?',
        yes: { name: 'Delete', run: () => world.heard.push('yes') },
        no: { name: 'Keep', main: true, escape: true, run: () => world.heard.push('no') },
        since,
        again: () => world.heard.push('again'),
      });
    return (
      <>
        <button type="button" onClick={() => ask()}>
          Ask
        </button>
        <button type="button" onClick={() => ask('before')}>
          Ask late
        </button>
        <button type="button" onClick={() => setTurn((turn) => turn + 1)}>
          Render
        </button>
      </>
    );
  }
  function Page() {
    const [open, setOpen] = useState(true);
    return (
      <>
        {open ? <Asker /> : null}
        <button type="button" onClick={() => setOpen(false)}>
          Leave
        </button>
        <AnswerBar />
      </>
    );
  }
  await render(<Page />);
  return world;
}

beforeEach(async () => {
  await page.viewport(1440, 900);
});

describe('a question about the values it was asked about', () => {
  test('is answered with yes while they stand', async () => {
    const world = await asker();
    await button('Ask').click();

    await barButton('Delete').click();

    expect(world.heard).toEqual(['yes']);
  });

  test('asks again instead, when the yes comes for values that have moved unseen', async () => {
    const world = await asker();
    await button('Ask').click();
    await barSays('Delete it?');
    world.value = 'second';

    await barButton('Delete').click();

    expect(world.heard).toEqual(['no', 'again']);
  });

  test('leaves the bar as soon as a render shows other values', async () => {
    const world = await asker();
    await button('Ask').click();
    await barSays('Delete it?');
    world.value = 'second';

    await button('Render').click();

    await expect.poll(barText).toBe('');
    expect(world.heard).toEqual(['no']);
  });

  test('is not asked about values that are gone when the answer comes', async () => {
    const world = await asker();

    await button('Ask late').click();

    expect(barText()).toBe('');
    expect(world.heard).toEqual(['no']);
  });

  test('leaves with the page that asked it', async () => {
    const world = await asker();
    await button('Ask').click();
    await barSays('Delete it?');

    await button('Leave').click();

    await expect.poll(barText).toBe('');
    expect(world.heard).toEqual(['no']);
  });
});
