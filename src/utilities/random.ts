import { atom } from '@pumped-fn/lite';

export type RandomUtility = {
  bytes(length: number): Uint8Array;
};

export const randomUtility = atom({
  factory: (): RandomUtility => ({
    bytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
  }),
});
