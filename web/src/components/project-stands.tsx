import { count, day, number, versionSaid } from '@web/say.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { type ProjectStand, troubleText } from '@web/today-model.ts';
import { errorsIn, NO_SOURCE, showAll } from '@web/today-words.ts';
import { Button } from '@web/ui/button.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Row, Rows } from '@web/ui/row.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useNewRows } from '@web/use-new-rows.ts';
import { Link } from 'react-router';

const AT_ONCE = 6;

function Said({ stand, admin }: { stand: ProjectStand; admin: boolean }) {
  if (!stand.connected) {
    if (!admin) return NO_SOURCE;
    return (
      <Link to={projectSettingsPath(stand.key, 'sources')} className={SAID}>
        {NO_SOURCE}
      </Link>
    );
  }
  if (stand.trouble.length > 0) return <span className="text-warning-ink">{troubleText(stand.trouble)}</span>;
  return (
    <>
      {stand.s1 === 0 ? null : <span className="text-danger-ink">{count(stand.s1, 'S1 ticket')}. </span>}
      {errorsIn(stand.now, stand.before)}
    </>
  );
}

function runs({ name, version, since }: NonNullable<ProjectStand['last']>, now: string): string {
  const running = version === null ? name : `${name} ${versionSaid(version)}`;
  return since === null ? running : `${running}, since ${day(since, now)}`;
}

export function ProjectStands({
  stands,
  all,
  onAll,
  now,
  admin,
}: {
  stands: readonly ProjectStand[];
  all: boolean;
  onAll: () => void;
  now: string;
  admin: boolean;
}) {
  const { list, note } = useNewRows<HTMLElement>(all ? stands.length : Math.min(AT_ONCE, stands.length), 'removed');
  return (
    <section ref={list} className="flex flex-col" aria-labelledby="today-projects">
      <Heading>
        <span id="today-projects">Projects</span>
      </Heading>
      <Rows>
        {(all ? stands : stands.slice(0, AT_ONCE)).map((stand) => (
          <Row
            key={stand.key}
            data-testid="project-stand"
            title={stand.name}
            to={`/today?project=${encodeURIComponent(stand.key)}`}
            meta={
              <>
                <span>{number(stand.open)} open</span>
                {stand.last === null ? null : <span>{runs(stand.last, now)}</span>}
              </>
            }
          >
            <p>
              <Said stand={stand} admin={admin} />
            </p>
          </Row>
        ))}
      </Rows>
      {stands.length > AT_ONCE && !all ? (
        <p className="mt-3">
          <Button
            variant="text"
            onClick={(event) => {
              note(event.currentTarget);
              onAll();
            }}
          >
            {showAll(stands.length, 'project')}
          </Button>
        </p>
      ) : null}
    </section>
  );
}
