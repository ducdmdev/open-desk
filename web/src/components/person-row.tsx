import { type MenuAction, RowMenu } from '@web/components/row-menu.tsx';
import {
  cameWords,
  HIDDEN_LINKS,
  LOCKED_OUT,
  latelyOf,
  OUTSIDE_HINT,
  type Part,
  type Person,
  roleMark,
  SELF_HINT,
  SELF_LOCK_HINT,
  type SignInWay,
} from '@web/people-model.ts';
import { exact } from '@web/say.ts';
import { Face, type FaceKind } from '@web/ui/face.tsx';
import { Row } from '@web/ui/row.tsx';

function faceOf({ self, lockedOut, signedIn }: Person): FaceKind {
  if (self) return 'you';
  return lockedOut || !signedIn ? 'desk' : 'person';
}

function word(part: string) {
  if (part !== LOCKED_OUT) return part;
  return (
    <span key={part} className="text-danger-ink">
      {part}
    </span>
  );
}

function Lately({ parts, now }: { parts: readonly Part[]; now: string }) {
  return (
    <span>
      {parts.map((part) =>
        typeof part === 'string' ? (
          word(part)
        ) : (
          <time key={part.of} dateTime={part.at} title={exact(part.at, now)} className="whitespace-nowrap">
            {part.said}
          </time>
        ),
      )}
    </span>
  );
}

export function PersonRow({
  person,
  signIn,
  now,
  saving,
  onRole,
  onGithub,
  onLock,
}: {
  person: Person;
  signIn: SignInWay;
  now: string;
  saving: boolean;
  onRole: () => void;
  onGithub: () => void;
  onLock: () => void;
}) {
  const mark = roleMark(person);
  const lately = latelyOf(person, now);
  const came = cameWords(person, signIn, now);
  const actions: (MenuAction | null)[] = [
    {
      name: person.role === 'admin' ? 'Make member' : 'Make admin',
      hint: person.self ? SELF_HINT : undefined,
      disabled: person.self || saving,
      run: onRole,
    },
    {
      name: person.seesGithub ? 'Hide GitHub links' : 'Show GitHub links',
      hint: person.seesGithub ? OUTSIDE_HINT : undefined,
      disabled: saving,
      run: onGithub,
    },
    {
      name: person.lockedOut ? 'Let in again' : 'Lock out',
      hint: person.self ? SELF_LOCK_HINT : undefined,
      danger: !person.lockedOut,
      separated: true,
      disabled: person.self || saving,
      run: onLock,
    },
  ];
  return (
    <Row
      data-testid="person"
      data-id={person.id}
      title={
        <>
          {person.name}
          {person.login === null ? null : (
            <>
              {' '}
              <span className="ml-1.25 text-base font-medium text-ink-quiet">{person.login}</span>
            </>
          )}
        </>
      }
      level={<Face name={person.name} kind={faceOf(person)} size={34} />}
      actionsClassName="max-sm:col-span-1 max-sm:col-start-3 max-sm:row-start-1 max-sm:justify-self-end"
      actions={<RowMenu label={`More for ${person.name}`} testId="person-menu" actions={actions} />}
    >
      <p className="wrap-anywhere" data-testid="person-line">
        {mark === null ? null : (
          <>
            <b>{mark}</b>{' '}
          </>
        )}
        {person.seesGithub ? null : `${HIDDEN_LINKS} `}
        {lately === null ? null : <Lately parts={lately} now={now} />}
        {came === null ? null : ` ${came}`}
      </p>
    </Row>
  );
}
