import { pullReferences, ticketReferences } from '@desk/github/pull-references.ts';
import { describe, expect, test } from 'vitest';

function refs(body: string | null, headRef = 'branch-1') {
  return pullReferences({ body, headRef });
}

describe('pullReferences', () => {
  test.each([
    ['Closes #12', [{ repo: null, number: 12 }]],
    ['closed #12', [{ repo: null, number: 12 }]],
    ['Fixes: #12', [{ repo: null, number: 12 }]],
    ['fixed #12', [{ repo: null, number: 12 }]],
    ['RESOLVES #12', [{ repo: null, number: 12 }]],
    ['resolved #12', [{ repo: null, number: 12 }]],
    ['Refs #12', [{ repo: null, number: 12 }]],
    ['ref #12', [{ repo: null, number: 12 }]],
    ['Fixes acme/kiosk#7', [{ repo: 'acme/kiosk', number: 7 }]],
    ['Closes https://github.com/acme/shop/issues/9', [{ repo: 'acme/shop', number: 9 }]],
  ])('the keyword form %j is one reference', (body, expected) => {
    expect(refs(body)).toEqual(expected);
  });

  test.each([
    'Related to #12',
    'See #12',
    'prefix #12',
    'suffix #12',
    'closer #12',
    'Closes#12',
    'Closes 12',
    'Closes #0',
    'Closes #1234567890',
    'Closes\n#12',
    'Backport of #12',
  ])('%j is not a reference', (body) => {
    expect(refs(body)).toEqual([]);
  });

  test.concurrent('several keywords in a body give each issue once, in order, and repeats are dropped', () => {
    const body = 'Closes #3, fixes #4 and refs acme/kiosk#5.\nCloses #3 again';

    expect(refs(body)).toEqual([
      { repo: null, number: 3 },
      { repo: null, number: 4 },
      { repo: 'acme/kiosk', number: 5 },
    ]);
  });

  test.concurrent('an HTML comment, a fenced block of either kind and inline code hide their references', () => {
    const body = [
      '<!-- Closes #1 -->',
      'before <!-- multi',
      'line Closes #2 --> after Closes #3',
      '```',
      'Closes #4',
      '```',
      '~~~ts',
      'Closes #5',
      '~~~',
      'use `Closes #6` and ``Fixes #7`` here',
      'Closes #8',
    ].join('\n');

    expect(refs(body)).toEqual([
      { repo: null, number: 3 },
      { repo: null, number: 8 },
    ]);
  });

  test.concurrent('an unterminated fence or comment hides the rest of the body', () => {
    expect(refs('Closes #1\n```\nCloses #2')).toEqual([{ repo: null, number: 1 }]);
    expect(refs('Closes #1\n<!-- Closes #2')).toEqual([{ repo: null, number: 1 }]);
  });

  test.concurrent(
    'the head branch issue/<n> names an issue, with or without a suffix, and merges with the body',
    () => {
      expect(refs(null, 'issue/1619')).toEqual([{ repo: null, number: 1619 }]);
      expect(refs(null, 'issue/1619-retry-the-upload')).toEqual([{ repo: null, number: 1619 }]);
      expect(refs(null, 'issue/1619_retry')).toEqual([{ repo: null, number: 1619 }]);
      expect(refs('Closes #1619', 'issue/1619-retry')).toEqual([{ repo: null, number: 1619 }]);
      expect(refs(null, 'feature/issue/12')).toEqual([]);
      expect(refs(null, 'issue/abc')).toEqual([]);
      expect(refs(null, 'issue/0')).toEqual([]);
    },
  );

  test.concurrent('a repository slug differing only in case is the same reference', () => {
    expect(refs('Closes Acme/Kiosk#7 and closes acme/kiosk#7')).toEqual([{ repo: 'Acme/Kiosk', number: 7 }]);
  });

  test.concurrent('at most twenty references are kept and the body is read only up to its cap', () => {
    const many = Array.from({ length: 30 }, (_, index) => `Closes #${index + 1}`).join('\n');
    const padded = `${'x'.repeat(70_000)}\nCloses #99`;

    expect(refs(many)).toHaveLength(20);
    expect(refs(padded)).toEqual([]);
  });
});

function ticketRefs(
  input: { title?: string; body?: string | null; headRef?: string },
  prefixes: readonly string[] = ['DESK'],
) {
  return ticketReferences(
    {
      title: input.title ?? 'a change',
      body: input.body ?? null,
      headRef: input.headRef ?? 'branch-1',
    },
    new Set(prefixes),
  );
}

describe('ticketReferences', () => {
  test.concurrent.each([
    ['DESK-5', 'DESK-5'],
    ['desk-5', 'DESK-5'],
    ['Desk-5', 'DESK-5'],
    ['dEsK-123456789', 'DESK-123456789'],
  ])('the title %j names the ticket %s and fixes it', (title, key) => {
    expect(ticketRefs({ title: `fix: the thing (${title})` })).toEqual([{ key, fixing: true }]);
  });

  test.concurrent.each([
    'SODESK-5',
    'DESK-5x',
    'DESK-5_1',
    'DESK-0',
    'DESK-05',
    'DESK-1234567890',
    'XDESK-5',
    'DESK5',
    'DESK 5',
    'DESK-',
    'DESKTOP-5',
    'KEY-5',
    'med-5',
    'tri-5',
  ])('%j in the title is not a ticket key', (text) => {
    expect(ticketRefs({ title: `fix: ${text}`, body: `see ${text}` })).toEqual([]);
  });

  test.concurrent('a key may stand next to punctuation, brackets and a hyphen', () => {
    expect(ticketRefs({ title: '[DESK-5] fix' })).toEqual([{ key: 'DESK-5', fixing: true }]);
    expect(ticketRefs({ title: 'fix: DESK-5, DESK-6.' })).toEqual([
      { key: 'DESK-5', fixing: true },
      { key: 'DESK-6', fixing: true },
    ]);
    expect(ticketRefs({ title: 'fix(backend): handle it (DESK-5)' })).toEqual([{ key: 'DESK-5', fixing: true }]);
  });

  test.concurrent('the PR title of a squash-merged fix names its ticket and fixes it', () => {
    const title = 'fix(backend): free a staff login name held by a deactivated or failed login (DESK-489) (#1875)';

    expect(ticketRefs({ title })).toEqual([{ key: 'DESK-489', fixing: true }]);
  });

  test.concurrent.each([
    ['desk-489-foo', 'DESK-489'],
    ['fix/DESK-489', 'DESK-489'],
    ['feature-DESK-12-x', 'DESK-12'],
    ['DESK-7', 'DESK-7'],
    ['users/duc/desk-31-retry', 'DESK-31'],
    ['hotfix/DESK-9/login', 'DESK-9'],
  ])('the head branch %s names %s and fixes it', (headRef, key) => {
    expect(ticketRefs({ headRef })).toEqual([{ key, fixing: true }]);
  });

  test.concurrent.each(['sodesk-5', 'branch-DESK-5x', 'desk-31_retry', 'desk-0-foo', 'issue/5', 'feature/desktop-5'])(
    'the head branch %s names no ticket',
    (headRef) => {
      expect(ticketRefs({ headRef })).toEqual([]);
    },
  );

  test.concurrent.each([
    'fixes DESK-5',
    'Fixes DESK-5',
    'FIXED DESK-5',
    'fix DESK-5',
    'Closes: DESK-5',
    'closes DESK-5',
    'closed DESK-5',
    'close DESK-5',
    'resolved DESK-5',
    'Resolves: DESK-5',
    'resolve DESK-5',
    'fixes desk-5',
  ])('the body %j fixes the ticket', (body) => {
    expect(ticketRefs({ body })).toEqual([{ key: 'DESK-5', fixing: true }]);
  });

  test.concurrent.each(['fixes DESK-5', 'Closes: DESK-5', 'resolved DESK-5'])(
    'the title carrying %j fixes the ticket as well',
    (title) => {
      expect(ticketRefs({ title: `chore: ${title}` })).toEqual([{ key: 'DESK-5', fixing: true }]);
    },
  );

  test.concurrent.each([
    'refs DESK-5',
    'Refs: DESK-5',
    'ref DESK-5',
    'related to DESK-5',
    'see DESK-5',
    'DESK-5',
    'Part of DESK-5 and DESK-5 again',
    'prefixes DESK-5',
    'pre-fixes DESK-5',
    'fixes\nDESK-5',
    'closer DESK-5',
    'Closes DESK-5x',
  ])('the body %j links the ticket without fixing it', (body) => {
    const expected = body.includes('DESK-5x') ? [] : [{ key: 'DESK-5', fixing: false }];

    expect(ticketRefs({ body })).toEqual(expected);
  });

  test.concurrent(
    'a link-only mention in the body is lifted to fixing by the title, the branch or a closing keyword',
    () => {
      expect(ticketRefs({ title: 'fix: DESK-5', body: 'refs DESK-5' })).toEqual([{ key: 'DESK-5', fixing: true }]);
      expect(ticketRefs({ headRef: 'fix/DESK-5', body: 'refs DESK-5' })).toEqual([{ key: 'DESK-5', fixing: true }]);
      expect(ticketRefs({ body: 'refs DESK-5\n\nFixes DESK-5' })).toEqual([{ key: 'DESK-5', fixing: true }]);
    },
  );

  test.concurrent('keys that are fixing and keys that are only linked are told apart in one pull request', () => {
    const body = ['Fixes DESK-1', 'Refs DESK-2', 'Closes: DESK-3, and mentions DESK-4'].join('\n');

    expect(ticketRefs({ body })).toEqual([
      { key: 'DESK-1', fixing: true },
      { key: 'DESK-2', fixing: false },
      { key: 'DESK-3', fixing: true },
      { key: 'DESK-4', fixing: false },
    ]);
  });

  test.concurrent('only the first key after a closing keyword fixes, the one after a comma does not', () => {
    expect(ticketRefs({ body: 'fixes DESK-1, DESK-2' })).toEqual([
      { key: 'DESK-1', fixing: true },
      { key: 'DESK-2', fixing: false },
    ]);
  });

  test.concurrent('the same key spelled three ways is one reference, and fixing wins over a link', () => {
    expect(ticketRefs({ title: 'work on Desk-5', body: 'refs DESK-5 and dESK-5', headRef: 'desk-5' })).toEqual([
      { key: 'DESK-5', fixing: true },
    ]);
    expect(ticketRefs({ body: 'refs Desk-5\nrefs DESK-5\nrefs desk-5' })).toEqual([{ key: 'DESK-5', fixing: false }]);
  });

  test.concurrent('the prefixes of an older desk name no ticket', () => {
    expect(ticketRefs({ title: 'med-5', body: 'Fixes tri-6', headRef: 'fix/med-7' })).toEqual([]);
  });

  test.concurrent('keys in the title come first, then the branch, then the body', () => {
    expect(ticketRefs({ title: 'DESK-3', headRef: 'fix/DESK-2', body: 'refs DESK-1' })).toEqual([
      { key: 'DESK-3', fixing: true },
      { key: 'DESK-2', fixing: true },
      { key: 'DESK-1', fixing: false },
    ]);
  });

  test.concurrent('a fenced block of either kind, inline code and an HTML comment in the body hide their keys', () => {
    const body = [
      '<!-- Fixes DESK-1 -->',
      'before <!-- multi',
      'line Fixes DESK-2 --> after refs DESK-3',
      '```',
      'Fixes DESK-4',
      '```',
      '~~~ts',
      'Fixes DESK-5',
      '~~~',
      'use `Fixes DESK-6` and ``DESK-7`` here',
      'refs DESK-8',
    ].join('\n');

    expect(ticketRefs({ body })).toEqual([
      { key: 'DESK-3', fixing: false },
      { key: 'DESK-8', fixing: false },
    ]);
  });

  test.concurrent('inline code and an HTML comment in the title hide their keys', () => {
    expect(ticketRefs({ title: 'fix: `DESK-1` literal <!-- DESK-2 --> (DESK-3)' })).toEqual([
      { key: 'DESK-3', fixing: true },
    ]);
  });

  test.concurrent('an unterminated fence or comment hides the rest of the body', () => {
    expect(ticketRefs({ body: 'refs DESK-1\n```\nrefs DESK-2' })).toEqual([{ key: 'DESK-1', fixing: false }]);
    expect(ticketRefs({ body: 'refs DESK-1\n<!-- refs DESK-2' })).toEqual([{ key: 'DESK-1', fixing: false }]);
  });

  test.concurrent('a key in a body is read only up to the body cap', () => {
    expect(ticketRefs({ body: `${'x'.repeat(70_000)}\nrefs DESK-99` })).toEqual([]);
  });

  test.concurrent('a null body names no key and the branch still counts', () => {
    expect(ticketRefs({ body: null })).toEqual([]);
    expect(ticketRefs({ body: null, headRef: 'fix/DESK-4' })).toEqual([{ key: 'DESK-4', fixing: true }]);
  });

  test.concurrent('an issue number is no ticket key, and a ticket key is no issue reference', () => {
    expect(ticketRefs({ body: 'Closes #12' })).toEqual([]);
    expect(refs('fixes DESK-12')).toEqual([]);
  });

  test.concurrent('at most twenty keys are kept, the first ones in order', () => {
    const body = Array.from({ length: 30 }, (_, index) => `refs DESK-${index + 1}`).join('\n');

    const found = ticketRefs({ body });

    expect(found).toHaveLength(20);
    expect(found.map((ref) => ref.key)).toEqual(Array.from({ length: 20 }, (_, index) => `DESK-${index + 1}`));
  });
});

const PROJECTS = ['DESK', 'SHOP', 'INF'];
const FALSE_FRIENDS = ['UTF-8', 'SHA-256', 'ISO-8601', 'COVID-19', 'X86-64'];

describe('ticketReferences with the projects of the desk', () => {
  test.concurrent.each(FALSE_FRIENDS)('%s names no ticket, wherever it stands', (text) => {
    expect(ticketRefs({ title: `fix: read ${text} correctly` }, PROJECTS)).toEqual([]);
    expect(ticketRefs({ body: `Fixes ${text}. Also ${text}` }, PROJECTS)).toEqual([]);
    expect(ticketRefs({ headRef: `fix/${text.toLowerCase()}-reader` }, PROJECTS)).toEqual([]);
  });

  test.concurrent('UTF-8 is a ticket once a project UTF exists, and the other false friends still are none', () => {
    const title = `fix: ${FALSE_FRIENDS.join(' ')}`;

    expect(ticketRefs({ title }, [...PROJECTS, 'UTF'])).toEqual([{ key: 'UTF-8', fixing: true }]);
    expect(ticketRefs({ body: 'see utf-8' }, ['UTF'])).toEqual([{ key: 'UTF-8', fixing: false }]);
  });

  test.concurrent('false friends do not use up the limit of references', () => {
    const body = [...Array.from({ length: 30 }, (_, index) => `UTF-${index + 1}`), 'refs SHOP-1'].join(' ');

    expect(ticketRefs({ body }, PROJECTS)).toEqual([{ key: 'SHOP-1', fixing: false }]);
  });

  test.concurrent.each([
    ['shop-12-fix-login', 'SHOP-12'],
    ['fix/inf-3', 'INF-3'],
    ['users/duc/Shop-4-retry', 'SHOP-4'],
    ['feature/utf-8-inf-7', 'INF-7'],
  ])('the lower-case branch %s names %s and fixes it', (headRef, key) => {
    expect(ticketRefs({ headRef }, PROJECTS)).toEqual([{ key, fixing: true }]);
  });

  test.concurrent('one title names tickets of two projects', () => {
    expect(ticketRefs({ title: 'fix(api): retry once (SHOP-12, inf-3)' }, PROJECTS)).toEqual([
      { key: 'SHOP-12', fixing: true },
      { key: 'INF-3', fixing: true },
    ]);
  });

  test.concurrent('a closing word fixes the key of one project and leaves the other linked', () => {
    expect(ticketRefs({ body: 'Fixes INF-3, refs SHOP-3' }, PROJECTS)).toEqual([
      { key: 'INF-3', fixing: true },
      { key: 'SHOP-3', fixing: false },
    ]);
  });

  test.concurrent('a key of a project this desk does not have names no ticket', () => {
    expect(ticketRefs({ title: 'fix: KIOSK-5', body: 'Fixes KIOSK-6' }, PROJECTS)).toEqual([]);
  });
});
