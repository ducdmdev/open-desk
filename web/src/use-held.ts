import type { Ticket } from '@web/api.ts';
import { changedKeys, type Held, withOwn } from '@web/arrival-model.ts';
import { nowIso } from '@web/format.ts';
import { urgency } from '@web/next-step-model.ts';
import { useCallback, useEffect, useRef, useState } from 'react';

const OWN_MS = 10_000;
const RETURN_MS = 5_000;
const NOTHING_CHANGED: ReadonlySet<string> = new Set();

type View = {
  scope: string;
  shown: Held | null;
  ranks: ReadonlyMap<string, number>;
  changed: ReadonlySet<string>;
  version: number;
};

type HeldView = Omit<View, 'scope' | 'changed'> & { waiting: number; show: () => void; mine: (key: string) => void };

export type Shows = (ticket: Ticket, latest: Held) => boolean;

function ranksOf(held: Held, now: string): Map<string, number> {
  return new Map(held.tickets.map((ticket) => [ticket.key, urgency(ticket, now)]));
}

function adopted(view: View, latest: Held): View {
  const ranks = ranksOf(latest, nowIso());
  return { ...view, shown: latest, ranks, changed: NOTHING_CHANGED, version: view.version + 1 };
}

function arrive(view: View, latest: Held, all: boolean, own: ReadonlySet<string>): View {
  if (view.shown === null || all) return adopted(view, latest);
  const changed = changedKeys(view.shown, latest, own);
  const ranks = new Map(view.ranks);
  for (const [key, rank] of ranksOf(latest, nowIso())) if (own.has(key)) ranks.set(key, rank);
  if (changed.size === 0) return { ...view, shown: latest, ranks, changed: NOTHING_CHANGED };
  return { ...view, shown: withOwn(view.shown, latest, own), ranks, changed };
}

function empty(scope: string, initial: Held | null): View {
  const view: View = { scope, shown: null, ranks: new Map(), changed: NOTHING_CHANGED, version: 0 };
  return initial === null ? view : adopted(view, initial);
}

function counted(view: View, latest: Held | null, shows: Shows | undefined): number {
  const { shown, changed } = view;
  if (shows === undefined || shown === null || latest === null) return changed.size;
  const before = new Map(shown.tickets.map((ticket) => [ticket.key, ticket]));
  const after = new Map(latest.tickets.map((ticket) => [ticket.key, ticket]));
  const seen = (ticket: Ticket | undefined) => ticket !== undefined && shows(ticket, latest);
  return [...changed].filter((key) => seen(before.get(key)) || seen(after.get(key))).length;
}

export function useHeld(latest: Held | null, scope: string, initial: Held | null, shows?: Shows): HeldView {
  const [view, setView] = useState<View>(() => empty(scope, initial));
  const fresh = useRef(true);
  const returned = useRef(0);
  const own = useRef(new Map<string, number>());
  const newest = useRef(latest);
  newest.current = latest;
  if (view.scope !== scope) {
    fresh.current = true;
    setView(empty(scope, null));
  }

  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      returned.current = performance.now() + RETURN_MS;
      const data = newest.current;
      if (data !== null) setView((current) => adopted(current, data));
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, []);

  useEffect(() => {
    if (latest === null) return;
    const now = performance.now();
    const all = fresh.current || returned.current > now;
    fresh.current = false;
    const keys = new Set([...own.current].filter(([, until]) => until > now).map(([key]) => key));
    setView((current) => arrive(current, latest, all, keys));
  }, [latest]);

  const waiting = counted(view, latest, shows);
  const unseen = waiting === 0 && view.changed.size > 0 && latest !== null;
  if (unseen) setView(adopted(view, latest));

  const show = useCallback(() => {
    const data = newest.current;
    if (data !== null) setView((current) => adopted(current, data));
  }, []);

  const mine = useCallback((key: string) => {
    own.current.set(key, performance.now() + OWN_MS);
  }, []);

  return { shown: view.shown, ranks: view.ranks, waiting, version: view.version, show, mine };
}
