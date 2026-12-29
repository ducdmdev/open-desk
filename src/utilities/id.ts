import { atom } from '@pumped-fn/lite';
import { v7 as uuidv7 } from 'uuid';

export type IdUtility = {
  generate(): string;
};

export const idUtility = atom({
  factory: (): IdUtility => ({
    generate: () => uuidv7(),
  }),
});
