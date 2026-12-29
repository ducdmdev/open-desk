import { ticketSeverityEnum, triageConfidenceEnum } from '@desk/database/schemas/tickets.ts';
import { z } from 'zod';

export const TriageOutputSchema = z
  .object({
    title: z.string().nonempty().max(90).describe('<operation>: <what fails>, at most 90 characters.'),
    summary: z
      .string()
      .nonempty()
      .max(2_000)
      .describe('2-4 plain sentences for a product owner or tester: what users or the system experience today.'),
    suspectedRootCause: z
      .string()
      .nonempty()
      .max(4_000)
      .describe('Likely cause: one or two plain sentences inferred from the error data alone, worded as a guess.'),
    severity: z
      .enum(ticketSeverityEnum.enumValues)
      .describe(
        'S1 data loss or outage, S2 feature broken for all users, S3 degraded or intermittent, S4 cosmetic or noise',
      ),
    severityReason: z.string().nonempty().max(500).describe('One sentence justifying the severity.'),
    reproduction: z
      .string()
      .nonempty()
      .max(3_000)
      .describe(
        'The example case: numbered steps a user or tester takes that reproduce the failure, or "not derivable from evidence".',
      ),
    expectedResult: z
      .string()
      .nonempty()
      .max(2_000)
      .describe('1-3 plain sentences: what should happen instead, for a tester or product owner.'),
    confidence: z.enum(triageConfidenceEnum.enumValues).describe('high, medium or low'),
    confidenceReason: z.string().nonempty().max(500).describe('The main uncertainty.'),
    areaLabel: z
      .string()
      .max(50)
      .nullish()
      .describe('One area label of the project, or null when none fits; never invent one'),
    duplicateOf: z
      .string()
      .max(30)
      .nullish()
      .describe(
        'Only a ticket key that related_tickets returned in this run, when that ticket is the same underlying failure as this one; otherwise null. Never a key you did not get from related_tickets.',
      ),
  })
  .strict();

export type TriageOutput = z.infer<typeof TriageOutputSchema>;
