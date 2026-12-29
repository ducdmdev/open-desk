import { ticketPriorityEnum, ticketSeverityEnum, ticketSourceEnum } from '@desk/database/schemas/tickets.ts';
import { PROJECT_KEY_PATTERN } from '@desk/domain/projects.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { z } from 'zod';

export const MAX_BOARD_VIEW_NAME_LENGTH = 80;
export const MAX_BOARD_VIEW_TEXT_LENGTH = 200;

const MAX_FACET_LENGTH = 100;
const MAX_ENVIRONMENT_LENGTH = 120;

const facetInput = z.string().trim().nonempty().max(MAX_FACET_LENGTH);
const environmentInput = z.string().trim().nonempty().max(MAX_ENVIRONMENT_LENGTH);
const userIdInput = z.uuidv7();

const projectInput = z.string().trim().regex(PROJECT_KEY_PATTERN);

export const BOARD_VIEW_KINDS = ['error', 'bug', 'issue', 'filed'] as const;
export const BOARD_VIEW_STATES = ['new', 'failing', 'blocked'] as const;
export const BOARD_VIEW_ORDERS = ['urgent', 'changed', 'often', 'seen'] as const;

const assigneeInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }).strict(),
  z.object({ kind: z.literal('me') }).strict(),
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('nobody') }).strict(),
  z.object({ kind: z.literal('user'), id: userIdInput, handle: facetInput }).strict(),
]);

const creatorInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }).strict(),
  z.object({ kind: z.literal('me') }).strict(),
  z.object({ kind: z.literal('user'), id: userIdInput, handle: facetInput }).strict(),
]);

export const boardViewNameInput = z.string().overwrite(oneSpaced).nonempty().max(MAX_BOARD_VIEW_NAME_LENGTH);

export const BoardFiltersInput = z
  .object({
    text: z.string().trim().max(MAX_BOARD_VIEW_TEXT_LENGTH),
    submitted: z.boolean().default(false),
    origin: z
      .object({ source: z.enum(ticketSourceEnum.enumValues).nullable(), project: projectInput.nullable() })
      .strict(),
    assignee: assigneeInput,
    createdBy: creatorInput.nullish(),
    label: facetInput.nullable(),
    severity: z.enum(ticketSeverityEnum.enumValues).nullable(),
    priority: z.enum(ticketPriorityEnum.enumValues).nullable(),
    environment: environmentInput.nullable(),
    muted: z.boolean().nullish(),
    kind: z.enum(BOARD_VIEW_KINDS).nullish(),
    is: z.enum(BOARD_VIEW_STATES).nullish(),
    order: z.enum(BOARD_VIEW_ORDERS).nullish(),
  })
  .strict();

export type SavedBoardFilters = z.infer<typeof BoardFiltersInput>;

export const SavedBoardViewBody = z.object({ name: boardViewNameInput, filters: BoardFiltersInput }).strict();

export function hasSavedFilters(filters: SavedBoardFilters): boolean {
  return (
    filters.text !== '' ||
    filters.origin.source !== null ||
    filters.origin.project !== null ||
    filters.assignee.kind !== 'all' ||
    (filters.createdBy != null && filters.createdBy.kind !== 'all') ||
    filters.label !== null ||
    filters.severity !== null ||
    filters.priority !== null ||
    filters.environment !== null ||
    filters.muted === true ||
    filters.kind != null ||
    filters.is != null
  );
}
