export type SessionState = 'open' | 'ended' | 'interrupted';

export type SessionWatch = {
  lost: (request: { write: boolean }) => void;
  acknowledge: () => void;
  restored: () => void;
  subscribe: (listener: () => void) => () => void;
  snapshot: () => SessionState;
};

export function createSessionWatch(): SessionWatch {
  let current: SessionState = 'open';
  const listeners = new Set<() => void>();

  const publish = (next: SessionState): void => {
    if (next === current) return;
    current = next;
    for (const listener of [...listeners]) listener();
  };

  return {
    lost: ({ write }) => {
      if (write) publish('interrupted');
      else if (current === 'open') publish('ended');
    },
    acknowledge: () => {
      if (current === 'interrupted') publish('ended');
    },
    restored: () => publish('open'),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => current,
  };
}
