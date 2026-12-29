import type { ProjectView, RepoIssues, RepoSetting } from '@web/api.ts';
import { failed } from '@web/bar.ts';
import { Blanks } from '@web/components/blanks.tsx';
import { IssueWord } from '@web/components/repository-row.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import { issuesRest, repoRefusal, repoSlug, takenBy, takenSentence } from '@web/repositories-model.ts';
import { leftUnsaved } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, useState } from 'react';

export function AddRepository({
  projectKey,
  repos,
  projects,
  first,
  opened,
  main,
  saving,
  onAdd,
  onCancel,
  onTyped,
  read,
}: {
  projectKey: string;
  repos: readonly RepoSetting[];
  projects: readonly ProjectView[];
  first: boolean;
  opened: boolean;
  main: boolean;
  saving: boolean;
  onAdd: (repo: string, issues: RepoIssues, refused: (why: string) => void) => void;
  onCancel: () => void;
  onTyped?: (() => void) | undefined;
  read: boolean;
}) {
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<RepoIssues | null>(null);
  const [error, setError] = useState<{ text: string } | null>(null);
  const ref = useRefusedFocus<HTMLFormElement>(error);
  useUnsaved(text.trim() !== '');
  const stillShown = useStillShown();
  const repo = repoSlug(text);
  const taken = takenBy(projects, projectKey, repo);
  const issues = chosen ?? (taken === null ? 'all' : 'labelled');
  const labels = projects.find((project) => project.key === projectKey)?.issueLabels ?? [];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const refusal = repoRefusal(repos, text);
    if (refusal !== null) {
      setError({ text: refusal });
      return;
    }
    setError(null);
    const shown = stillShown();
    onAdd(repo, issues, (why) => {
      if (shown()) setError({ text: why });
      else failed(leftUnsaved('Repositories', ['Repository'], why));
    });
  };
  return (
    <Blanks ref={ref} onSubmit={submit} aria-label="Add a repository" data-testid="repository-form">
      <Field label="Repository" error={error?.text}>
        {(control) => (
          <Input
            {...control}
            value={text}
            placeholder="owner/name"
            autoComplete="off"
            autoFocus={opened}
            readOnly={saving}
            data-testid="repository-input"
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
              if (event.target.value.trim() !== '') onTyped?.();
            }}
          />
        )}
      </Field>
      <p className="text-lg font-semibold">
        <IssueWord
          what="which of its issues become tickets"
          value={issues}
          takenBy={taken}
          onChoose={setChosen}
          read={read}
        />{' '}
        {issuesRest(issues, read)}
        {taken === null ? null : ` ${takenSentence(taken, issues === 'off' || labels.length === 0, read)}`}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4.5 gap-y-2">
        <Button type="submit" variant={main ? 'default' : 'outline'} loading={saving} data-testid="repository-add">
          Add repository
        </Button>
        {first ? null : (
          <Button type="button" variant="text" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </Blanks>
  );
}
