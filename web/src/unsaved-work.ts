import { createContext } from 'react';

type UnsavedWork = { question: string; leave: () => void };

export type UnsavedPlace = { current: ((typedElsewhere: boolean) => UnsavedWork | null) | null };

export const UnsavedContext = createContext<UnsavedPlace>({ current: null });
