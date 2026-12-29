import { count, versionSaid } from '@web/say.ts';
import type { ChartDay, StoryChart } from '@web/story-rate.ts';
import { dayLabel } from '@web/ticket-model.ts';
import { cn } from '@web/ui/cn.ts';
import { type KeyboardEvent, type PointerEvent, useState } from 'react';

const said = (day: ChartDay): string => `${dayLabel(day.day)}: ${count(day.count, 'error')}`;

function sizeOf(day: ChartDay, peak: number) {
  if (day.count === 0) return { height: 2 };
  return { height: `calc((100% - 1.5rem) * ${day.count / peak})`, minHeight: 5 };
}

function Bar({ day, peak, on }: { day: ChartDay; peak: number; on: boolean }) {
  return (
    <div className="relative flex h-full min-w-0 flex-col items-center pt-8">
      {day.release === null ? null : (
        <span
          data-testid="activity-release"
          className="absolute top-0 text-xs font-semibold text-ink-quiet after:absolute after:top-5 after:left-1/2 after:h-3 after:border-l-2 after:border-dotted after:border-line-control"
        >
          <span className="block max-w-20 truncate max-tablet:max-w-13">{versionSaid(day.release)}</span>
        </span>
      )}
      <div className="flex min-h-0 w-full flex-1 flex-col items-center justify-end">
        <span className="h-6 shrink-0 text-sm leading-6 font-bold">{on || day.count === peak ? day.count : ''}</span>
        <span
          data-testid="activity-bar"
          className={cn(
            'w-full rounded-t-mark rounded-b-check bg-accent-solid',
            on && 'bg-ink',
            day.count === 0 && 'rounded-none bg-line',
          )}
          style={sizeOf(day, peak)}
        />
      </div>
    </div>
  );
}

const STEPS: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1, Home: -14, End: 14 };

export function ActivityChart({ chart }: { chart: StoryChart }) {
  const [on, setOn] = useState<number | null>(null);
  const { days, peak } = chart;
  const [first] = days;
  if (first === undefined) return null;
  const last = days.length - 1;
  const current = on === null ? null : (days[on] ?? null);
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const index = Math.floor(((event.clientX - box.left) / box.width) * days.length);
    setOn(Math.min(last, Math.max(0, index)));
  };
  const walk = (event: KeyboardEvent) => {
    const step = STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    setOn((now) => Math.min(last, Math.max(0, (now ?? last) + step)));
  };
  const marked = current ?? days[last] ?? first;
  const now = (on ?? last) + 1;
  return (
    <figure className="min-w-0" data-testid="activity-chart">
      <div
        role="slider"
        tabIndex={0}
        aria-label="Errors per day"
        aria-valuemin={1}
        aria-valuemax={days.length}
        aria-valuenow={now}
        aria-valuetext={said(marked)}
        className="grid h-34 touch-pan-y grid-cols-[repeat(14,minmax(0,1fr))] items-stretch gap-1 max-tablet:h-28 max-tablet:gap-0.5"
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => setOn(null)}
        onKeyDown={walk}
        onBlur={() => setOn(null)}
      >
        {days.map((day, index) => (
          <Bar key={day.day} day={day} peak={peak} on={on === index} />
        ))}
      </div>
      <figcaption aria-hidden className="mt-1.5 flex justify-between gap-3 text-sm text-ink-quiet">
        <span>{dayLabel(first.day)}</span>
        <span>{current === null ? 'errors per day' : said(current)}</span>
        <span>Today</span>
      </figcaption>
      <div className="sr-only">
        <table>
          <caption>Errors per day</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Errors</th>
              <th scope="col">Version</th>
            </tr>
          </thead>
          <tbody>
            {days.map((day) => (
              <tr key={day.day}>
                <th scope="row">{dayLabel(day.day)}</th>
                <td>{day.count}</td>
                <td>{day.release}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}
