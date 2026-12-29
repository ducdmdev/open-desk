import { runsLong } from '@desk/http/long-requests.ts';
import { describe, expect, test } from 'vitest';

const asked = (path: string, method = 'POST') => runsLong(new Request(`http://desk.example.test${path}`, { method }));

describe('requests that may take longer than an idle connection is kept', () => {
  test('a move of the matching tickets, an archive of many and a tool call', () => {
    expect(asked('/api/projects/KIOSK/move-matching')).toBe(true);
    expect(asked('/api/tickets/archive')).toBe(true);
    expect(asked('/mcp?project=KIOSK')).toBe(true);
  });

  test('a save that can close or move many tickets: release rules, the workflow and environments', () => {
    expect(asked('/api/release-tracking/rules', 'PUT')).toBe(true);
    expect(asked('/api/workflow', 'PUT')).toBe(true);
    expect(asked('/api/workflow/statuses', 'PUT')).toBe(true);
    expect(asked('/api/workflow/statuses/ready', 'DELETE')).toBe(true);
    expect(asked('/api/projects/KIOSK/environments', 'PUT')).toBe(true);
  });

  test('a save of a project that may clean many kept titles: a change and a new project', () => {
    expect(asked('/api/projects/KIOSK', 'PATCH')).toBe(true);
    expect(asked('/api/projects')).toBe(true);
  });

  test('every other request keeps the limit of the server', () => {
    expect(asked('/api/projects', 'GET')).toBe(false);
    expect(asked('/api/projects/KIOSK', 'GET')).toBe(false);
    expect(asked('/api/projects/KIOSK', 'DELETE')).toBe(false);
    expect(asked('/api/projects/KIOSK/ignore-rules/rule-1', 'PATCH')).toBe(false);
    expect(asked('/api/projects/KIOSK/error-sources')).toBe(false);
    expect(asked('/api/projects/KIOSK/move-matching', 'GET')).toBe(false);
    expect(asked('/api/tickets')).toBe(false);
    expect(asked('/api/ingest/errors')).toBe(false);
    expect(asked('/mcp', 'GET')).toBe(false);
    expect(asked('/api/release-tracking/rules', 'GET')).toBe(false);
    expect(asked('/api/workflow', 'GET')).toBe(false);
    expect(asked('/api/workflow/transitions', 'PUT')).toBe(false);
    expect(asked('/api/projects/KIOSK/environments', 'GET')).toBe(false);
  });
});
