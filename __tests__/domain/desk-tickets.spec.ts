import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { AuthDeps } from '@desk/domain/auth.ts';
import {
  createDeskTicket,
  type DeskTicketDeps,
  type DeskTicketInput,
  describeTemplates,
  deskGateFailures,
  listAssignable,
} from '@desk/domain/desk-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketActor } from '@desk/domain/ticket-context.ts';
import { TICKET_TEMPLATE_LIST, TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import { getTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { GATE_BYPASSES_F01 } from '@tests/fixtures/free-text-gate-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const BUG: DeskTicketInput = {
  type: 'bug',
  title: 'The export button does nothing',
  summary: 'Pressing export on the list changes nothing.',
  reproduction: '1. Open the list. 2. Press export.',
  expectedResult: 'A file is downloaded.',
  environments: ['dev', 'staging'],
  component: 'billing',
  severity: 'S3',
};

type Harness = { auth: AuthDeps; deps: DeskTicketDeps; actor: TicketActor; userId: string };

async function withDesk(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const userId = await insertUser(auth, { login: 'bob', role: 'member', verified: true });
    await run({
      auth,
      deps: {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        events: createTicketEvents({ onListenerError: () => undefined }),
        redact,
        access: SYSTEM_ACCESS,
      },
      actor: { kind: 'user', userId, via: 'api', canForce: false },
      userId,
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function stored(deps: DeskTicketDeps) {
  const [ticketRows, publicationRows, historyRows] = await Promise.all([
    deps.db.select().from(tickets),
    deps.db.select().from(issuePublications),
    deps.db.select().from(ticketHistory),
  ]);
  return { tickets: ticketRows, publications: publicationRows, history: historyRows };
}

describe('createDeskTicket', () => {
  test.concurrent(
    'a bug keeps its sections and type and stays on the desk: no publication row is written',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const result = await createDeskTicket(deps, BUG, actor);

        if (result.status !== 'created') throw new Error(result.status);
        expect(Object.keys(result).sort()).toEqual(['status', 'ticket']);
        expect(result.ticket).toMatchObject({
          source: 'desk',
          type: 'bug',
          title: 'The export button does nothing',
          summary: BUG.summary,
          reproduction: BUG.reproduction,
          expectedResult: BUG.expectedResult,
          acceptanceCriteria: null,
          environments: ['dev', 'staging'],
          component: 'billing',
          severity: 'S3',
        });
        const rows = await stored(deps);
        expect(rows.publications).toEqual([]);
        expect(rows.tickets[0]?.fingerprintId).toBeNull();
        expect(rows.history.map((entry) => entry.field)).toEqual(['created']);
      });
    },
  );

  test.concurrent('the ticket joins the project named by its key, and the default when none is named', async () => {
    await withDesk(async ({ deps, actor }) => {
      const projectOf = async (result: Awaited<ReturnType<typeof createDeskTicket>>) => {
        if (result.status !== 'created') throw new Error(result.status);
        const [row] = await deps.db
          .select({ key: projects.key })
          .from(tickets)
          .innerJoin(projects, eq(projects.id, tickets.projectId))
          .where(eq(tickets.id, result.ticket.id));
        return row?.key;
      };
      const before = await projectOf(await createDeskTicket(deps, BUG, actor));
      await insertProjects(deps);

      const named = await projectOf(await createDeskTicket(deps, { ...BUG, project: 'KIOSK' }, actor));
      const omitted = await projectOf(await createDeskTicket(deps, BUG, actor));
      const nulled = await projectOf(await createDeskTicket(deps, { ...BUG, project: null }, actor));

      expect({ before, named, omitted, nulled }).toEqual({
        before: 'DESK',
        named: 'KIOSK',
        omitted: 'SHOP',
        nulled: 'SHOP',
      });
    });
  });

  test.concurrent('an unknown project key is refused as unknown_project and stores no ticket', async () => {
    await withDesk(async ({ deps, actor }) => {
      const withoutProjects = await createDeskTicket(deps, { ...BUG, project: 'shop' }, actor);
      await insertProjects(deps);
      const withProjects = await createDeskTicket(deps, { ...BUG, project: 'nope' }, actor);

      expect([withoutProjects, withProjects]).toEqual([{ status: 'unknown_project' }, { status: 'unknown_project' }]);
      expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });
    });
  });

  test.concurrent(
    'a feature and a task keep their bulleted acceptance criteria, which the gate reads sentence by sentence',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const feature = await createDeskTicket(
          deps,
          {
            type: 'feature',
            title: 'Export the list',
            summary: 'Shop staff need the list in a spreadsheet.',
            expectedResult: 'The list can be exported.',
            acceptanceCriteria: '- The export has every row',
          },
          actor,
        );
        const task = await createDeskTicket(
          deps,
          {
            type: 'task',
            title: 'Update the runbook',
            summary: 'Describe the new step.',
            acceptanceCriteria: '- Merged',
          },
          actor,
        );

        if (feature.status !== 'created' || task.status !== 'created') throw new Error('not created');
        const readFeature = await getTicket(deps, feature.ticket.key);
        const readTask = await getTicket(deps, task.ticket.key);
        expect(readFeature).toMatchObject({
          type: 'feature',
          acceptanceCriteria: '- The export has every row',
          expectedResult: 'The list can be exported.',
          reproduction: null,
        });
        expect(readTask).toMatchObject({ type: 'task', acceptanceCriteria: '- Merged', expectedResult: null });
      });
    },
  );

  test.concurrent('a missing or blank required section names every missing section and stores nothing', async () => {
    await withDesk(async ({ deps, actor }) => {
      const result = await createDeskTicket(
        deps,
        { type: 'bug', title: 'Incomplete', summary: 'Something fails.', reproduction: '   ' },
        actor,
      );

      expect(result).toEqual({ status: 'template_section_missing', sections: ['reproduction', 'expectedResult'] });
      expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });
    });
  });

  test.concurrent('a field the type has no section for is refused by name and stores nothing', async () => {
    await withDesk(async ({ deps, actor }) => {
      const result = await createDeskTicket(
        deps,
        {
          type: 'task',
          title: 'Update the runbook',
          summary: 'Describe the new step.',
          acceptanceCriteria: '- Merged',
          reproduction: '1. Open it',
          severity: 'S2',
        },
        actor,
      );

      expect(result).toEqual({ status: 'template_section_unknown', fields: ['reproduction', 'severity'] });
      expect((await stored(deps)).tickets).toEqual([]);
    });
  });

  test.concurrent(
    'text that fails the patient-data gate is refused with the field and the rule, and nothing is stored',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const result = await createDeskTicket(
          deps,
          {
            ...BUG,
            title: 'Mail anna.test@example.org about the export',
            reproduction: 'The record 12.04.1980 does not open.',
          },
          actor,
        );

        expect(result).toEqual({
          status: 'text_refused',
          failures: [
            { field: 'title', rule: 'email' },
            { field: 'reproduction', rule: 'date' },
          ],
        });
        expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });
      });
    },
  );

  test.concurrent(
    'a title written as its help says (lower case except the first word) is filed, the same words in Title Case are refused',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const titleCase = await createDeskTicket(deps, { ...BUG, title: 'Export Button Does Nothing' }, actor);
        expect(titleCase).toEqual({ status: 'text_refused', failures: [{ field: 'title', rule: 'proper_noun' }] });
        expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });

        const sentence = await createDeskTicket(deps, { ...BUG, title: 'Export button does nothing' }, actor);
        expect(sentence).toMatchObject({ status: 'created', ticket: { title: 'Export button does nothing' } });
      });
    },
  );

  test.concurrent(
    'a number that reads like a list marker is refused wherever it stands: the gate sees the text as it will be published',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const result = await createDeskTicket(
          deps,
          {
            ...BUG,
            title: '123456. The export fails',
            summary: '1234567) Pressing export changes nothing.',
            reproduction: '- 1. Open the list\n9876543. Press export',
            expectedResult: '123456 A file is downloaded.',
          },
          actor,
        );

        expect(result).toEqual({
          status: 'text_refused',
          failures: [
            { field: 'title', rule: 'digit_run' },
            { field: 'summary', rule: 'digit_run' },
            { field: 'reproduction', rule: 'digit_run' },
            { field: 'expectedResult', rule: 'digit_run' },
          ],
        });
        expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });
      });
    },
  );

  test.concurrent(
    'a list marker only lets the first word of the first line start a sentence: bullets and numbers are filed, a capitalised word later in the line is not',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const marked = await createDeskTicket(
          deps,
          {
            type: 'task',
            title: 'Update the runbook',
            summary: 'Describe the new step.',
            acceptanceCriteria: ['1) Merged', '2) Linked from the index', '* Reviewed'].join('\n'),
          },
          actor,
        );
        const numbered = await createDeskTicket(
          deps,
          { type: 'task', title: 'Update the runbook again', summary: 'Describe it.', acceptanceCriteria: '2. Merged' },
          actor,
        );
        const proper = await createDeskTicket(
          deps,
          {
            type: 'task',
            title: 'Update the runbook',
            summary: 'Describe it.',
            acceptanceCriteria: '1) Merged by Anna',
          },
          actor,
        );

        expect(marked.status).toBe('created');
        expect(numbered.status).toBe('created');
        expect(proper).toEqual({
          status: 'text_refused',
          failures: [{ field: 'acceptanceCriteria', rule: 'proper_noun' }],
        });
      });
    },
  );

  test.concurrent(
    'labels pass the patient-data gate like every other text: a refusal names the labels field and stores nothing, clean labels are filed',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        const email = await createDeskTicket(
          deps,
          { ...BUG, labels: ['area:billing', 'erika.test@example.org'] },
          actor,
        );
        const name = await createDeskTicket(deps, { ...BUG, labels: ['Erika Mustermann'] }, actor);
        const several = await createDeskTicket(
          deps,
          { ...BUG, title: 'Mail anna.test@example.org about the export', labels: ['12.04.1980'] },
          actor,
        );

        expect(email).toEqual({ status: 'text_refused', failures: [{ field: 'labels', rule: 'email' }] });
        expect(name).toEqual({ status: 'text_refused', failures: [{ field: 'labels', rule: 'proper_noun' }] });
        expect(several).toEqual({
          status: 'text_refused',
          failures: [
            { field: 'title', rule: 'email' },
            { field: 'labels', rule: 'date' },
          ],
        });
        expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });

        const clean = await createDeskTicket(deps, { ...BUG, labels: ['area:billing', 'needs-triage'] }, actor);
        if (clean.status !== 'created') throw new Error(clean.status);
        expect(clean.ticket.labels).toEqual(['area:billing', 'needs-triage']);
      });
    },
  );

  test.concurrent('an assignee that is not a live user is refused and nothing is stored', async () => {
    await withDesk(async ({ deps, actor }) => {
      const result = await createDeskTicket(
        deps,
        { ...BUG, assigneeUserId: '0190a000-0000-7000-8000-000000000000' },
        actor,
      );

      expect(result).toEqual({ status: 'assignee_invalid' });
      expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });
    });
  });

  test.concurrent(
    'assignees named by user id, handle or GitHub login become members with the first as primary',
    async () => {
      await withDesk(async ({ auth, deps, actor, userId }) => {
        const carolId = await insertUser(auth, { login: 'carol', role: 'member', verified: true });

        const result = await createDeskTicket(deps, { ...BUG, assignees: ['Carol', userId] }, actor);

        if (result.status !== 'created') throw new Error(result.status);
        expect(result.ticket.assignee).toEqual({ id: carolId, handle: 'carol' });
        expect(result.ticket.assignees.map((assignee) => assignee.id)).toEqual([carolId, userId]);
        const members = await deps.db.select().from(ticketAssignees);
        expect(members.map((member) => member.userId).sort()).toEqual([carolId, userId].sort());
        expect((await stored(deps)).publications).toEqual([]);
        expect((await stored(deps)).history.map((entry) => entry.field)).toEqual(['created']);
      });
    },
  );

  test.concurrent(
    'both the singular assignee and a list are refused, and so is a selector that names no live user, and nothing is stored',
    async () => {
      await withDesk(async ({ deps, actor, userId }) => {
        const both = await createDeskTicket(deps, { ...BUG, assigneeUserId: userId, assignees: [userId] }, actor);
        const bothWithNull = await createDeskTicket(deps, { ...BUG, assigneeUserId: null, assignees: [userId] }, actor);
        const bothNull = await createDeskTicket(deps, { ...BUG, assigneeUserId: null, assignees: null }, actor);
        const listNull = await createDeskTicket(deps, { ...BUG, assigneeUserId: userId, assignees: null }, actor);
        const singularNull = await createDeskTicket(deps, { ...BUG, assigneeUserId: null, assignees: [] }, actor);
        const unknown = await createDeskTicket(deps, { ...BUG, assignees: [userId, 'nobody-here'] }, actor);

        expect(both).toEqual({ status: 'assignee_invalid', problems: [{ reason: 'both_fields', index: null }] });
        expect([bothWithNull, bothNull, listNull, singularNull]).toEqual([both, both, both, both]);
        expect(unknown).toEqual({ status: 'assignee_invalid', problems: [{ reason: 'unknown', index: 1 }] });
        expect(await stored(deps)).toEqual({ tickets: [], publications: [], history: [] });
        expect(await deps.db.select().from(ticketAssignees)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'it writes nothing for GitHub: a trigger that refuses every publication row never fires',
    async () => {
      await withDesk(async ({ deps, actor }) => {
        await deps.db.execute(sql`
        CREATE FUNCTION refuse_github_row() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'github row refused'; END;
        $$ LANGUAGE plpgsql
      `);
        await deps.db.execute(sql`
        CREATE TRIGGER refuse_publication BEFORE INSERT ON issue_publications
        FOR EACH ROW EXECUTE FUNCTION refuse_github_row()
      `);

        const created = await createDeskTicket(deps, { ...BUG, assignees: ['bob'], labels: ['area:billing'] }, actor);

        if (created.status !== 'created') throw new Error(created.status);
        expect(await deps.db.select().from(issuePublications)).toEqual([]);
        expect((await stored(deps)).tickets).toHaveLength(1);
      });
    },
  );
});

describe('describeTemplates', () => {
  test.concurrent('answers the templates, a title help with no word about GitHub and no repositories', () => {
    const described = describeTemplates();

    expect(described).toEqual({
      templates: TICKET_TEMPLATE_LIST,
      title: { help: TICKET_TITLE.help },
      repositories: null,
    });
    expect(described.title.help).not.toMatch(/github|issue|repositor/i);
  });
});

describe('listAssignable', () => {
  test.concurrent(
    'answers the live people with the handle, the login and its state, and nothing about what GitHub accepts',
    async () => {
      await withDesk(async ({ auth, deps, userId }) => {
        const guest = await insertUser(auth, { login: 'dana-waiting', role: 'member' });
        await insertUser(auth, { login: 'dormant', role: 'member', verified: true, disabled: true });
        await insertUser(auth, { login: 'collector-dev', role: 'collector' });

        const answer = await listAssignable(deps.db);

        expect(Object.keys(answer)).toEqual(['users']);
        expect(answer.users).toEqual([
          { id: userId, handle: 'bob', githubLogin: 'bob', githubLoginState: 'verified' },
          {
            id: guest,
            handle: 'dana-waiting',
            githubLogin: null,
            githubLoginState: 'unverified',
          },
        ]);
      });
    },
  );
});

describe('deskGateFailures with the free-text bypass corpus', () => {
  test.concurrent.each(GATE_BYPASSES_F01)(
    'refuses %s in a text section and as a label (%s)',
    async (_name, text, rule) => {
      const scope = createScope();
      try {
        const redact = await scope.resolve(redactUtility);
        const input = { type: BUG.type, title: BUG.title, values: { ...BUG, summary: text } };

        expect(deskGateFailures(redact.forProfile('healthcare-de'), input)).toEqual([{ field: 'summary', rule }]);
        expect(deskGateFailures(redact.forProfile('healthcare-de'), { ...input, values: BUG, labels: [text] })).toEqual(
          [{ field: 'labels', rule }],
        );
      } finally {
        await scope.dispose();
      }
    },
  );
});
