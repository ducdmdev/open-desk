const THEME_CHOICES = ['system', 'light', 'dark'] as const;

export type ThemeChoice = (typeof THEME_CHOICES)[number];

export type ColorScheme = 'light dark' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'desk.theme';

export function choiceFrom(stored: string | null): ThemeChoice {
  return THEME_CHOICES.find((choice) => choice === stored) ?? 'system';
}

export function colorSchemeOf(choice: ThemeChoice): ColorScheme {
  return choice === 'system' ? 'light dark' : choice;
}
