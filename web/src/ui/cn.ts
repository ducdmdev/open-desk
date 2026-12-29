import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      spacing: ['control', 'control-compact', 'row', 'target'],
      radius: ['check', 'mark', 'entry', 'control', 'surface', 'sheet'],
      text: ['say', 'say-ticket', 'say-phone', 'door', 'door-phone', 'door-ask', 'door-ask-phone', 'door-more'],
      shadow: ['float', 'dialog', 'drag', 'lift'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
