const PREFIX = 'desk.draft.';
export const PROJECT_CHOICE = 'desk.project';

export type DraftStorage = {
  readonly length: number;
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
  key(index: number): string | null;
};

export function commentDraftName(userId: string, ticketKey: string): string {
  return `${PREFIX}${userId}.${ticketKey}`;
}

export function newTicketDraftName(userId: string): string {
  return `${PREFIX}${userId}.new`;
}

export function readDraft(storage: DraftStorage | null, name: string): string {
  try {
    return storage?.getItem(name) ?? '';
  } catch {
    return '';
  }
}

const closedName = (name: string): string => `${name}:closed`;

export function isClosed(storage: DraftStorage | null, name: string): boolean {
  try {
    return (storage?.getItem(closedName(name)) ?? null) !== null;
  } catch {
    return false;
  }
}

export function openDraft(storage: DraftStorage | null, name: string): void {
  try {
    storage?.removeItem(closedName(name));
  } catch {
    return;
  }
}

export function keepDraft(storage: DraftStorage | null, name: string, text: string): void {
  if (text.trim() === '') openDraft(storage, name);
  else if (isClosed(storage, name)) return;
  try {
    if (text.trim() === '') storage?.removeItem(name);
    else storage?.setItem(name, text);
  } catch {
    return;
  }
}

export function closeDraft(storage: DraftStorage | null, name: string): void {
  try {
    storage?.removeItem(name);
    storage?.setItem(closedName(name), '1');
  } catch {
    return;
  }
}

export function hasCommentDrafts(storage: DraftStorage | null, userId: string): boolean {
  if (storage === null) return false;
  const own = `${PREFIX}${userId}.`;
  try {
    const names = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    return names.some(
      (name) =>
        name?.startsWith(own) === true &&
        !name.includes(':') &&
        name !== newTicketDraftName(userId) &&
        readDraft(storage, name).trim() !== '',
    );
  } catch {
    return false;
  }
}

export function forgetDrafts(storage: DraftStorage | null): void {
  if (storage === null) return;
  try {
    const names = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    for (const name of names) {
      if (name?.startsWith(PREFIX) || name === PROJECT_CHOICE) storage.removeItem(name);
    }
  } catch {
    return;
  }
}

export function answerDraftName(userId: string, ticketKey: string): string {
  return `${commentDraftName(userId, ticketKey)}:answers`;
}
