import type { InvitedUser, InviteRole } from '@web/api.ts';
import { failed } from '@web/bar.ts';
import { describeApiError } from '@web/board-model.ts';
import { Blanks } from '@web/components/blanks.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  INVITE_HINT,
  inviteLogin,
  inviteRefusal,
  LINK_CHOICES,
  loginRefusal,
  neverHere,
  type Person,
  ROLE_CHOICES,
  roleQuestion,
} from '@web/people-model.ts';
import { useSession } from '@web/session.tsx';
import { leftUnsaved } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Field } from '@web/ui/field.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { Word } from '@web/ui/word.tsx';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, useRef, useState } from 'react';

function madeAdminBy(people: readonly Person[], login: string, role: InviteRole): Person | undefined {
  if (role !== 'admin') return undefined;
  return people.find(
    (person) =>
      person.role === 'member' &&
      (person.invitedAt === null || !neverHere(person)) &&
      !person.lockedOut &&
      person.githubLogin?.toLowerCase() === login.toLowerCase(),
  );
}

export function InvitePerson({
  people,
  onInvited,
  onRefused,
  onCancel,
}: {
  people: readonly Person[];
  onInvited: (user: InvitedUser, chosen: InviteRole, confirmed: Person | undefined) => void;
  onRefused: () => void;
  onCancel: () => void;
}) {
  const { api, me } = useSession();
  const [login, setLogin] = useState('');
  const [role, setRole] = useState<InviteRole>('member');
  const [links, setLinks] = useState(true);
  const [refused, setRefused] = useState<{ text: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const ref = useRefusedFocus<HTMLFormElement>(refused);
  const release = useUnsaved(login.trim() !== '');
  const stillShown = useStillShown();
  const promotedNow = () => madeAdminBy(people, inviteLogin(login), role);
  const question = useQuestionAbout(() => JSON.stringify([login, role, links, promotedNow()?.id ?? null]));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    setProblem(null);
    const wrong = loginRefusal(login, me);
    if (wrong !== null) {
      setRefused({ text: wrong });
      return;
    }
    setRefused(null);
    const promoted = promotedNow();
    if (promoted === undefined) void send(undefined);
    else askFirst(promoted);
  };

  const askFirst = (person: Person) => {
    const { text, name } = roleQuestion(person, 'admin');
    question.put({
      text,
      yes: { name, run: () => void send(person) },
      no: { name: 'Leave it', main: true, escape: true, run: () => undefined },
      again: () => latest.current?.(),
    });
  };

  const latest = useRef<(() => void) | null>(null);
  latest.current = () => {
    const promoted = promotedNow();
    if (promoted !== undefined) askFirst(promoted);
  };

  const send = async (confirmed: Person | undefined) => {
    const shown = stillShown();
    setSending(true);
    const result = await api.inviteUser(inviteLogin(login), role, links);
    setSending(false);
    if (result.ok) {
      release();
      onInvited(result.data, role, confirmed);
      return;
    }
    if (result.error.kind === 'unauthorized') return;
    const found = inviteRefusal(result.error, inviteLogin(login), people);
    onRefused();
    if (!shown()) {
      failed(leftUnsaved('People', ['Invitation'], found.field ?? describeApiError(result.error)));
      return;
    }
    setProblem(found.problem);
    if (found.field !== null) setRefused({ text: found.field });
  };

  return (
    <Blanks
      ref={ref}
      className="[&_input]:max-w-90"
      onSubmit={submit}
      aria-label="Invite a person"
      data-testid="invite-form"
    >
      <Field label="GitHub login" hideLabel hint={INVITE_HINT} error={refused?.text}>
        {(control) => (
          <Input
            {...control}
            value={login}
            placeholder="GitHub login"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            readOnly={sending}
            data-testid="invite-login"
            onChange={(event) => {
              setLogin(event.target.value);
              setRefused(null);
            }}
          />
        )}
      </Field>
      <p className="text-lg font-semibold" data-testid="invite-sentence">
        can sign in as{' '}
        <Word
          what="the role"
          items={ROLE_CHOICES.map((choice) => (
            <DropdownMenuItem
              key={choice.value}
              checked={choice.value === role}
              hint={choice.hint}
              onSelect={() => setRole(choice.value)}
            >
              {choice.name}
            </DropdownMenuItem>
          ))}
        >
          {ROLE_CHOICES.find((choice) => choice.value === role)?.name ?? ''}
        </Word>
        ,{' '}
        <Word
          what="who sees GitHub links"
          items={LINK_CHOICES.map((choice) => (
            <DropdownMenuItem
              key={choice.name}
              checked={choice.value === links}
              hint={choice.hint}
              onSelect={() => setLinks(choice.value)}
            >
              {choice.name}
            </DropdownMenuItem>
          ))}
        >
          {LINK_CHOICES.find((choice) => choice.value === links)?.name ?? ''}
        </Word>
        .
      </p>
      {problem === null ? null : (
        <div data-testid="invite-problem" role="alert">
          <Hint tone="danger">{problem}</Hint>
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4.5 gap-y-2">
        <Button type="submit" loading={sending} data-testid="invite-send">
          Invite person
        </Button>
        <Button type="button" variant="text" disabled={sending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Blanks>
  );
}
