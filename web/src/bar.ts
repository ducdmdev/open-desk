import { besideTryAgain } from '@web/say.ts';
import { saysSignedOut } from '@web/signed-out.ts';
import { useSyncExternalStore } from 'react';

export type Act = { name: string; run: () => void; main?: boolean; escape?: boolean; undo?: true };

type BarTone = 'done' | 'bad' | 'ask' | 'busy';

export type BarEntry = {
  id: number;
  tone: BarTone;
  text: string;
  acts: readonly Act[];
  lapse?: (() => void) | undefined;
};

export type BarClock = { after(delayMs: number, run: () => void): () => void };

type Bar = {
  subscribe: (listener: () => void) => () => void;
  snapshot: () => BarEntry | null;
  done: (text: string, undo?: () => void) => void;
  failed: (text: string, ...acts: Act[]) => void;
  offer: (text: string, ...acts: Act[]) => () => void;
  ask: (text: string, ...acts: Act[]) => () => void;
  insist: (text: string, lapse: () => void, ...acts: Act[]) => () => void;
  busy: (text: string) => void;
  settle: () => void;
  inTurn: (run: () => void) => void;
  answer: (act: Act) => void;
  dismiss: () => void;
  sessionBack: () => void;
  hold: () => void;
  release: () => void;
  reset: () => void;
};

export const DONE_MS = 5000;

export const UNDO_MS = 10_000;

export function createBar(clock: BarClock): Bar {
  let current: BarEntry | null = null;
  let count = 0;
  let held = false;
  let stopTimer: (() => void) | null = null;
  let waiting: (() => void)[] = [];
  let later: BarEntry | null = null;
  const listeners = new Set<() => void>();

  const isBusy = () => current?.tone === 'busy';

  const goOn = () => {
    while (!isBusy()) {
      const run = waiting.shift();
      if (run === undefined) return;
      run();
    }
  };

  const stop = () => {
    stopTimer?.();
    stopTimer = null;
  };

  const runOut = () => {
    stop();
    if (current?.tone !== 'done' || held) return;
    stopTimer = clock.after(current.acts.length > 0 ? UNDO_MS : DONE_MS, () => put(null));
  };

  const put = (next: BarEntry | null) => {
    const wasBusy = isBusy();
    held = false;
    current = next;
    runOut();
    for (const listener of [...listeners]) listener();
    if (wasBusy && !isBusy() && waiting.length > 0) clock.after(0, goOn);
    if (next === null) sayWhatWaited();
  };

  const unanswered = (entry: BarEntry | null) => {
    entry?.lapse?.();
    entry?.acts.find((act) => act.escape === true)?.run();
  };

  const replace = (entry: BarEntry) => {
    const replaced = current;
    put(entry);
    unanswered(replaced);
  };

  const holdBack = (entry: BarEntry) => {
    if (entry.tone === 'busy' || (later?.tone === 'bad' && entry.tone === 'done')) return;
    later = entry;
  };

  const show = (tone: BarTone, text: string, acts: readonly Act[], lapse?: () => void): number => {
    count += 1;
    const retries = acts.some((act) => act.name === 'Try again');
    const entry = { id: count, tone, text: retries ? besideTryAgain(text) : text, acts, lapse };
    if (current?.lapse !== undefined && tone !== 'ask') holdBack(entry);
    else replace(entry);
    return entry.id;
  };

  function sayWhatWaited(): void {
    const entry = later;
    later = null;
    if (entry !== null) replace(entry);
  }

  const standing = (tone: BarTone, text: string, acts: readonly Act[], lapse?: () => void) => {
    const id = show(tone, text, acts, lapse);
    return () => {
      if (later?.id === id) later = null;
      if (current?.id === id) put(null);
    };
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => current,
    done: (text, undo) => {
      show('done', text, undo === undefined ? [] : [{ name: 'Undo', run: undo, undo: true }]);
    },
    failed: (text, ...acts) => {
      show('bad', text, acts);
    },
    offer: (text, ...acts) => standing('bad', text, acts),
    ask: (text, ...acts) => standing('ask', text, acts),
    insist: (text, lapse, ...acts) => standing('ask', text, acts, lapse),
    busy: (text) => {
      show('busy', text, []);
    },
    settle: () => {
      if (isBusy()) put(null);
    },
    inTurn: (run) => {
      if (isBusy()) waiting.push(run);
      else run();
    },
    answer: (act) => {
      put(null);
      act.run();
    },
    dismiss: () => {
      const entry = current;
      put(null);
      unanswered(entry);
    },
    sessionBack: () => {
      if (later?.tone === 'bad' && saysSignedOut(later.text)) later = null;
      if (current?.tone === 'bad' && saysSignedOut(current.text)) put(null);
    },
    hold: () => {
      held = true;
      stop();
    },
    release: () => {
      held = false;
      runOut();
    },
    reset: () => {
      waiting = [];
      later = null;
      put(null);
    },
  };
}

const browserClock: BarClock = {
  after: (delayMs, run) => {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
};

export const deskBar = createBar(browserClock);

export const { done, failed, offer, ask, insist, busy, settle, inTurn } = deskBar;

export function useBar(): BarEntry | null {
  return useSyncExternalStore(deskBar.subscribe, deskBar.snapshot, deskBar.snapshot);
}
