import { createContext, useContext } from 'react';

export const LeaveContext = createContext<(url: string) => void>((url) => window.location.assign(url));

export function useLeave(): (url: string) => void {
  return useContext(LeaveContext);
}
