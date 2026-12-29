import type { ListedErrorSource, SetupState, SourceTokenView } from '@web/api.ts';
import { hasRoomForToken, newSourcePath, sourcePath, tokenEnded, unusedToken } from '@web/error-sources-model.ts';
import { count } from '@web/say.ts';
import { PEOPLE_PATH, PROJECTS_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import { newsPath } from '@web/ticket-key.ts';

export const TOKEN_QUESTION = 'You never see this token again. Leave?';

export type Stage = 'project' | 'program' | 'error' | 'client' | 'done';

export type Reach = 'works' | 'testing' | 'fails' | 'stopped';

type GuideFacts = { project: boolean; source: boolean; arrived: boolean; aiClientUsed: boolean };

export function stageOf({ project, source, arrived, aiClientUsed }: GuideFacts): Stage {
  if (arrived) return aiClientUsed ? 'done' : 'client';
  if (source) return 'error';
  return project ? 'program' : 'project';
}

export function headline(stage: Stage, reach: Reach): string {
  switch (stage) {
    case 'project':
      return 'What is your product called?';
    case 'program':
      return 'How do its errors get here?';
    case 'error':
      return errorHeadline(reach);
    case 'client':
    case 'done':
      return 'Your first error is in.';
    default:
      return stage satisfies never;
  }
}

function errorHeadline(reach: Reach): string {
  switch (reach) {
    case 'testing':
      return 'The desk reads your logs now.';
    case 'fails':
      return 'The desk cannot reach it.';
    case 'stopped':
      return 'Nothing comes in from it now.';
    case 'works':
      return 'The first error opens a ticket here.';
    default:
      return reach satisfies never;
  }
}

export type StepState = 'done' | 'now' | 'later' | 'failing';

export type GuideStep = { number: number; label: string; to: string | null; state: StepState };

const STAGE_AT: Record<Stage, number> = { project: 0, program: 1, error: 2, client: 3, done: 4 };

type StepFacts = {
  stage: Stage;
  reach: Reach;
  project: { key: string; name: string } | null;
  source: { project: string; key: string; name: string } | null;
  ticket: { key: string } | null;
};

function stateOfStep(index: number, at: number, failing: boolean): StepState {
  if (index < at) return 'done';
  if (index > at) return 'later';
  return failing ? 'failing' : 'now';
}

export function guideSteps({ stage, reach, project, source, ticket }: StepFacts): GuideStep[] {
  const reaching = stage === 'error' && (reach === 'testing' || reach === 'fails');
  const at = reaching ? STAGE_AT.program : STAGE_AT[stage];
  const named = project === null ? null : { label: project.name, to: projectSettingsPath(project.key) };
  const connected =
    source === null || reaching ? null : { label: source.name, to: sourcePath(source.project, source.key) };
  const arrived = ticket === null ? null : { label: 'The first error', to: newsPath(ticket.key) };
  const steps = [
    named ?? { label: 'Name your project', to: null },
    connected ?? { label: 'Connect a program', to: null },
    arrived ?? { label: 'See the first error', to: null },
    { label: 'Connect your AI client', to: null },
  ];
  return steps.map((step, index) => ({
    number: index + 1,
    ...step,
    state: stateOfStep(index, at, reach === 'fails'),
  }));
}

type ReachFacts = {
  pulls: boolean;
  health: ListedErrorSource['health'];
  failed: boolean | null;
  reading: boolean;
  holding: boolean;
};

export function reachOf({ pulls, health, failed, reading, holding }: ReachFacts): Reach {
  if (health === 'off' || health === 'broken') return 'stopped';
  if (!pulls) {
    const mute = (health === 'no_token' && !holding) || health === 'failing';
    return mute ? 'stopped' : 'works';
  }
  if (health === 'unknown') return 'stopped';
  if (health === 'failing' || (failed === true && health !== 'healthy')) return 'fails';
  if (health !== 'healthy' && (reading || failed === null)) return 'testing';
  return 'works';
}

type LineOffer = { say: string | null; room: boolean };

export function lineOffer(tokens: readonly SourceTokenView[], now: string): LineOffer {
  if (tokens.every((token) => tokenEnded(token, now))) return { say: null, room: true };
  if (unusedToken(tokens, now) !== null) {
    return { say: 'The token cannot be shown again. A new token ends it.', room: true };
  }
  if (!hasRoomForToken(tokens, now)) return { say: 'Revoke a token to make another.', room: false };
  return { say: 'The token cannot be shown again. It keeps working.', room: true };
}

export type Extra = { name: string; why: string; deed: string; to: string };

function programToConnect(project: string | null): Extra {
  return {
    name: 'Connect a program',
    why: 'Its errors open tickets here.',
    deed: 'Add error source',
    to: project === null ? PROJECTS_PATH : newSourcePath(project),
  };
}

export function stillToAdd({
  project,
  connected,
  have,
  aiClientUsed,
}: {
  project: string | null;
  connected: boolean;
  have: Pick<SetupState['have'], 'repositories' | 'people'>;
  aiClientUsed: boolean | null;
}): Extra[] {
  const extras: (Extra | null)[] = [
    connected ? null : programToConnect(project),
    aiClientUsed === false
      ? { name: 'Your AI client', why: 'It works on the tickets for you.', deed: 'Connect it', to: '/connect' }
      : null,
    project === null || have.repositories.includes(project)
      ? null
      : {
          name: 'Repositories',
          why: 'Issues and pull requests reach the tickets.',
          deed: 'Add repository',
          to: projectSettingsPath(project, 'repositories'),
        },
    have.people
      ? null
      : { name: 'People', why: 'They see the tickets and take some.', deed: 'Invite person', to: PEOPLE_PATH },
  ];
  return extras.filter((extra) => extra !== null);
}

export function canStillAdd(value: number): string {
  return `${count(value, 'thing')} can still be added.`;
}

const PUT_AWAY = 'Close this for every admin?';

export function forgetQuestion(holding: boolean): string {
  return holding ? `${PUT_AWAY} You never see this token again.` : PUT_AWAY;
}
