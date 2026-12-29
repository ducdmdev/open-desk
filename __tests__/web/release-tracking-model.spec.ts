import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ApiError, TrackingRule } from '@web/api.ts';
import {
  blankRule,
  conditionsNote,
  conflictRules,
  draftsFromRules,
  movedSaid,
  neverAsked,
  placeRule,
  previewOf,
  RULE_LIMITS,
  type RuleDraft,
  removeRule,
  ruleInput,
  ruleSentence,
  rulesDiffer,
  rulesRefusal,
  savedRules,
  savedSaid,
  splitList,
  stepRule,
  toggleSource,
  toggleType,
  trackingSaid,
  troubleOf,
  updateRule,
} from '@web/release-tracking-model.ts';
import { describe, expect, test } from 'vitest';

function rule(position: number, overrides: Partial<TrackingRule> = {}): TrackingRule {
  return {
    position,
    outcome: 'untracked',
    labels: [],
    sources: [],
    types: [],
    repos: [],
    note: null,
    summary: `summary ${position}`,
    ...overrides,
  };
}

function draft(id: string, overrides: Partial<RuleDraft> = {}): RuleDraft {
  return { ...blankRule(id), ...overrides };
}

const ids = (drafts: readonly RuleDraft[]) => drafts.map((entry) => entry.id);

function failed(code: string, detail?: Record<string, unknown>, status = 400): ApiError {
  return { kind: 'request_failed', status, code, ...(detail === undefined ? {} : { detail }) };
}

describe('the rules of a saved answer', () => {
  test.concurrent('drafts follow the position of the rules and read as editable text', () => {
    const drafts = draftsFromRules([
      rule(2, { outcome: 'tracked', labels: ['b', 'a'], repos: ['acme/shop'], note: 'why' }),
      rule(1, { sources: ['github'], types: ['bug', 'task'] }),
    ]);

    expect(drafts).toMatchObject([
      { outcome: 'untracked', labels: '', sources: ['github'], types: ['bug', 'task'], repos: '', note: '' },
      { outcome: 'tracked', labels: 'b, a', sources: [], types: [], repos: 'acme/shop', note: 'why' },
    ]);
  });

  test.concurrent('a rule keeps its row when the rules come again in another order', () => {
    const first = draftsFromRules([rule(1, { labels: ['a'] }), rule(2, { labels: ['b'] })]);
    const again = draftsFromRules([rule(1, { labels: ['b'] }), rule(2, { labels: ['a'] })]);

    expect(ids(again)).toEqual([ids(first)[1], ids(first)[0]]);
    expect(new Set(ids(first)).size).toBe(2);
    expect(new Set(ids(draftsFromRules([rule(1), rule(2)]))).size).toBe(2);
  });

  test.concurrent('the saved rules are read with their revision', () => {
    const saved = savedRules({ rules: [rule(1, { labels: ['a'] })], revision: 'rules-7' });

    expect(saved.revision).toBe('rules-7');
    expect(saved.values.rules).toMatchObject([{ labels: 'a' }]);
  });
});

describe('editing the rules', () => {
  test.concurrent('a new rule is blank and not followed', () => {
    expect(blankRule('new-1')).toEqual({
      id: 'new-1',
      outcome: 'untracked',
      labels: '',
      sources: [],
      types: [],
      repos: '',
      note: '',
    });
  });

  test.concurrent('a rule is changed by its row and the others stay as they are', () => {
    const drafts = [draft('a'), draft('b')];

    const next = updateRule(drafts, 'b', { outcome: 'tracked', labels: 'x', note: 'n', repos: 'o/r' });

    expect(next[0]).toBe(drafts[0]);
    expect(next[1]).toMatchObject({ id: 'b', outcome: 'tracked', labels: 'x', note: 'n', repos: 'o/r' });
  });

  test.concurrent('sources and types toggle on and off and are kept in the order of the lists', () => {
    const start = [draft('a')];

    const sources = toggleSource(toggleSource(toggleSource(start, 'a', 'desk'), 'a', 'error'), 'a', 'github');
    const types = toggleType(toggleType(toggleType(start, 'a', 'task'), 'a', 'bug'), 'a', 'feature');

    expect(sources[0]?.sources).toEqual(['error', 'github', 'desk']);
    expect(types[0]?.types).toEqual(['bug', 'feature', 'task']);
    expect(toggleSource(sources, 'a', 'github')[0]?.sources).toEqual(['error', 'desk']);
    expect(toggleType(types, 'a', 'bug')[0]?.types).toEqual(['feature', 'task']);
    expect(toggleSource(start, 'other', 'desk')[0]?.sources).toEqual([]);
  });

  test.concurrent('a rule is removed by row and the others keep their order', () => {
    const drafts = [draft('a'), draft('b'), draft('c')];

    expect(ids(removeRule(drafts, 'b'))).toEqual(['a', 'c']);
    expect(removeRule(drafts, 'missing')).toHaveLength(3);
  });

  test.concurrent('a rule moves one place up or down and stays put at the ends', () => {
    const drafts = [draft('a'), draft('b'), draft('c')];

    expect(ids(stepRule(drafts, 'b', -1))).toEqual(['b', 'a', 'c']);
    expect(ids(stepRule(drafts, 'b', 1))).toEqual(['a', 'c', 'b']);
    expect(stepRule(drafts, 'a', -1)).toBe(drafts);
    expect(stepRule(drafts, 'c', 1)).toBe(drafts);
    expect(stepRule(drafts, 'missing', 1)).toBe(drafts);
  });

  test.concurrent('a dragged rule goes before another, or to the end', () => {
    const drafts = [draft('a'), draft('b'), draft('c')];

    expect(ids(placeRule(drafts, 'c', 'a'))).toEqual(['c', 'a', 'b']);
    expect(ids(placeRule(drafts, 'a', null))).toEqual(['b', 'c', 'a']);
    expect(ids(placeRule(drafts, 'a', 'c'))).toEqual(['b', 'a', 'c']);
    expect(placeRule(drafts, 'b', 'c')).toBe(drafts);
    expect(placeRule(drafts, 'c', null)).toBe(drafts);
    expect(placeRule(drafts, 'a', 'missing')).toBe(drafts);
    expect(placeRule(drafts, 'missing', 'a')).toBe(drafts);
  });

  test.concurrent('a moved rule is read out with its new place', () => {
    const drafts = [draft('a', { labels: 'one' }), draft('b', { labels: 'two', outcome: 'tracked' })];

    expect(movedSaid(drafts, 'b')).toBe('Tickets with the label two are followed. Rule 2 of 2.');
    expect(movedSaid(drafts, 'missing')).toBe('');
  });

  test.concurrent('a comma list is split, trimmed and stripped of blanks', () => {
    expect(splitList(' a, b ,, c ,')).toEqual(['a', 'b', 'c']);
    expect(splitList('')).toEqual([]);
    expect(splitList(' , ')).toEqual([]);
  });
});

describe('what a rule sends and when it differs', () => {
  test.concurrent('labels and repositories are lower case, sorted and without repeats, a blank note is null', () => {
    const input = ruleInput(
      draft('a', {
        outcome: 'tracked',
        labels: 'Zeta, alpha, ALPHA, beta',
        repos: 'Acme/Shop, acme/kiosk, acme/shop',
        note: '   ',
      }),
    );

    expect(input).toEqual({
      outcome: 'tracked',
      labels: ['alpha', 'beta', 'zeta'],
      sources: [],
      types: [],
      repos: ['acme/kiosk', 'acme/shop'],
      note: null,
    });
  });

  test.concurrent('sources and types are sent in the order of the lists and a note is trimmed', () => {
    const input = ruleInput(draft('a', { sources: ['desk', 'error'], types: ['task', 'bug'], note: '  because  ' }));

    expect(input.sources).toEqual(['error', 'desk']);
    expect(input.types).toEqual(['bug', 'task']);
    expect(input.note).toBe('because');
  });

  test.concurrent('only a change of what is sent counts', () => {
    const base = savedRules({
      rules: [
        rule(1, { labels: ['a', 'b'], repos: ['o/r'], sources: ['error', 'github'], note: 'n' }),
        rule(2, { outcome: 'tracked', types: ['bug'] }),
      ],
      revision: '1',
    }).values;
    const [first, second] = base.rules;
    const differs = (rules: RuleDraft[]) => rulesDiffer(base, { rules }).length > 0;
    const rename = (patch: Partial<RuleDraft>) => updateRule(base.rules, first?.id ?? '', patch);

    expect(differs(base.rules)).toBe(false);
    expect(differs(rename({ labels: 'B,  a, a' }))).toBe(false);
    expect(differs(rename({ note: '  n ' }))).toBe(false);
    expect(differs(rename({ repos: 'O/R' }))).toBe(false);
    expect(differs(rename({ labels: 'a' }))).toBe(true);
    expect(differs(updateRule(base.rules, second?.id ?? '', { outcome: 'untracked' }))).toBe(true);
    expect(differs(stepRule(base.rules, second?.id ?? '', -1))).toBe(true);
    expect(differs([...base.rules, blankRule('new-1')])).toBe(true);
    expect(differs(removeRule(base.rules, second?.id ?? ''))).toBe(true);
    expect(rulesDiffer({ rules: [] }, { rules: [] })).toEqual([]);
  });
});

describe('a rule as a sentence', () => {
  test.concurrent.each([
    [{ labels: 'documentation' }, 'Tickets with the label documentation are not followed.'],
    [{ outcome: 'tracked' as const, labels: 'Hotfix' }, 'Tickets with the label hotfix are followed.'],
    [{ labels: 'docs, chore, ci' }, 'Tickets with the label chore, ci or docs are not followed.'],
    [{ types: ['bug' as const] }, 'Bugs are not followed.'],
    [{ types: ['bug' as const, 'task' as const] }, 'Bugs and tasks are not followed.'],
    [{ sources: ['error' as const] }, 'Tickets from errors are not followed.'],
    [{ sources: ['github' as const, 'desk' as const] }, 'Tickets from GitHub or filed here are not followed.'],
    [{ repos: 'Acme/Docs' }, 'Tickets in acme/docs are not followed.'],
    [
      { types: ['feature' as const], labels: 'x', sources: ['desk' as const], repos: 'o/a, o/b' },
      'Features filed here with the label x in o/a or o/b are not followed.',
    ],
    [{ labels: 'x', sources: ['github' as const] }, 'Tickets from GitHub with the label x are not followed.'],
  ])('reads %o', (patch, sentence) => {
    expect(ruleSentence(draft('a', patch), 0)).toBe(sentence);
  });

  test.concurrent('a rule without a condition takes every ticket, or every other one', () => {
    const all = draft('a', { outcome: 'tracked', sources: ['error', 'github', 'desk'] });

    expect(ruleSentence(draft('a'), 0)).toBe('No ticket is followed.');
    expect(ruleSentence(draft('a'), 1)).toBe('No other ticket is followed.');
    expect(ruleSentence(all, 0)).toBe('Every ticket is followed.');
  });

  test.concurrent('a new rule that says nothing yet is a new rule', () => {
    expect(ruleSentence(blankRule('new-3'), 1)).toBe('A new rule');
    expect(ruleSentence({ ...blankRule('new-3'), types: ['bug'] }, 1)).toBe('Bugs are not followed.');
  });

  test.concurrent('the fold of the further conditions says what is in it', () => {
    expect(conditionsNote(draft('a'))).toBeUndefined();
    expect(conditionsNote(draft('a', { labels: 'x' }))).toBeUndefined();
    expect(conditionsNote(draft('a', { types: ['bug'], sources: ['error'], repos: 'O/R' }))).toBe(
      'bugs, from errors, in o/r',
    );
  });
});

describe('a rule that is never asked', () => {
  const ofSecond = (first: Partial<RuleDraft>, second: Partial<RuleDraft>) =>
    neverAsked([draft('a', first), draft('b', { outcome: 'tracked', ...second })], 1);

  test.concurrent('follows a rule that takes every ticket', () => {
    expect(ofSecond({}, { labels: 'x' })).toBe('Never asked: a rule above takes every ticket.');
    expect(ofSecond({ sources: ['error', 'github', 'desk'] }, { labels: 'x' })).toBe(
      'Never asked: a rule above takes every ticket.',
    );
  });

  test.concurrent.each([
    ['labels', { labels: 'a, b' }, { labels: 'B' }],
    ['sources', { sources: ['error' as const, 'github' as const] }, { sources: ['github' as const] }],
    ['types', { types: ['bug' as const, 'task' as const] }, { types: ['task' as const] }],
    ['repositories', { repos: 'o/a, o/b' }, { repos: 'o/b' }],
    [
      'all of them together',
      { labels: 'a', types: ['bug' as const] },
      { labels: 'a', types: ['bug' as const], repos: 'o/r' },
    ],
  ])('follows a rule that takes all of its tickets by %s', (_, first, second) => {
    expect(ofSecond(first, second)).toBe('Never asked: a rule above takes them all.');
  });

  test.concurrent.each([
    ['another label', { labels: 'a' }, { labels: 'b' }],
    ['more labels', { labels: 'a' }, { labels: 'a, b' }],
    ['no label of its own', { labels: 'a' }, {}],
    ['another source', { sources: ['error' as const] }, { sources: ['github' as const] }],
    ['another type', { types: ['bug' as const] }, { types: ['task' as const] }],
    [
      'no type, which also takes tickets without one',
      { types: ['bug' as const, 'feature' as const, 'task' as const] },
      {},
    ],
    ['another repository', { repos: 'o/a' }, { repos: 'o/b' }],
    ['a condition more in one field', { labels: 'a', types: ['bug' as const] }, { labels: 'a' }],
  ])('is asked when the earlier rule leaves tickets to it: %s', (_, first, second) => {
    expect(ofSecond(first, second)).toBeNull();
  });

  test.concurrent('names the first rule that takes its tickets, and only earlier rules count', () => {
    const drafts = [draft('a', { labels: 'x' }), draft('b'), draft('c', { labels: 'x' })];

    expect(neverAsked(drafts, 0)).toBeNull();
    expect(neverAsked(drafts, 1)).toBeNull();
    expect(neverAsked(drafts, 2)).toBe('Never asked: a rule above takes them all.');
    expect(neverAsked([draft('b'), draft('c', { labels: 'x' })], 1)).toBe(
      'Never asked: a rule above takes every ticket.',
    );
  });
});

describe('what the panel says about the saved rules', () => {
  const said = (...rules: Partial<RuleDraft>[]) => {
    const { say, sub } = trackingSaid(rules.map((patch, index) => draft(`r${index}`, patch)));
    return sub === null ? say : `${say} ${sub}`;
  };
  const LIVE = 'Tickets are followed until their fix is live.';

  test.concurrent('follows every ticket without a rule that takes any out', () => {
    expect(said()).toBe(LIVE);
    expect(said({ outcome: 'tracked', labels: 'hotfix' })).toBe(LIVE);
    expect(said({ outcome: 'tracked' }, { labels: 'docs' })).toBe(LIVE);
  });

  test.concurrent('counts the kinds it does not follow', () => {
    expect(said({ outcome: 'tracked', labels: 'hotfix' }, { labels: 'docs' })).toBe(`${LIVE} 1 kind of ticket is not.`);
    expect(said({ labels: 'docs' }, { types: ['task'] })).toBe(`${LIVE} 2 kinds of ticket are not.`);
  });

  test.concurrent('does not count a rule that is never asked', () => {
    expect(said({ labels: 'docs' }, { labels: 'docs', types: ['task'] })).toBe(`${LIVE} 1 kind of ticket is not.`);
  });

  test.concurrent('says so when only some tickets are followed, or none', () => {
    const some = 'Some tickets are followed until their fix is live. All others are not.';
    const none = 'No ticket is followed until its fix is live.';
    expect(said({ outcome: 'tracked', labels: 'hotfix' }, {})).toBe(some);
    expect(said({ labels: 'docs' }, { outcome: 'tracked', types: ['bug'] }, {})).toBe(some);
    expect(said({})).toBe(none);
    expect(said({}, { outcome: 'tracked', labels: 'hotfix' })).toBe(none);
  });
});

describe('what a change of the rules would close', () => {
  const saved = [draft('a', { labels: 'docs' })];

  test.concurrent('asks with the rules as they would be saved', () => {
    const changed = previewOf(saved, updateRule(saved, 'a', { labels: 'Chore' }));

    expect(changed).toEqual({
      rules: [{ outcome: 'untracked', labels: ['chore'], sources: [], types: [], repos: [], note: null }],
      blank: false,
    });
  });

  test.concurrent('does not ask when nothing that is sent differs', () => {
    expect(previewOf(saved, saved)).toEqual({ rules: null, blank: false });
  });

  test.concurrent('leaves out a new rule without a condition and says that it is there', () => {
    expect(previewOf(saved, [...saved, blankRule('new-1')])).toEqual({ rules: null, blank: true });
    const both = previewOf(saved, [...updateRule(saved, 'a', { labels: 'chore' }), blankRule('new-1')]);
    expect(both).toMatchObject({ rules: [{ labels: ['chore'] }], blank: true });
    expect(both.rules).toHaveLength(1);
  });

  test.concurrent('asks about a new rule without a condition that was moved up', () => {
    const moved = previewOf(saved, [blankRule('new-1'), ...saved]);
    const twice = previewOf(saved, [...saved, blankRule('new-1'), blankRule('new-2')]);

    expect(moved).toMatchObject({ rules: [{ labels: [] }, { labels: ['docs'] }], blank: true });
    expect(twice).toEqual({ rules: null, blank: true });
  });

  test.concurrent('asks about a new rule without a condition once somebody chose something in it', () => {
    const followed = previewOf(saved, [{ ...blankRule('new-1'), outcome: 'tracked' }, ...saved]);
    const reasoned = previewOf(saved, [...saved, { ...blankRule('new-1'), note: 'Nothing else ships.' }]);

    expect(followed).toMatchObject({ rules: [{ outcome: 'tracked' }, { labels: ['docs'] }], blank: true });
    expect(reasoned).toMatchObject({ rules: [{ labels: ['docs'] }, { note: 'Nothing else ships.' }], blank: true });
  });

  test.concurrent('a saved rule that lost its conditions is asked about', () => {
    expect(previewOf(saved, updateRule(saved, 'a', { labels: '' }))).toMatchObject({
      rules: [{ labels: [] }],
      blank: false,
    });
  });

  test.concurrent('does not ask about rules that could not be saved', () => {
    expect(previewOf(saved, updateRule(saved, 'a', { repos: 'nope' })).rules).toBeNull();
    expect(previewOf([], [draft('a', { labels: 'x' }), draft('b', { labels: 'x' })]).rules).toBeNull();
  });

  test.concurrent('says in the bar how many tickets a save closed', () => {
    expect(savedSaid(0)).toBe('Rules saved.');
    expect(savedSaid(1)).toBe('Rules saved. 1 ticket closed.');
    expect(savedSaid(1234)).toBe('Rules saved. 1,234 tickets closed.');
  });
});

describe('what is wrong before a save', () => {
  test.concurrent('rules that pass have no trouble, the limits themselves included', () => {
    expect(RULE_LIMITS).toEqual({ rules: 50, label: 64, note: 200 });
    const atEdges = draft('a', { labels: 'a'.repeat(64), note: 'n'.repeat(200), repos: 'acme/shop' });
    const fifty = Array.from({ length: 50 }, (_, index) => draft(`r${index}`, { labels: `l${index}` }));

    expect(troubleOf([atEdges])).toBeNull();
    expect(troubleOf(fifty)).toBeNull();
    expect(troubleOf([])).toBeNull();
  });

  test.concurrent.each([
    [{ labels: 'a'.repeat(65) }, 'labels', 'A label has at most 64 characters.'],
    [{ labels: 'ok, bad\u0007label' }, 'labels', 'A label has no tabs or line breaks.'],
    [{ repos: 'shop' }, 'repos', 'Write it as owner/name.'],
    [{ repos: 'a/b/c' }, 'repos', 'Write it as owner/name.'],
    [{ note: 'n'.repeat(201) }, 'note', 'At most 200 characters.'],
  ])('names the field of %o', (patch, field, text) => {
    expect(troubleOf([draft('a', { labels: 'other' }), draft('b', patch)])).toEqual({ id: 'b', field, text });
  });

  test.concurrent('names the later of 2 rules that take the same tickets, whatever else differs', () => {
    const drafts = [
      draft('a', { labels: 'No-Release, b', note: 'one' }),
      draft('b', { labels: 'other' }),
      draft('c', { labels: 'b, no-release', outcome: 'tracked', note: 'two' }),
    ];

    expect(troubleOf(drafts)).toEqual({
      id: 'c',
      field: 'rule',
      text: 'A rule above takes the same tickets. Remove 1 of them.',
    });
    expect(troubleOf([draft('a'), draft('b')])).toMatchObject({ id: 'b', field: 'rule' });
  });

  test.concurrent('rules that differ in sources, types or repositories are not the same', () => {
    expect(
      troubleOf([
        draft('a', { labels: 'x' }),
        draft('b', { labels: 'x', sources: ['github'] }),
        draft('c', { labels: 'x', types: ['bug'] }),
        draft('d', { labels: 'x', repos: 'o/r' }),
      ]),
    ).toBeNull();
  });

  test.concurrent('a field is named before a rule that is there twice', () => {
    const drafts = [draft('a', { labels: 'x' }), draft('b', { labels: 'x', note: 'n'.repeat(201) })];

    expect(troubleOf(drafts)).toMatchObject({ id: 'b', field: 'note' });
  });
});

describe('what the desk refuses', () => {
  const drafts = [draft('a', { labels: 'one' }), draft('b', { repos: 'o/r' })];

  test.concurrent.each([
    ['invalid_label', [draft('a', { labels: 'a'.repeat(65) })], { id: 'a', field: 'labels' }],
    ['invalid_repo', [draft('a', { repos: 'x' })], { id: 'a', field: 'repos' }],
    ['note_too_long', [draft('a', { note: 'n'.repeat(201) })], { id: 'a', field: 'note' }],
    ['duplicate_rule', [draft('a'), draft('b')], { id: 'b', field: 'rule' }],
  ])('puts %s at its row when the web finds it too', (reason, rules, at) => {
    const refusal = rulesRefusal(failed('invalid_release_tracking_rules', { reason }), rules);

    expect(refusal.trouble).toMatchObject(at);
  });

  test.concurrent.each([
    ['too_many', 'There are at most 50 rules.'],
    ['invalid_label', 'A label has 1 to 64 characters.'],
    ['invalid_repo', 'Write a repository as owner/name.'],
    ['note_too_long', 'A reason has at most 200 characters.'],
    ['duplicate_rule', '2 rules take the same tickets.'],
    ['brand_new', 'The desk refused these rules.'],
  ])('says %s in the bar when no row shows it', (reason, problem) => {
    expect(rulesRefusal(failed('invalid_release_tracking_rules', { reason }), drafts)).toEqual({
      trouble: null,
      problem,
    });
  });

  test.concurrent('puts a value the desk cannot read at its field', () => {
    const at = (fields: string[]) => rulesRefusal(failed('invalid_request', { fields }), drafts).trouble;

    expect(at(['rules.1.repos.0'])).toEqual({ id: 'b', field: 'repos', text: 'The desk refused this.' });
    expect(at(['rules.0.labels'])).toMatchObject({ id: 'a', field: 'labels' });
    expect(at(['rules.0.note'])).toMatchObject({ id: 'a', field: 'note' });
    expect(at(['rules.7.note'])).toBeNull();
    expect(at(['revision'])).toBeNull();
  });

  test.concurrent('puts a note that holds a secret at its rule, in the words of the desk', () => {
    const refusal = rulesRefusal(
      failed('text_refused', { gate: [{ field: 'rules.1.note', rule: 'secret' }] }, 422),
      drafts,
    );

    expect(refusal).toEqual({
      trouble: { id: 'b', field: 'note', text: 'This looks like a password or key. Take it out.' },
      problem: 'This looks like a password or key. Take it out.',
    });
  });

  test.concurrent('says every other refusal in the words of the desk', () => {
    const problem = (error: ApiError) => rulesRefusal(error, drafts).problem;

    expect(problem(failed('invalid_request', { fields: ['revision'] }))).toBe('The desk refused this change.');
    expect(problem(failed('forbidden', undefined, 403))).toBe('Only admins change these rules.');
    expect(problem(failed('constructor'))).toBe('The desk refused this.');
  });
});

describe('somebody else saved first', () => {
  test.concurrent('the current rules of a 409 are handed back with their revision, nothing else is', () => {
    const rules = [rule(1)];
    const conflict = failed('rules_changed', { rules, revision: 'rev-9' }, 409);

    expect(conflictRules(conflict)).toEqual({ rules, revision: 'rev-9' });
    expect(conflictRules(failed('rules_changed', { rules }, 409))).toBeNull();
    expect(conflictRules(failed('rules_changed', { revision: 'r' }, 409))).toBeNull();
    expect(conflictRules(failed('rules_changed', undefined, 409))).toBeNull();
    expect(conflictRules(failed('workflow_changed', { rules, revision: 'rev-9' }, 409))).toBeNull();
    expect(conflictRules({ kind: 'network' })).toBeNull();
  });
});

describe('the words of the page', () => {
  test.concurrent('keep to the voice', () => {
    const said = [
      ...[[], [draft('a', { labels: 'x' }), draft('b', { types: ['bug'] })], [draft('a')]].flatMap((rules) => {
        const { say, sub } = trackingSaid(rules);
        return sub === null ? [say] : [say, sub];
      }),
      ruleSentence(draft('a', { labels: 'documentation' }), 0),
      neverAsked([draft('a'), draft('b', { labels: 'x' })], 1) ?? '',
      neverAsked([draft('a', { labels: 'x' }), draft('b', { labels: 'x', types: ['bug'] })], 1) ?? '',
      savedSaid(3),
      troubleOf([draft('a', { repos: 'x' })])?.text ?? '',
      troubleOf([draft('a'), draft('b')])?.text ?? '',
      rulesRefusal(failed('invalid_release_tracking_rules', { reason: 'duplicate_rule' }), []).problem,
    ];

    for (const text of said) expect(brokenVoice(text), text).toEqual([]);
  });
});
