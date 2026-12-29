import { ownBlock, skippedSentences, usd } from '@web/agent-model.ts';
import type { AgentOverview, AgentProjectToday } from '@web/api.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { cn } from '@web/ui/cn.ts';
import { Heading } from '@web/ui/heading.tsx';
import { SAID } from '@web/ui/word.tsx';
import { Link } from 'react-router';

function spentOf({ agentEnabled, spentUsd, dailyUsdCap }: AgentProjectToday): string {
  if (!agentEnabled) return spentUsd === 0 ? 'Off' : `${usd(spentUsd)}, off`;
  return dailyUsdCap === null ? usd(spentUsd) : `${usd(spentUsd)} of ${usd(dailyUsdCap)}`;
}

function noteOf(overview: AgentOverview, project: AgentProjectToday): string {
  const skipped = skippedSentences(project.skipped).join(' ');
  if (skipped !== '') return skipped;
  return ownBlock(overview, project) === 'little' ? 'Its limit is too low.' : '';
}

export function AgentToday({ overview }: { overview: AgentOverview }) {
  return (
    <div className="mt-11">
      <Heading note="Since 00:00 UTC.">Today</Heading>
      <table className="w-full border-collapse" data-testid="agent-today">
        <thead className="sr-only">
          <tr>
            <th scope="col">Project</th>
            <th scope="col">Spent</th>
            <th scope="col">Skipped</th>
          </tr>
        </thead>
        <tbody>
          {overview.projects.map((project) => (
            <tr
              key={project.key}
              className="border-t border-line align-top first:border-t-0 max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_max-content] max-sm:gap-x-3 max-sm:py-1"
              data-testid="agent-project"
              data-key={project.key}
            >
              <th
                scope="row"
                className="w-1/3 py-2.25 pr-3 text-left font-semibold wrap-anywhere max-sm:w-auto max-sm:py-1"
              >
                <Link to={projectSettingsPath(project.key, 'agent')} className={SAID}>
                  {project.name}
                </Link>
              </th>
              <td className="py-2.25 pr-3 text-ink-quiet max-sm:py-1 max-sm:pr-0" data-testid="agent-project-cost">
                {spentOf(project)}
              </td>
              <td
                className={cn(
                  'py-2.25 max-sm:col-span-2 max-sm:py-1 max-sm:empty:hidden',
                  project.agentEnabled ? 'text-warning-ink' : 'text-ink-quiet',
                )}
                data-testid="agent-project-skipped"
              >
                {noteOf(overview, project)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
