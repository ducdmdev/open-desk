import { Temporal } from 'temporal-polyfill';

export type StackFrame = { at: number; name: string; location: string; foreign: boolean };

type Stack = { message: string; frames: StackFrame[] };

const FRAME = /^ {2}at (?<name>.+?) \((?<location>.+)\)(?<foreign> \[dependency\])?…?$/;

export function stackView(excerpt: string): Stack {
  const lines = excerpt.split('\n');
  const frames: StackFrame[] = [];
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1] ?? '';
    const found = FRAME.exec(line)?.groups;
    const cut = end === lines.length && line.startsWith('  at ') && line.endsWith('…');
    if (found === undefined && !cut) break;
    frames.unshift({
      at: end - 1,
      name: found?.name ?? line.slice(5),
      location: found?.location ?? '',
      foreign: found?.foreign !== undefined,
    });
    end -= 1;
  }
  return { message: lines.slice(0, end).join('\n'), frames };
}

const FIRST_FRAMES = 2;

export function shownFrames(frames: readonly StackFrame[], everything: boolean): StackFrame[] {
  if (everything) return [...frames];
  const own = frames.filter((frame) => !frame.foreign);
  return (own.length === 0 ? frames : own).slice(0, FIRST_FRAMES);
}

export function hiddenFramesLabel(frames: readonly StackFrame[]): string | null {
  const shown = new Set(shownFrames(frames, false));
  const hidden = frames.filter((frame) => !shown.has(frame));
  if (hidden.length === 0) return null;
  const foreign = hidden.filter((frame) => frame.foreign).length;
  const rest = `${hidden.length} more`;
  return foreign === 0 ? rest : `${rest}, ${foreign} from dependencies`;
}

const CLAMPED_LINES = 12;

const CLAMPED_CHARACTERS = 1_200;

export function clippedText(text: string): string | null {
  const lines = text.split('\n');
  if (text.length <= CLAMPED_CHARACTERS && lines.length <= CLAMPED_LINES) return null;
  return `${lines.slice(0, CLAMPED_LINES).join('\n').slice(0, CLAMPED_CHARACTERS)}…`;
}

export function dayLabel(day: string): string {
  return Temporal.PlainDate.from(day).toLocaleString('en-GB', { day: 'numeric', month: 'short' });
}
