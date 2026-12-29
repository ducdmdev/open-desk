import {
  boardVisibilityEnum,
  workflowCategoryEnum,
  workflowLifecycleRoleEnum,
} from '@desk/database/schemas/workflow-statuses.ts';
import { STATUS_KEY_PATTERN, type StatusInput, type TransitionInput } from '@desk/domain/workflow.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { z } from 'zod';

export const MAX_WORKFLOW_STATUSES = 50;
export const MAX_WORKFLOW_TRANSITIONS = 2_500;

export const workflowStatusKey = z.string().regex(STATUS_KEY_PATTERN).max(64);

export const WorkflowStatusBody = z
  .object({
    key: workflowStatusKey,
    name: z.string().overwrite(oneSpaced).nonempty().max(64),
    category: z.enum(workflowCategoryEnum.enumValues),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    isInitial: z.boolean(),
    isTerminal: z.boolean(),
    lifecycleRole: z.enum(workflowLifecycleRoleEnum.enumValues).nullish(),
    boardVisibility: z
      .enum(boardVisibilityEnum.enumValues)
      .nullish()
      .describe('column or archive; omitted keeps the value of an existing status and gives a new status column'),
    id: z.string().nullish(),
    position: z.number().nullish().describe('Ignored: the order of the array is the board order'),
  })
  .strict();

export const WorkflowTransitionBody = z
  .object({
    from: workflowStatusKey,
    to: workflowStatusKey,
    name: z.string().overwrite(oneSpaced).nonempty().max(64).nullish(),
    id: z.string().nullish(),
  })
  .strict();

export const WORKFLOW_CLOSING_ASK =
  "A save that lets tickets be closed needs the person's yes first, as nothing reopens them: ask them, then send closeTickets: true.";

const closeTickets = z.boolean().nullish();

export const WorkflowStatusesBody = z
  .object({ statuses: z.array(WorkflowStatusBody).nonempty().max(MAX_WORKFLOW_STATUSES), closeTickets })
  .strict();

export const WorkflowTransitionsBody = z
  .object({ transitions: z.array(WorkflowTransitionBody).max(MAX_WORKFLOW_TRANSITIONS) })
  .strict();

export const WorkflowReplaceBody = z
  .object({
    revision: z.string().nonempty().max(128).describe('The revision of the workflow you read (list_statuses)'),
    statuses: z.array(WorkflowStatusBody).nonempty().max(MAX_WORKFLOW_STATUSES),
    transitions: z.array(WorkflowTransitionBody).max(MAX_WORKFLOW_TRANSITIONS),
    closeTickets,
  })
  .strict();

export type WorkflowStatusBodyType = z.infer<typeof WorkflowStatusBody>;
export type WorkflowTransitionBodyType = z.infer<typeof WorkflowTransitionBody>;

export function toStatusInput(body: WorkflowStatusBodyType): StatusInput {
  return {
    key: body.key,
    name: body.name,
    category: body.category,
    color: body.color,
    isInitial: body.isInitial,
    isTerminal: body.isTerminal,
    lifecycleRole: body.lifecycleRole ?? null,
    boardVisibility: body.boardVisibility ?? undefined,
  };
}

export function toTransitionInput(body: WorkflowTransitionBodyType): TransitionInput {
  return { from: body.from, to: body.to, name: body.name ?? null };
}
