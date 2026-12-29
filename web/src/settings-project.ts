import { createContext, useContext } from 'react';

export const SettingsProjectContext = createContext<string | null>(null);

export function useSettingsProject(): string | null {
  return useContext(SettingsProjectContext);
}
