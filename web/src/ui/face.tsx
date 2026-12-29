import { initials } from '@web/format.ts';
import { list } from '@web/say.ts';
import { cn } from '@web/ui/cn.ts';

export type FaceKind = 'person' | 'you' | 'desk';

export type Person = { id?: string; name: string; kind?: FaceKind };

const FACE_STYLES: Record<FaceKind, string> = {
  person: 'bg-surface-active text-ink',
  you: 'bg-deep text-deep-on',
  desk: 'bg-surface-sunken text-ink-quiet',
};

const FACE_SHAPE = 'inline-grid shrink-0 place-items-center rounded-full font-bold leading-none';

function called({ name, kind = 'person' }: Person): string {
  return kind === 'you' ? 'You' : name;
}

function sized(size: number) {
  return { width: size, height: size, fontSize: size * 0.38 };
}

export function Face({
  name,
  kind = 'person',
  mark,
  size = 26,
  className,
}: Person & { mark?: string; size?: number; className?: string }) {
  return (
    <span
      aria-hidden
      title={called({ name, kind })}
      className={cn(FACE_SHAPE, FACE_STYLES[kind], className)}
      style={sized(size)}
    >
      {mark ?? initials(name)}
    </span>
  );
}

export function Faces({ people, size = 24, max = 2 }: { people: readonly Person[]; size?: number; max?: number }) {
  if (people.length === 0) return null;
  const names = list(people.map(called));
  return (
    <span title={names} className="inline-flex shrink-0 items-center">
      {people.slice(0, max).map((person) => (
        <Face
          key={person.id ?? person.name}
          {...person}
          size={size}
          className="ring-2 ring-surface-page not-first:-ml-0.75"
        />
      ))}
      {people.length > max ? (
        <span
          aria-hidden
          className={cn(FACE_SHAPE, '-ml-0.75 bg-surface-active text-ink ring-2 ring-surface-page')}
          style={sized(size)}
        >
          +{people.length - max}
        </span>
      ) : null}
      <span className="sr-only">{names}</span>
    </span>
  );
}
