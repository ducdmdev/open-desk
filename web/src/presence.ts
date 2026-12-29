export const AWAY_AFTER_MS = 5 * 60_000;

export type Presence = { touched: () => void; away: () => boolean };

export function createPresence(clock: () => number): Presence {
  let last = clock();
  return {
    touched: () => {
      last = clock();
    },
    away: () => clock() - last >= AWAY_AFTER_MS,
  };
}
