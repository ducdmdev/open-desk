import type { DeskUser, InvitedUser, InviteRole } from '@web/api.ts';
import { ask, done, useBar } from '@web/bar.ts';
import { changeAtOnce } from '@web/change-at-once.ts';
import { InvitePerson } from '@web/components/invite-person.tsx';
import { PersonRow } from '@web/components/person-row.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { nowIso } from '@web/format.ts';
import { useInstallation } from '@web/installation.ts';
import {
  invitedQuestion,
  lockQuestion,
  type Person,
  peopleOf,
  peopleSaid,
  replaceUser,
  roleQuestion,
} from '@web/people-model.ts';
import { useSession } from '@web/session.tsx';
import { Button } from '@web/ui/button.tsx';
import { Rows } from '@web/ui/row.tsx';
import { useCopy } from '@web/ui/use-copy.ts';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useKeptPlaces } from '@web/use-kept-places.ts';
import { usePeopleChange } from '@web/use-people-change.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';

const LEAVE_IT = { name: 'Leave it', main: true, escape: true, run: () => undefined };

function People({
  users,
  stale,
  reload,
  update,
}: {
  users: readonly DeskUser[];
  stale: string | null;
  reload: () => Promise<void>;
  update: (change: (current: DeskUser[]) => DeskUser[]) => void;
}) {
  const { me } = useSession();
  const signIn = useInstallation()?.signIn;
  const saving = useBar()?.tone === 'busy';
  const [open, setOpen] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  const change = usePeopleChange({ update, reload });
  const address = useCopy(window.location.origin);
  const now = nowIso();
  const people = useKeptPlaces(peopleOf(users, me), (person) => person.id);
  const { say, sub } = peopleSaid(people, signIn, now);
  const found = (id: string) => people.find((person) => person.id === id);
  const question = useQuestionAbout((id) => {
    const person = found(id);
    return JSON.stringify(person === undefined ? null : [person.role, person.lockedOut, person.seesGithub]);
  });
  const latest = useRef<{ askRole: (id: string, role: InviteRole) => void; askLock: (id: string) => void } | null>(
    null,
  );

  const askRole = (person: Person, role: InviteRole) => {
    const { text, name } = roleQuestion(person, role);
    question.put({
      text,
      subject: person.id,
      yes: { name, run: () => changeAtOnce(change.role(person, role)) },
      no: LEAVE_IT,
      again: () => latest.current?.askRole(person.id, role),
    });
  };

  const askLock = (person: Person) => {
    if (person.lockedOut) return changeAtOnce(change.lock(person));
    const { text, name } = lockQuestion(person);
    question.put({
      text,
      subject: person.id,
      yes: { name, run: () => changeAtOnce(change.lock(person)) },
      no: LEAVE_IT,
      again: () => latest.current?.askLock(person.id),
    });
  };

  latest.current = {
    askRole: (id, role) => {
      const person = found(id);
      if (person !== undefined && person.role !== role) askRole(person, role);
    },
    askLock: (id) => {
      const person = found(id);
      if (person !== undefined && !person.lockedOut) askLock(person);
    },
  };

  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => add.current?.focus());
  };

  const tell = (user: DeskUser, here: boolean, chosen: InviteRole) => {
    const [person] = peopleOf([user], me);
    if (person === undefined) return;
    const invited = invitedQuestion(person.name, chosen, person.role, here);
    const next = invited.change;
    if (next === null) {
      if (here) done(invited.text);
      else ask(invited.text, { name: 'Copy address', main: true, run: () => void address.copy() });
      return;
    }
    question.put({
      text: invited.text,
      subject: person.id,
      yes: { name: roleQuestion(person, next).name, run: () => changeAtOnce(change.role(person, next)) },
      no: LEAVE_IT,
      again: () => latest.current?.askRole(person.id, next),
    });
  };

  const invited = ({ here, ...user }: InvitedUser, chosen: InviteRole, confirmed: Person | undefined) => {
    update((current) => replaceUser(current, user));
    setOpen(false);
    requestAnimationFrame(() => {
      add.current?.focus();
      if (here === true && confirmed !== undefined) changeAtOnce(change.role(confirmed, chosen));
      else tell(user, here === true, chosen);
    });
  };

  return (
    <SettingsPage
      name="People"
      say={say}
      sub={sub}
      warnings={[stale]}
      actions={
        open ? undefined : (
          <Button ref={add} type="button" onClick={() => setOpen(true)} data-testid="invite-open">
            <Plus aria-hidden />
            Invite person
          </Button>
        )
      }
      wide
      testId="settings-people"
    >
      {open ? (
        <InvitePerson people={people} onInvited={invited} onRefused={() => void reload()} onCancel={close} />
      ) : null}
      <Rows aria-label="People" data-testid="people-list">
        {people.map((person) => (
          <PersonRow
            key={person.id}
            person={person}
            signIn={signIn}
            now={now}
            saving={saving}
            onRole={() => askRole(person, person.role === 'admin' ? 'member' : 'admin')}
            onGithub={() => changeAtOnce(change.github(person))}
            onLock={() => askLock(person)}
          />
        ))}
      </Rows>
    </SettingsPage>
  );
}

export function PeoplePage() {
  const { api } = useSession();
  const saving = useBar()?.tone === 'busy';
  const { resource, reload, update, stale } = useSettingsData(() => api.listUsers(), 'users');
  useAutoRefresh({ reload, paused: saving || resource.state === 'error' });
  if (resource.state === 'loading') return <SettingsWait testId="people-loading" />;
  if (resource.state === 'error') {
    return <SettingsFailed name="People" error={resource.error} onRetry={() => void reload()} testId="people-error" />;
  }
  return <People users={resource.data} stale={stale} reload={reload} update={update} />;
}
