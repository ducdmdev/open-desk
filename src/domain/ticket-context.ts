import type { DeskDb } from '@desk/database/schema.ts';
import type { HistoryActorKind, HistoryVia, JsonValue, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import type { WorkflowCategory } from '@desk/database/schemas/workflow-statuses.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';

export type DeskTx = Parameters<Parameters<DeskDb['transaction']>[0]>[0];
export type DbExecutor = DeskDb | DeskTx;

export type TicketActor = {
  kind: HistoryActorKind;
  userId: string | null;
  via: HistoryVia;
  canForce: boolean;
};

export const SYSTEM_JOB_ACTOR: TicketActor = { kind: 'system', userId: null, via: 'job', canForce: true };
export const GITHUB_MIRROR_ACTOR: TicketActor = { kind: 'github', userId: null, via: 'github', canForce: true };

export function actorLabel(actor: TicketActor): string {
  return actor.userId ?? actor.kind;
}

export type TicketStatusRef = {
  id: string;
  key: string;
  name: string;
  category: WorkflowCategory;
};

export type StatusChangedEvent = {
  ticketId: string;
  ticketKey: string;
  from: TicketStatusRef;
  to: TicketStatusRef;
  forced: boolean;
  actor: TicketActor;
  at: string;
  takenBack?: true;
};

export type StatusChangedListener = (event: StatusChangedEvent) => Promise<void> | void;

export type TrackingInputsChangedEvent = {
  ticketId: string;
  ticketKey: string;
  actor: TicketActor;
  at: string;
};

export type TrackingInputsChangedListener = (event: TrackingInputsChangedEvent) => Promise<void> | void;

export type TicketEvents = {
  onStatusChanged(listener: StatusChangedListener): () => void;
  emitStatusChanged(event: StatusChangedEvent): Promise<void>;
  onTrackingInputsChanged(listener: TrackingInputsChangedListener): () => void;
  emitTrackingInputsChanged(event: TrackingInputsChangedEvent): Promise<void>;
};

export type TicketEventsOptions = {
  onListenerError(error: unknown, event: StatusChangedEvent | TrackingInputsChangedEvent): void;
};

export function createTicketEvents(options: TicketEventsOptions): TicketEvents {
  const statusListeners = new Set<StatusChangedListener>();
  const trackingListeners = new Set<TrackingInputsChangedListener>();
  return {
    onStatusChanged(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    async emitStatusChanged(event) {
      for (const listener of [...statusListeners]) {
        try {
          await listener(event);
        } catch (error) {
          options.onListenerError(error, event);
        }
      }
    },
    onTrackingInputsChanged(listener) {
      trackingListeners.add(listener);
      return () => {
        trackingListeners.delete(listener);
      };
    },
    async emitTrackingInputsChanged(event) {
      for (const listener of [...trackingListeners]) {
        try {
          await listener(event);
        } catch (error) {
          options.onListenerError(error, event);
        }
      }
    },
  };
}

export type BufferedTicketEvents = TicketEvents & {
  flushTo(target: TicketEvents): Promise<void>;
};

export function bufferTicketEvents(): BufferedTicketEvents {
  const status: StatusChangedEvent[] = [];
  const tracking: TrackingInputsChangedEvent[] = [];
  return {
    onStatusChanged: () => () => undefined,
    emitStatusChanged: async (event) => {
      status.push(event);
    },
    onTrackingInputsChanged: () => () => undefined,
    emitTrackingInputsChanged: async (event) => {
      tracking.push(event);
    },
    flushTo: async (target) => {
      for (const event of status.splice(0, status.length)) await target.emitStatusChanged(event);
      for (const event of tracking.splice(0, tracking.length)) await target.emitTrackingInputsChanged(event);
    },
  };
}

export const BODY_SEARCH_COVERAGE = ['complete', 'partial', 'rate_limited', 'unavailable', 'skipped'] as const;
export type BodySearchCoverage = (typeof BODY_SEARCH_COVERAGE)[number];

export type BodySearchHit = { repo: string; number: number; nodeId: string };

export type BodySearchResult = { coverage: BodySearchCoverage; hits: BodySearchHit[] };

export type IssueBodySearch = {
  search(request: { text: string; repos: readonly string[] }): Promise<BodySearchResult>;
};

export type TicketDeps = {
  db: DbExecutor;
  clock: DateUtility;
  ids: IdUtility;
  events: TicketEvents;
  access: ProjectAccess;
  bodySearch?: IssueBodySearch | undefined;
};

export type TicketPorts = Omit<TicketDeps, 'access'>;

export type HistoryChange = {
  field: string;
  from: JsonValue;
  to: JsonValue;
  forced?: boolean;
};

export function buildTicketHistoryRow(
  deps: Pick<TicketDeps, 'ids'>,
  input: { ticketId: string; actor: TicketActor; change: HistoryChange; now: Date },
): typeof ticketHistory.$inferInsert {
  const { actor, change } = input;
  return {
    id: deps.ids.generate(),
    ticketId: input.ticketId,
    actorKind: actor.kind,
    actorUserId: actor.userId,
    field: change.field,
    fromValue: change.from,
    toValue: change.to,
    via: actor.via,
    forced: change.forced ?? false,
    createdAt: input.now,
    createdBy: actorLabel(actor),
  };
}
