import { type BarClock, createBar, DONE_MS, UNDO_MS } from '@web/bar.ts';
import { besideTryAgain } from '@web/say.ts';
import { describe, expect, test } from 'vitest';

type Timer = { at: number; run: () => void };

function harness() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, Timer>();
  const clock: BarClock = {
    after: (delayMs, run) => {
      next += 1;
      const id = next;
      timers.set(id, { at: now + delayMs, run });
      return () => void timers.delete(id);
    },
  };
  const due = (target: number) =>
    [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
  const advance = (ms: number) => {
    const target = now + ms;
    for (let found = due(target); found !== undefined; found = due(target)) {
      timers.delete(found[0]);
      now = found[1].at;
      found[1].run();
    }
    now = target;
  };
  const bar = createBar(clock);
  const log: string[] = [];
  const says = () => bar.snapshot()?.text ?? null;
  const act = (name: string, more: { escape?: boolean; main?: boolean } = {}) => ({
    name,
    run: () => void log.push(name),
    ...more,
  });
  return { bar, advance, armed: () => timers.size, log, says, act };
}

describe('a reason beside Try again', () => {
  test.each([
    ['Not saved. The desk made a mistake. Try again.', 'Not saved. The desk made a mistake.'],
    ['The file store did not answer. Try again in a moment.', 'The file store did not answer.'],
    ['Somebody else saved this first. Try again.', 'Somebody else saved this first.'],
    ['The desk does not answer.', 'The desk does not answer.'],
  ])('does not say it itself: %s', (reason, said) => {
    const { bar, says, act } = harness();

    bar.failed(reason, act('Try again'));

    expect(says()).toBe(said);
    expect(besideTryAgain(reason)).toBe(said);
  });

  test('says it where no button does', () => {
    const { bar, says, act } = harness();

    bar.failed('Not saved. The desk made a mistake. Try again.', act('Open it'));

    expect(says()).toBe('Not saved. The desk made a mistake. Try again.');
  });
});

describe('the four forms', () => {
  test('a done message goes by itself after about 5 seconds', () => {
    const { bar, advance, says } = harness();

    bar.done('Copied.');
    expect(bar.snapshot()).toMatchObject({ tone: 'done', text: 'Copied.', acts: [] });
    advance(DONE_MS - 1);
    expect(says()).toBe('Copied.');
    advance(1);

    expect(bar.snapshot()).toBeNull();
    expect(DONE_MS).toBeGreaterThanOrEqual(4000);
    expect(DONE_MS).toBeLessThanOrEqual(6000);
  });

  test('a done message that offers Undo stands about 10 seconds, so that a keyboard reaches it', () => {
    const { bar, advance, says } = harness();

    bar.done('Moved.', () => undefined);
    advance(UNDO_MS - 1);
    expect(says()).toBe('Moved.');
    advance(1);

    expect(bar.snapshot()).toBeNull();
    expect(UNDO_MS).toBeGreaterThanOrEqual(8000);
    expect(UNDO_MS).toBeLessThanOrEqual(12_000);
  });

  test('a done message offers Undo, which closes it and takes the change back', () => {
    const { bar, log } = harness();
    bar.done('Moved.', () => log.push('undone'));
    const [undo] = bar.snapshot()?.acts ?? [];

    expect(undo?.name).toBe('Undo');
    if (undo !== undefined) bar.answer(undo);

    expect(log).toEqual(['undone']);
    expect(bar.snapshot()).toBeNull();
  });

  test.each(['failed', 'ask'] as const)('%s stays until somebody answers it or closes it', (form) => {
    const { bar, advance, armed, says, act, log } = harness();

    bar[form]('Not saved.', act('Try again'), act('Leave it'));
    advance(60_000);

    expect(says()).toBe('Not saved.');
    expect(armed()).toBe(0);
    const [again] = bar.snapshot()?.acts ?? [];
    if (again !== undefined) bar.answer(again);
    expect(log).toEqual(['Try again']);
    expect(bar.snapshot()).toBeNull();
  });

  test('busy stays until what comes next takes its place or settles it', () => {
    const { bar, advance, says } = harness();

    bar.busy('Signing out');
    advance(60_000);
    expect(bar.snapshot()).toMatchObject({ tone: 'busy', text: 'Signing out' });
    bar.done('Saved.');
    expect(says()).toBe('Saved.');
    bar.busy('Saving');
    bar.settle();

    expect(bar.snapshot()).toBeNull();
    bar.done('Saved.');
    bar.settle();
    expect(says()).toBe('Saved.');
  });
});

describe('what comes next', () => {
  test('takes the place of what is there, and the timer of the old one does not end it', () => {
    const { bar, advance, says } = harness();
    bar.done('One.');
    advance(DONE_MS - 1000);

    bar.done('Two.');
    advance(1000);
    expect(says()).toBe('Two.');
    bar.failed('Three.');
    advance(60_000);

    expect(says()).toBe('Three.');
  });

  test('a question that goes away unanswered runs what Escape stands for', () => {
    const { bar, log, says, act } = harness();

    bar.ask('Leave without saving?', act('Leave'), act('Stay', { escape: true, main: true }));
    bar.done('Copied.');

    expect(log).toEqual(['Stay']);
    expect(says()).toBe('Copied.');
  });

  test('closing a question runs what Escape stands for, an answer does not', () => {
    const { bar, log, act } = harness();
    bar.ask('Leave?', act('Leave'), act('Stay', { escape: true }));
    bar.dismiss();
    expect(log).toEqual(['Stay']);

    bar.ask('Leave?', act('Leave'), act('Stay', { escape: true }));
    const [leave] = bar.snapshot()?.acts ?? [];
    if (leave !== undefined) bar.answer(leave);

    expect(log).toEqual(['Stay', 'Leave']);
    expect(bar.snapshot()).toBeNull();
  });

  test('a question can be withdrawn without running anything, and only while it is the one shown', () => {
    const { bar, log, says, act } = harness();
    const withdraw = bar.ask('Leave?', act('Stay', { escape: true }));
    withdraw();
    expect(bar.snapshot()).toBeNull();

    const stale = bar.ask('Again?', act('Stay', { escape: true }));
    bar.failed('Not saved.');
    stale();

    expect(says()).toBe('Not saved.');
    expect(log).toEqual(['Stay']);
  });
});

describe('something pressed while another change is on its way', () => {
  test('goes out after it, in the order pressed, and nothing gets lost', () => {
    const { bar, advance, log } = harness();
    const press = (name: string) =>
      bar.inTurn(() => {
        log.push(name);
        bar.busy(name);
      });

    press('first');
    press('second');
    press('third');
    expect(log).toEqual(['first']);

    bar.done('Saved.');
    advance(0);
    expect(log).toEqual(['first', 'second']);
    bar.settle();
    advance(0);
    expect(log).toEqual(['first', 'second', 'third']);
  });

  test('runs at once when nothing is on its way', () => {
    const { bar, log } = harness();
    bar.done('Saved.');

    bar.inTurn(() => log.push('now'));

    expect(log).toEqual(['now']);
  });

  test('waits through a failure, which is an answer too', () => {
    const { bar, advance, log } = harness();
    bar.busy('Saving');
    bar.inTurn(() => log.push('later'));

    bar.failed('Not saved.');
    advance(0);

    expect(log).toEqual(['later']);
  });
});

describe('a question that has to be answered', () => {
  const insisting = () => {
    const world = harness();
    const { bar, log, act } = world;
    const withdraw = bar.insist(
      'Does scan.md show patient data?',
      () => void log.push('lapsed'),
      act('No, add it', { main: true }),
      act('Leave it out'),
    );
    const answer = (name: string) => {
      const found = bar.snapshot()?.acts.find((entry) => entry.name === name);
      if (found !== undefined) bar.answer(found);
    };
    return { ...world, withdraw, answer };
  };

  test('keeps what the page says behind it, and says the last of it when it is answered', () => {
    const { bar, log, says, answer } = insisting();

    bar.done('first.md added.');
    bar.busy('Saving');
    expect(bar.snapshot()?.tone).toBe('ask');
    bar.settle();
    bar.failed('Not moved.');
    bar.done('Moved.');
    expect(says()).toBe('Does scan.md show patient data?');
    expect(log).toEqual([]);
    answer('No, add it');

    expect(says()).toBe('Not moved.');
    expect(log).toEqual(['No, add it']);
  });

  test('lapses when it is closed, and the message that waited is said', () => {
    const { bar, log, says } = insisting();
    bar.done('first.md added.');

    bar.dismiss();

    expect(log).toEqual(['lapsed']);
    expect(says()).toBe('first.md added.');
  });

  test('lapses when another question takes its place, and what waited follows that one', () => {
    const { bar, log, says, act } = insisting();
    bar.done('first.md added.');

    bar.ask('Leave?', act('Stay', { escape: true }));
    expect(says()).toBe('Leave?');
    bar.dismiss();

    expect(log).toEqual(['lapsed', 'Stay']);
    expect(says()).toBe('first.md added.');
  });

  test('never says an offer that was taken back while it waited', () => {
    const { bar, says, answer, act } = insisting();
    const takeBack = bar.offer('Somebody saved first.', act('Save mine'));

    takeBack();
    answer('Leave it out');

    expect(says()).toBeNull();
  });

  test('says an offer that waited, which its writer can still take back', () => {
    const { bar, says, answer, act } = insisting();
    const takeBack = bar.offer('Somebody saved first.', act('Save mine'));
    answer('Leave it out');
    expect(says()).toBe('Somebody saved first.');

    takeBack();

    expect(says()).toBeNull();
  });

  test('goes without lapsing when it is withdrawn, and reset forgets what waited', () => {
    const { bar, log, says, withdraw } = insisting();
    bar.done('first.md added.');
    withdraw();
    expect(says()).toBe('first.md added.');
    expect(log).toEqual([]);

    const second = insisting();
    second.bar.done('second.md added.');
    second.bar.reset();

    expect(second.says()).toBeNull();
    expect(second.log).toEqual([]);
  });
});

describe('holding and resetting', () => {
  test('a done message waits while the pointer or the focus is on it', () => {
    const { bar, advance, says } = harness();
    bar.done('Moved.', () => undefined);
    advance(UNDO_MS - 100);

    bar.hold();
    advance(60_000);
    expect(says()).toBe('Moved.');
    bar.release();
    advance(UNDO_MS - 1);
    expect(says()).toBe('Moved.');
    advance(1);

    expect(bar.snapshot()).toBeNull();
  });

  test('tells its listeners, and reset leaves nothing behind without running anything', () => {
    const { bar, advance, armed, log, act } = harness();
    let told = 0;
    const off = bar.subscribe(() => {
      told += 1;
    });
    bar.busy('Saving');
    bar.inTurn(() => log.push('later'));
    bar.ask('Leave?', act('Stay', { escape: true }));
    bar.busy('Saving');
    log.length = 0;

    bar.reset();
    advance(60_000);
    off();
    bar.done('Copied.');

    expect(log).toEqual([]);
    expect(told).toBe(4);
    expect(armed()).toBe(1);
  });
});

describe('the session is back', () => {
  test('takes away a failure that says one is signed out, and keeps any other', () => {
    const { bar, says } = harness();

    bar.failed('Not marked as read. You are signed out.');
    bar.sessionBack();
    expect(says()).toBeNull();

    bar.failed('Not closed. The desk does not answer.');
    bar.sessionBack();
    expect(says()).toBe('Not closed. The desk does not answer.');
  });

  test('takes away a signed-out failure that waits behind a question', () => {
    const { bar, says } = harness();
    bar.insist('Does scan.md show patient data?', () => undefined);
    bar.failed('Not marked as read. You are signed out.');

    bar.sessionBack();
    bar.dismiss();

    expect(says()).toBeNull();
  });
});
