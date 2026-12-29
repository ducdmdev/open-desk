import type { ApiError, ApiResult, DeskUser, InviteRole } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import type { ChangeAnswer, Step } from '@web/change-at-once.ts';
import {
  alreadySaid,
  changeRefusal,
  githubSaid,
  lockSaid,
  type Person,
  replaceUser,
  roleSaid,
} from '@web/people-model.ts';
import { useSession } from '@web/session.tsx';
import { notSaved, passing } from '@web/settings-save-model.ts';

type Store = {
  update: (change: (current: DeskUser[]) => DeskUser[]) => void;
  reload: () => Promise<void>;
};

type Target = {
  holds: (user: DeskUser) => boolean;
  write: () => Promise<ApiResult<DeskUser>>;
};

type Outcome = { said: string; already: string; undo?: Step | undefined };

export function usePeopleChange({ update, reload }: Store) {
  const { api } = useSession();

  const refused = (error: ApiError, person: Person): ChangeAnswer => {
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: notSaved(describeApiError(error)), again: true };
    void reload();
    return { status: 'failed', message: notSaved(changeRefusal(error, person.first)), again: false };
  };

  const step =
    (person: Person, target: Target, outcome: Outcome): Step =>
    async (): Promise<ChangeAnswer> => {
      const listed = await api.listUsers();
      if (!listed.ok) return refused(listed.error, person);
      const current = listed.data.find((user) => user.id === person.id);
      if (current === undefined) {
        update(() => listed.data);
        return { status: 'failed', message: notSaved(`${person.first} is gone.`), again: false };
      }
      if (target.holds(current)) {
        update(() => listed.data);
        return { status: 'done', said: outcome.already };
      }
      const result = await target.write();
      if (!result.ok) return refused(result.error, person);
      update((known) => replaceUser(known, result.data));
      return { status: 'done', said: outcome.said, undo: outcome.undo };
    };

  const reversible = (person: Person, forth: Target, back: Target, said: string, already: string): Step =>
    step(person, forth, {
      said,
      already,
      undo: step(person, back, { said: 'Undone.', already: 'Undone.' }),
    });

  const roleTarget = (id: string, role: InviteRole): Target => ({
    holds: (user) => user.role === role,
    write: () => api.setUserRole(id, role),
  });
  const linksTarget = (id: string, sees: boolean): Target => ({
    holds: (user) => (user.internalTeam === true) === sees,
    write: () => api.setUserInternalTeam(id, sees),
  });
  const lockTarget = (id: string, out: boolean): Target => ({
    holds: (user) => user.disabled === out,
    write: () => api.setUserDisabled(id, out),
  });

  return {
    role: (person: Person, role: InviteRole): Step =>
      reversible(
        person,
        roleTarget(person.id, role),
        roleTarget(person.id, person.role),
        roleSaid(person, role),
        alreadySaid.role(person, role),
      ),
    github: (person: Person): Step =>
      reversible(
        person,
        linksTarget(person.id, !person.seesGithub),
        linksTarget(person.id, person.seesGithub),
        githubSaid(person, !person.seesGithub),
        alreadySaid.github(person, !person.seesGithub),
      ),
    lock: (person: Person): Step =>
      reversible(
        person,
        lockTarget(person.id, !person.lockedOut),
        lockTarget(person.id, person.lockedOut),
        lockSaid(person, !person.lockedOut),
        alreadySaid.lock(person, !person.lockedOut),
      ),
  };
}
