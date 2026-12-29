import { chooseTheme, useThemeChoice } from '@web/theme/theme.ts';
import { SegmentedControl } from '@web/ui/segmented-control.tsx';
import { Monitor, Moon, Sun } from 'lucide-react';

export function ThemeSwitch({ className }: { className?: string }) {
  const choice = useThemeChoice();
  return (
    <SegmentedControl
      {...(className === undefined ? {} : { className })}
      label="Theme"
      value={choice}
      onChange={chooseTheme}
      testId="theme-switch"
      options={[
        {
          value: 'system',
          label: (
            <>
              <Monitor aria-hidden />
              System
            </>
          ),
        },
        {
          value: 'light',
          label: (
            <>
              <Sun aria-hidden />
              Light
            </>
          ),
        },
        {
          value: 'dark',
          label: (
            <>
              <Moon aria-hidden />
              Dark
            </>
          ),
        },
      ]}
    />
  );
}
