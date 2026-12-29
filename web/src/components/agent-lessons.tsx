import { lessonSentences, lessonsOf } from '@web/agent-model.ts';
import { useSession } from '@web/session.tsx';
import { Button } from '@web/ui/button.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { focusingNear, sectionHeading } from '@web/use-page-focus.ts';
import { useResource } from '@web/use-resource.ts';

const MONTHS_COUNTED = 36;

export function AgentLessons({ projectKey }: { projectKey: string }) {
  const { api } = useSession();
  const { resource, reload } = useResource(() => api.lessonStats(MONTHS_COUNTED), `lessons:${projectKey}`);
  return (
    <section className="mt-11" data-testid="agent-lessons">
      <Heading note="The desk compares each guess with the fix.">Learned from closed errors</Heading>
      {resource.state === 'loading' ? <Wait rows={2} /> : null}
      {resource.state === 'error' ? (
        <p>
          The desk could not read this.{' '}
          <Button type="button" variant="text" onClick={focusingNear(sectionHeading, () => void reload())}>
            Try again
          </Button>
        </p>
      ) : null}
      {resource.state === 'ready' ? (
        <ul>
          {lessonSentences(lessonsOf(resource.data, projectKey)).map((sentence) => (
            <li key={sentence}>{sentence}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
