import type { DeskIgnoreRule, IgnoreRule, IgnoreRules } from '@web/api.ts';
import { done } from '@web/bar.ts';
import { describeApiError } from '@web/board-model.ts';
import { type ChangeAnswer, changeAtOnce, type Step } from '@web/change-at-once.ts';
import { IgnoreRuleForm, type Start } from '@web/components/ignore-rule-form.tsx';
import { IgnoreRuleRow } from '@web/components/ignore-rule-row.tsx';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { focusAfterRemoval } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import {
  deleteQuestion,
  IGNORE_LIMITS,
  ignoreRefusal,
  ignoreSaid,
  type Staying,
  switchedSentence,
} from '@web/ignore-rules-model.ts';
import { number } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { notSaved, passing } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Rows } from '@web/ui/row.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useKeptPlaces } from '@web/use-kept-places.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useResource } from '@web/use-resource.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { Plus } from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

const NAME = 'Ignore rules';

const HEADING = '[data-testid="settings-ignored"] h2';

type Data = ReturnType<typeof useSettingsData<IgnoreRules>>;

type Listed = { wide: false; rule: IgnoreRule } | { wide: true; rule: DeskIgnoreRule };

function ordered({ rules, deskRules }: IgnoreRules): Listed[] {
  const listed: Listed[] = [
    ...rules.map((rule): Listed => ({ wide: false, rule })),
    ...deskRules.map((rule): Listed => ({ wide: true, rule })),
  ];
  return [...listed.filter(({ rule }) => rule.enabled), ...listed.filter(({ rule }) => !rule.enabled)];
}

function useRuleChanges(projectKey: string, data: Data, afterRemoval: () => void) {
  const { api } = useSession();
  const question = useQuestionAbout((id) => {
    const listed = data.resource.state === 'ready' ? ordered(data.resource.data) : [];
    const rule = listed.find((found) => found.rule.id === id)?.rule;
    return JSON.stringify(rule === undefined ? null : [rule.field, rule.pattern, rule.enabled]);
  });
  const replace = (next: IgnoreRule | DeskIgnoreRule) =>
    data.update((list) =>
      'project' in next
        ? { ...list, rules: list.rules.map((rule) => (rule.id === next.id ? next : rule)) }
        : { ...list, deskRules: list.deskRules.map((rule) => (rule.id === next.id ? next : rule)) },
    );
  const forget = (id: string) =>
    data.update((list) => ({
      ...list,
      rules: list.rules.filter((rule) => rule.id !== id),
      deskRules: list.deskRules.filter((rule) => rule.id !== id),
    }));

  const failure = (error: Parameters<typeof ignoreRefusal>[0]): ChangeAnswer => {
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: notSaved(describeApiError(error)), again: true };
    void data.reload();
    const why = ignoreRefusal(error).problem ?? describeApiError(error);
    return { status: 'failed', message: notSaved(why), again: false };
  };

  const flip =
    (id: string, enabled: boolean, said: string, undo: boolean): Step =>
    async () => {
      const result = await api.setIgnoreRuleEnabled(projectKey, id, enabled);
      if (!result.ok) return failure(result.error);
      replace(result.data);
      return { status: 'done', said, undo: undo ? flip(id, !enabled, 'Undone.', false) : undefined };
    };

  const remove =
    (id: string, said: string, refocus: () => void): Step =>
    async () => {
      const result = await api.deleteIgnoreRule(projectKey, id);
      const gone = !result.ok && result.error.kind === 'request_failed' && result.error.status === 404;
      if (!result.ok && !gone) return failure(result.error);
      refocus();
      forget(id);
      afterRemoval();
      return { status: 'done', said };
    };

  return {
    onSwitch: (rule: IgnoreRule | DeskIgnoreRule) =>
      changeAtOnce(flip(rule.id, !rule.enabled, switchedSentence(!rule.enabled), true)),
    onDelete: (rule: IgnoreRule | DeskIgnoreRule, from: HTMLElement | null) => {
      const refocus = focusAfterRemoval(from, HEADING);
      question.put({
        text: deleteQuestion(rule.pattern, !('project' in rule)),
        subject: rule.id,
        yes: { name: 'Delete rule', run: () => changeAtOnce(remove(rule.id, 'Rule deleted.', refocus)) },
        no: { name: 'Keep it', main: true, escape: true, run: () => undefined },
      });
    },
    onUndoCreated: (rule: IgnoreRule, refocus: () => void) => changeAtOnce(remove(rule.id, 'Undone.', refocus)),
  };
}

function joint(index: number, last: boolean): string {
  if (index === 0) return '';
  return last ? ' and ' : ', ';
}

function Stays({ made }: { made: Staying }) {
  return (
    <Hint tone="good" className="mt-3">
      {made.shown.map((key, index) => (
        <Fragment key={key}>
          {joint(index, index === made.shown.length - 1 && made.more === 0)}
          <Link to={`/tickets/${key}`} className={SAID}>
            {key}
          </Link>
        </Fragment>
      ))}
      {made.more > 0 ? ` and ${number(made.more)} more` : ''} {made.tail}
    </Hint>
  );
}

function StartedRule({
  ticket,
  projectKey,
  form,
}: {
  ticket: string;
  projectKey: string;
  form: (start: Start) => ReactNode;
}) {
  const { api } = useSession();
  const { resource } = useResource(() => api.ignoreSuggestion(ticket), `ignore-suggestion:${ticket}`);
  if (resource.state === 'loading') {
    return (
      <div data-testid="ignore-suggestion-loading">
        <Wait rows={3} />
      </div>
    );
  }
  const found = resource.state === 'ready' && resource.data.project === projectKey ? resource.data.values : null;
  const missing =
    resource.state === 'ready' || (resource.error.kind === 'request_failed' && resource.error.status === 404);
  return form({ ticket, values: found, unread: !missing });
}

function Ignored({ project, stale: projectStale }: LoadedProject) {
  const { api } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const ticket = params.get('ticket');
  const data = useSettingsData(() => api.ignoreRules(project.key), `ignore-rules:${project.key}`);
  const [asked, setAsked] = useState(false);
  const [made, setMade] = useState<Staying | null>(null);
  const [returned, setReturned] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (returned > 0) button.current?.focus();
  }, [returned]);
  const refocus = () => setReturned((count) => count + 1);
  const changes = useRuleChanges(project.key, data, () => setMade(null));

  const { resource } = data;
  const listed = useKeptPlaces(resource.state === 'ready' ? ordered(resource.data) : [], (entry) => entry.rule.id);
  if (resource.state === 'loading') return <SettingsWait testId="ignore-rules-loading" />;
  if (resource.state === 'error') {
    return (
      <SettingsFailed
        name={NAME}
        error={resource.error}
        onRetry={() => void data.reload()}
        testId="ignore-rules-error"
      />
    );
  }

  const { rules, deskRules } = resource.data;
  const now = nowIso();
  const said = ignoreSaid(rules, deskRules, now);
  const open = asked || ticket !== null;
  const full = rules.length >= IGNORE_LIMITS.rules;

  const close = () => {
    setAsked(false);
    if (ticket !== null) void navigate(projectSettingsPath(project.key, 'ignored'), { replace: true });
    refocus();
  };

  const created = (rule: IgnoreRule, stays: Staying | null, stayed: boolean) => {
    data.update((list) => ({ ...list, rules: [...list.rules, rule] }));
    if (stayed) {
      close();
      setMade(stays);
    }
    done('Rule added.', () => changes.onUndoCreated(rule, refocus));
    void data.reload();
  };

  const form = (start: Start | null) => (
    <IgnoreRuleForm
      key={ticket ?? 'new'}
      projectKey={project.key}
      start={start}
      full={full}
      opened={asked}
      onCreated={created}
      onCancel={close}
    />
  );

  return (
    <SettingsPage
      name={NAME}
      of={project.name}
      say={said.say}
      sub={said.sub}
      warnings={[projectStale ?? data.stale]}
      actions={
        open ? undefined : (
          <Button
            ref={button}
            type="button"
            data-testid="ignore-rule-open"
            onClick={() => {
              setMade(null);
              setAsked(true);
            }}
          >
            <Plus aria-hidden />
            Add rule
          </Button>
        )
      }
      wide
      testId="settings-ignored"
    >
      {open && ticket === null ? form(null) : null}
      {ticket === null ? null : <StartedRule key={ticket} ticket={ticket} projectKey={project.key} form={form} />}
      {made === null ? null : <Stays made={made} />}
      {listed.length === 0 && !open ? (
        <p className="mt-2 text-ink-quiet" data-testid="ignore-rules-empty">
          A rule keeps noise from becoming tickets.
        </p>
      ) : (
        <Rows aria-label={NAME}>
          {listed.map((entry) => (
            <IgnoreRuleRow
              key={entry.rule.id}
              rule={entry.rule}
              now={now}
              changes={
                entry.wide && entry.rule.droppedCount === null
                  ? null
                  : {
                      onSwitch: () => changes.onSwitch(entry.rule),
                      onDelete: (from) => changes.onDelete(entry.rule, from),
                    }
              }
            />
          ))}
        </Rows>
      )}
    </SettingsPage>
  );
}

export function ProjectIgnoredPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <Ignored {...loaded} />}</ProjectPage>;
}
