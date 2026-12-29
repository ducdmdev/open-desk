import type { DeskWarning, ProjectWarning } from '@web/agent-model.ts';
import { DESK_AGENT_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import { SAID } from '@web/ui/word.tsx';
import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';

function Warning({ warning }: { warning: DeskWarning | ProjectWarning }) {
  switch (warning.kind) {
    case 'text':
      return warning.text;
    case 'check':
      return (
        <>
          Check its{' '}
          <Link to={DESK_AGENT_PATH} className={SAID}>
            model and limit
          </Link>
          .
        </>
      );
    case 'desk-limit':
      return (
        <>
          The{' '}
          <Link to={DESK_AGENT_PATH} className={SAID}>
            limit of the desk
          </Link>{' '}
          {warning.tail}
        </>
      );
    case 'low':
      return (
        <>
          The limit of{' '}
          <Link to={projectSettingsPath(warning.key, 'agent')} className={SAID}>
            {warning.name}
          </Link>{' '}
          is too low.
        </>
      );
    default:
      return warning satisfies never;
  }
}

export function agentWarnings(warnings: readonly (DeskWarning | ProjectWarning)[]): ReactNode {
  if (warnings.length === 0) return null;
  return warnings.map((warning, index) => (
    <Fragment key={JSON.stringify(warning)}>
      {index === 0 ? null : ' '}
      <Warning warning={warning} />
    </Fragment>
  ));
}
