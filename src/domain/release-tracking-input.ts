import { releaseTrackingOutcomeEnum } from '@desk/database/schemas/release-tracking-rules.ts';
import type { TrackingRuleInput } from '@desk/domain/release-tracking-rules.ts';
import { ticketSourceInput, ticketTypeInput } from '@desk/domain/ticket-input.ts';
import { z } from 'zod';

const MAX_LISTED_VALUES = 200;
const MAX_BODY_RULES = 1_000;
const MAX_BODY_NOTE = 10_000;
const MAX_BODY_VALUE = 200;

export const TrackingRuleBody = z
  .object({
    outcome: z
      .enum(releaseTrackingOutcomeEnum.enumValues)
      .describe('tracked or untracked: what the first matching rule decides'),
    labels: z
      .array(z.string().max(MAX_BODY_VALUE))
      .max(MAX_LISTED_VALUES)
      .nullish()
      .describe('Any of these labels (ticket labels or GitHub labels, any case); empty matches every ticket'),
    sources: z
      .array(ticketSourceInput)
      .max(MAX_LISTED_VALUES)
      .nullish()
      .describe('Any of these sources: error, github or desk; empty matches every source'),
    types: z
      .array(ticketTypeInput)
      .max(MAX_LISTED_VALUES)
      .nullish()
      .describe('Any of these ticket types: bug, feature or task; empty matches every type'),
    repos: z
      .array(z.string().max(MAX_BODY_VALUE))
      .max(MAX_LISTED_VALUES)
      .nullish()
      .describe('Any of these repositories as owner/name, any case; empty matches every repository'),
    note: z.string().max(MAX_BODY_NOTE).nullish().describe('Why the rule exists, up to 200 characters'),
    position: z.number().nullish().describe('Ignored: the order of the array is the order of the rules'),
    summary: z.string().nullish().describe('Ignored: built from the rule'),
  })
  .strict();

export const CLOSING_ASK =
  "Rules that close tickets need the person's yes first, as nothing reopens them: ask them, then send closeTickets: true.";

export const TrackingRulesBody = z
  .object({
    revision: z.string().nonempty().max(128).describe('The revision of the rules you read'),
    rules: z.array(TrackingRuleBody).max(MAX_BODY_RULES),
    closeTickets: z.boolean().nullish().describe(CLOSING_ASK),
    preview: z.boolean().nullish(),
  })
  .strict();

export type TrackingRuleBodyType = z.infer<typeof TrackingRuleBody>;

export function toTrackingRuleInput(body: TrackingRuleBodyType): TrackingRuleInput {
  return {
    outcome: body.outcome,
    labels: body.labels ?? [],
    sources: body.sources ?? [],
    types: body.types ?? [],
    repos: body.repos ?? [],
    note: body.note,
  };
}
