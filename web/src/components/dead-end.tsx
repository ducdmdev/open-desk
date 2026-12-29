import { failed } from '@web/bar.ts';
import { Panel } from '@web/components/panel.tsx';
import { Button } from '@web/ui/button.tsx';
import { Say, Sub } from '@web/ui/voice.tsx';
import { SAID } from '@web/ui/word.tsx';
import { usePageTitle } from '@web/use-page-title.ts';
import { Component, type ReactNode } from 'react';
import { Link } from 'react-router';

export function DeadEnd({
  title,
  say,
  children,
  action,
  testId,
}: {
  title: string;
  say: string;
  children?: ReactNode;
  action?: ReactNode;
  testId: string;
}) {
  usePageTitle(title);
  return (
    <Panel>
      <div data-testid={testId}>
        <Say>{say}</Say>
        {children === undefined ? null : <Sub>{children}</Sub>}
        {action === undefined ? null : <div className="mt-4.5 flex flex-wrap items-center gap-2">{action}</div>}
      </div>
    </Panel>
  );
}

export function BackToToday({ to = '/today' }: { to?: string }) {
  return (
    <>
      Go{' '}
      <Link to={to} className={SAID}>
        back to Today
      </Link>
      .
    </>
  );
}

export function PageFailure() {
  return (
    <DeadEnd
      title="This page stopped working"
      say="This page stopped working."
      testId="page-failure"
      action={
        <Button type="button" variant="deep" onClick={() => window.location.reload()}>
          Load it again
        </Button>
      }
    >
      The rest of the desk still works.
    </DeadEnd>
  );
}

export class BrokenDialog extends Component<{ onBroken: () => void; children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };

  static getDerivedStateFromError(): { broken: boolean } {
    return { broken: true };
  }

  override componentDidCatch(): void {
    failed('That stopped working. The page is still here.', {
      name: 'Load it again',
      run: () => window.location.reload(),
      main: true,
    });
    this.props.onBroken();
  }

  override componentDidUpdate(): void {
    if (this.state.broken && this.props.children === null) this.setState({ broken: false });
  }

  override render(): ReactNode {
    return this.state.broken ? null : this.props.children;
  }
}
