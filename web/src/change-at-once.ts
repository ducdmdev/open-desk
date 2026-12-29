import { type Act, busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { savedFirst } from '@web/settings-save-model.ts';

export type ChangeAnswer =
  | { status: 'done'; said: string; undo?: Step | undefined }
  | { status: 'stale'; by: string | null; mine: Step; theirs: () => void }
  | { status: 'failed'; message: string; again: boolean }
  | { status: 'held' };

export type Step = () => Promise<ChangeAnswer>;

type Offer = (text: string, ...acts: Act[]) => void;

export function changeAtOnce(step: Step, offer: Offer = failed): void {
  inTurn(() => {
    busy('Saving');
    void step().then((answer) => answered(answer, step, offer));
  });
}

function answered(answer: ChangeAnswer, step: Step, offer: Offer): void {
  switch (answer.status) {
    case 'done': {
      const { undo } = answer;
      done(answer.said, undo === undefined ? undefined : () => changeAtOnce(undo));
      return;
    }
    case 'stale':
      offer(
        savedFirst(answer.by),
        { name: 'Save mine', run: () => changeAtOnce(answer.mine, offer) },
        { name: 'Take theirs', main: true, run: answer.theirs },
      );
      return;
    case 'failed': {
      const acts = answer.again ? [{ name: 'Try again', main: true, run: () => changeAtOnce(step, offer) }] : [];
      offer(answer.message, ...acts);
      return;
    }
    case 'held':
      settle();
      return;
    default:
      answer satisfies never;
  }
}
