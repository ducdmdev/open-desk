import type { HeldEdit, HeldEdits } from '@web/comment-model.ts';
import type { HeldTicket } from '@web/new-ticket-model.ts';
import type { WriteRefusal } from '@web/refusal-model.ts';
import { createContext, useContext } from 'react';

type HeldComment = { text: string; problem: string | null };

export type HeldTitle = { start: string; opened: string; draft: string };

export type SentComment = { sent: string; landed: Promise<WriteRefusal | null> };

export type RefusedDrafts = {
  comment(name: string): HeldComment | null;
  keepComment(name: string, held: HeldComment | null): void;
  sending(name: string): SentComment | null;
  keepSending(name: string, sent: SentComment | null): void;
  edits(ticketKey: string): HeldEdits;
  title(ticketKey: string): HeldTitle | null;
  keepTitle(ticketKey: string, held: HeldTitle | null): void;
  ticket(): HeldTicket | null;
  keepTicket(held: HeldTicket | null): void;
  holds(): boolean;
  clear(): void;
};

function put<T>(map: Map<string, T>, name: string, value: T | null): void {
  if (value === null) map.delete(name);
  else map.set(name, value);
}

export function createRefusedDrafts(): RefusedDrafts {
  const comments = new Map<string, HeldComment>();
  const flying = new Map<string, SentComment>();
  const changes = new Map<string, HeldEdit>();
  const titles = new Map<string, HeldTitle>();
  let ticket: HeldTicket | null = null;
  return {
    comment: (name) => comments.get(name) ?? null,
    keepComment: (name, held) => put(comments, name, held),
    sending: (name) => flying.get(name) ?? null,
    keepSending: (name, sent) => put(flying, name, sent),
    edits: (ticketKey) => ({
      read: (commentId) => changes.get(`${ticketKey}/${commentId}`) ?? null,
      write: (commentId, edit) => put(changes, `${ticketKey}/${commentId}`, edit),
    }),
    title: (ticketKey) => titles.get(ticketKey) ?? null,
    keepTitle: (ticketKey, held) => put(titles, ticketKey, held),
    ticket: () => ticket,
    keepTicket: (held) => {
      ticket = held;
    },
    holds: () => comments.size > 0 || changes.size > 0 || titles.size > 0 || ticket !== null,
    clear: () => {
      comments.clear();
      flying.clear();
      changes.clear();
      titles.clear();
      ticket = null;
    },
  };
}

export const RefusedDraftsContext = createContext<RefusedDrafts>(createRefusedDrafts());

export function useRefusedDrafts(): RefusedDrafts {
  return useContext(RefusedDraftsContext);
}
