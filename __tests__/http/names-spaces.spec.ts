import { boardViewNameInput } from '@desk/domain/saved-board-view-input.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { describe, test } from 'vitest';
import { z } from 'zod';

const WORKFLOW = '/api/workflow';
const PROJECTS = '/api/projects';
const ENVIRONMENTS = '/api/projects/DESK/environments';
const SOURCES = '/api/projects/DESK/error-sources';
const RULES = '/api/release-tracking/rules';

const Workflow = z.object({
  revision: z.string(),
  statuses: z.array(z.record(z.string(), z.unknown()).and(z.object({ key: z.string(), name: z.string() }))),
  transitions: z.array(z.object({ from: z.string(), to: z.string() })),
});

const Environments = z.object({
  revision: z.number(),
  environments: z.array(z.record(z.string(), z.unknown()).and(z.object({ key: z.string(), name: z.string() }))),
});

const Labelled = z.object({ ticket: z.object({ labels: z.array(z.string()) }) });

const save = async (desk: DeskPair, renamed: Record<string, string>) => {
  const read = Workflow.parse((await desk.json(WORKFLOW, { bearer: desk.adminToken })).body);
  const statuses = read.statuses.map(({ id: _id, position: _position, ...status }) => ({
    ...status,
    name: renamed[status.key] ?? status.name,
  }));
  const transitions = read.transitions.map(({ from, to }) => ({ from, to }));
  const body = { revision: read.revision, statuses, transitions };
  return desk.json(WORKFLOW, { method: 'PUT', bearer: desk.adminToken, body });
};

const namesOf = async (desk: DeskPair) =>
  Workflow.parse((await desk.json(WORKFLOW, { bearer: desk.adminToken })).body).statuses.map((status) => status.name);

describe('spaces inside a name', () => {
  test.concurrent('count as one between statuses, and are stored as one', async ({ expect }) => {
    await withDeskPair(async (desk) => {
      const taken = await save(desk, { ready: 'In  review' });
      expect(taken).toMatchObject({ status: 400, body: { reason: 'duplicate_name' } });

      expect((await save(desk, { ready: '  In    testing ' })).status).toBe(200);
      expect(await namesOf(desk)).toContain('In testing');
    });
  });

  test.concurrent('count as one between projects, and are stored as one', async ({ expect }) => {
    await withDeskPair(async (desk) => {
      const create = (key: string, name: string) =>
        desk.json(PROJECTS, { method: 'POST', bearer: desk.adminToken, body: { key, name } });

      expect(await create('WEB', ' Web    shop')).toMatchObject({
        status: 201,
        body: { project: { name: 'Web shop' } },
      });
      expect(await create('WEBB', 'web shop')).toMatchObject({ status: 409, body: { error: 'name_taken' } });
      expect(await create('WEBC', 'Web  shop')).toMatchObject({ status: 409, body: { error: 'name_taken' } });
    });
  });

  test.concurrent('are stored as one in environments and error sources', async ({ expect }) => {
    await withDeskPair(async (desk) => {
      const listed = Environments.parse((await desk.json(ENVIRONMENTS, { bearer: desk.adminToken })).body);
      const environments = listed.environments.map(
        ({ key, name, versionUrl, versionField, repo, isClosing, statusKey, graceMs, pollIntervalMs, enabled }) => ({
          key,
          name: key === 'dev' ? 'Dev   box' : name,
          versionUrl,
          versionField,
          repo,
          isClosing,
          statusKey,
          graceMs,
          pollIntervalMs,
          enabled,
        }),
      );
      const body = { revision: listed.revision, environments };
      const saved = await desk.json(ENVIRONMENTS, { method: 'PUT', bearer: desk.adminToken, body });
      const source = {
        key: 'warehouse',
        displayName: 'Warehouse    production',
        kind: 'collector',
        environment: 'dev',
        settings: { environmentTag: 'dev', payload: 'redacted' },
      };
      const made = await desk.json(SOURCES, { method: 'POST', bearer: desk.adminToken, body: source });

      expect(Environments.parse(saved.body).environments.map((environment) => environment.name)).toContain('Dev box');
      expect(made).toMatchObject({ status: 201, body: { errorSource: { displayName: 'Warehouse production' } } });
    });
  });

  test.concurrent('make no second label, and a rule finds the label', async ({ expect }) => {
    await withDeskPair(async (desk) => {
      const ticket = await desk.h.ticket({ status: 'backlog' });
      const labels = async (add: string[], remove: string[]) => {
        const body = { add, remove };
        const answer = await desk.json(`/api/tickets/${ticket.key}/labels`, {
          method: 'PUT',
          bearer: desk.adminToken,
          body,
        });
        return Labelled.parse(answer.body).ticket.labels;
      };

      expect(await labels(['Customer    seen'], [])).toEqual(['Customer seen']);
      expect(await labels(['Customer seen'], [])).toEqual(['Customer seen']);
      expect(await labels([], ['Customer   seen'])).toEqual([]);

      const rules = z
        .object({ revision: z.string() })
        .parse((await desk.json(RULES, { bearer: desk.adminToken })).body);
      const rule = { outcome: 'untracked', labels: ['Customer    seen'] };
      const body = { revision: rules.revision, rules: [rule] };
      const saved = await desk.json(RULES, { method: 'PUT', bearer: desk.adminToken, body });

      expect(saved).toMatchObject({ status: 200, body: { rules: [{ labels: ['customer seen'] }] } });
    });
  });

  test.concurrent('count as one in the name of a saved view', ({ expect }) => {
    expect(boardViewNameInput.parse('  Loud    voucher ')).toBe('Loud voucher');
  });
});
