import type { ApiClient } from '@web/api.ts';
import { useSession } from '@web/session.tsx';
import { useEffect, useState } from 'react';

const UNTRACKED_PAGES = 10;

async function untrackedByStatus(api: ApiClient, keys: readonly string[]): Promise<Record<string, string[]> | null> {
  const found: Record<string, string[]> = {};
  for (const key of keys) found[key] = [];
  let offset = 0;
  for (let page = 0; page < UNTRACKED_PAGES; page += 1) {
    const result = await api.listUntracked(offset);
    if (!result.ok) return null;
    for (const ticket of result.data.tickets) found[ticket.status.key]?.push(ticket.key);
    offset += result.data.tickets.length;
    if (result.data.tickets.length === 0 || offset >= result.data.total) return found;
  }
  return null;
}

async function countedByStatus(api: ApiClient, keys: readonly string[]): Promise<Record<string, number>> {
  const found = await Promise.all(
    keys.map(async (key) => {
      const result = await api.countTickets(key);
      return result.ok ? [[key, result.data] as const] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}

export function useWorkflowTickets(keys: readonly string[], revision: string) {
  const { api } = useSession();
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [untracked, setUntracked] = useState<Record<string, string[]> | null>(null);
  const wanted = JSON.stringify([revision, keys]);

  useEffect(() => {
    let current = true;
    const [, asked]: [string, string[]] = JSON.parse(wanted);
    void countedByStatus(api, asked).then((found) => {
      if (current) setCounts(found);
    });
    void untrackedByStatus(api, asked).then((found) => {
      if (current) setUntracked(found);
    });
    return () => {
      current = false;
    };
  }, [api, wanted]);

  return { counts: counts ?? {}, untracked, known: counts !== null && untracked !== null };
}
