import { DESK_MCP_SERVER_NAME } from '@desk/mcp/server.ts';
import { TOOLSET_OF } from '@desk/mcp/toolsets.ts';
import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import type { Ticket, Workflow } from '@web/api.ts';
import { copiedSentence, NO_CLIENT_YET, type PromptContext, promptFor } from '@web/prompt-model.ts';
import { describe, expect, test } from 'vitest';

const STATUSES: Workflow['statuses'] = (
  [
    ['backlog', 'Backlog', 'open', null],
    ['doing', 'Doing', 'active', null],
    ['in-review', 'In review', 'active', 'in_review'],
  ] as const
).map(([key, name, category, lifecycleRole], position) => ({
  id: `s-${key}`,
  key,
  name,
  position,
  category,
  color: '#64748b',
  isInitial: position === 0,
  isTerminal: false,
  lifecycleRole,
}));

const CONTEXT: PromptContext = {
  meId: 'u-alice',
  seesGithub: true,
  statuses: STATUSES,
  url: 'https://desk.example.test/tickets/SHOP-1',
};

const pull: NonNullable<Ticket['pullRequest']> = {
  url: 'https://github.com/acme/shop/pull/1742',
  repo: 'acme/shop',
  number: 1742,
  state: 'open',
  headSha: 'a'.repeat(40),
  author: { login: 'bob', person: { id: 'u-bob', name: 'Bob Miller' } },
  checks: { verdict: 'success', passed: 1, failed: 0, pending: 0 },
  reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
  closingIssues: [],
};

function ticket(over: Partial<Parameters<typeof promptFor>[0]> = {}): Parameters<typeof promptFor>[0] {
  return {
    key: 'SHOP-1',
    source: 'error',
    status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
    ...over,
  };
}

const READ = 'Read it on the desk first (MCP server desk, get_implementation_brief, then get_evidence).';
const END =
  'Name SHOP-1 in the title of the pull request. End with a comment on the ticket: what you changed and how you checked it. Ask what a person must decide with ask_person. The ticket: https://desk.example.test/tickets/SHOP-1';

describe('what somebody pastes into an AI client', () => {
  test('says to work on it, to read it first with the tools of the desk, and to start it', () => {
    expect(promptFor(ticket(), CONTEXT)).toBe(`Work on SHOP-1. ${READ} Move it to Doing. ${END}`);
  });

  test('names only tools the desk has, and the name the desk gives its MCP server', () => {
    const named = [...promptFor(ticket(), CONTEXT).matchAll(/get_[a-z_]+/g)].map((match) => match[0]);

    expect(named.filter((name) => !(name in TOOLSET_OF))).toEqual([]);
    expect(promptFor(ticket(), CONTEXT)).toContain(`MCP server ${DESK_MCP_SERVER_NAME},`);
  });

  test('asks to fix failed checks, and to answer a review', () => {
    const doing = { key: 'doing', name: 'Doing', category: 'active' as const, color: '#64748b' };
    const failing = { ...pull, checks: { verdict: 'failure' as const, passed: 0, failed: 2, pending: 0 } };
    const changes = {
      ...pull,
      reviews: { decision: 'changes_requested' as const, approvals: 0, changesRequested: 1 },
    };

    expect(promptFor(ticket({ status: doing, pullRequest: failing }), CONTEXT)).toBe(
      `Fix the failed checks of pull request #1742 for SHOP-1. ${READ} Bob has #1742 open: read it before you change anything. ${END}`,
    );
    expect(promptFor(ticket({ status: doing, pullRequest: changes }), CONTEXT)).toContain(
      'Answer the review of pull request #1742 for SHOP-1.',
    );
  });

  test('takes nothing from a pull request read too long ago but its number', () => {
    const stale = {
      ...pull,
      staleSince: '2026-12-25T08:00:00Z',
      checks: { verdict: 'failure' as const, passed: 0, failed: 2, pending: 0 },
      author: null,
    };
    const written = promptFor(
      ticket({ status: { key: 'doing', name: 'Doing', category: 'active', color: '#64748b' }, pullRequest: stale }),
      CONTEXT,
    );

    expect(written.startsWith('Work on SHOP-1.')).toBe(true);
    expect(written).toContain('#1742 is open: read it before you change anything.');
  });

  test('leaves a pull request out for a reader without GitHub, and errors for a ticket a person filed', () => {
    const written = promptFor(ticket({ source: 'desk', pullRequest: pull }), { ...CONTEXT, seesGithub: false });

    expect(written).not.toContain('1742');
    expect(written).not.toContain('get_evidence');
  });

  test('says when it is copied, with the repository it is for, and keeps the rules of the voice', () => {
    expect(copiedSentence('acme/shop')).toBe('Copied. Paste it into your AI client, in acme/shop.');
    expect(copiedSentence(null)).toBe('Copied. Paste it into your AI client.');
    expect([copiedSentence('acme/shop'), NO_CLIENT_YET].flatMap(broken)).toEqual([]);
  });
});
