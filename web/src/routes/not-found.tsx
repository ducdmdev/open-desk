import { BackToToday, DeadEnd } from '@web/components/dead-end.tsx';
import { useShell } from '@web/shell.ts';

export function NotFoundPage() {
  const { todayPath } = useShell();
  return (
    <DeadEnd title="Page not found" say="There is no such page." testId="not-found">
      <BackToToday to={todayPath} />
    </DeadEnd>
  );
}
