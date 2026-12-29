import { createSessionWatch } from '@web/session-watch.ts';
import { describe, expect, test } from 'vitest';

describe('what the desk knows about the session', () => {
  test('a read that finds it over only notes it', () => {
    const watch = createSessionWatch();

    watch.lost({ write: false });

    expect(watch.snapshot()).toBe('ended');
  });

  test('a change that was not saved interrupts, and a later read does not take that back', () => {
    const watch = createSessionWatch();

    watch.lost({ write: true });
    watch.lost({ write: false });

    expect(watch.snapshot()).toBe('interrupted');
  });

  test('once read, the interruption stays as a note until the next change fails', () => {
    const watch = createSessionWatch();

    watch.lost({ write: true });
    watch.acknowledge();
    expect(watch.snapshot()).toBe('ended');

    watch.lost({ write: true });
    expect(watch.snapshot()).toBe('interrupted');
  });

  test('signing in again clears it, and listeners hear each change once', () => {
    const watch = createSessionWatch();
    const heard: string[] = [];
    const stop = watch.subscribe(() => heard.push(watch.snapshot()));

    watch.lost({ write: false });
    watch.lost({ write: false });
    watch.restored();
    watch.acknowledge();
    stop();
    watch.lost({ write: true });

    expect(heard).toEqual(['ended', 'open']);
  });
});
