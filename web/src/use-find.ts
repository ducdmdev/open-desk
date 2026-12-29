import type { ApiClient, ApiError, ChoicesQuery, DeskIgnoreRule, IgnoreRule, ProjectView } from '@web/api.ts';
import { type AskState, type GithubWords, type ServerWords, TICKETS_LISTED } from '@web/find-model.ts';
import { type Found, searchBoard, searchBoardWords } from '@web/ticket-search.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { useEffect, useRef, useState } from 'react';

const WAIT_MS = 200;

type Failure = 'failed' | 'out';

type Asked = { words: string; answer: ServerWords } | { words: string; failure: Failure };

async function askServer(api: ApiClient, words: string, current: () => boolean): Promise<Asked> {
  const [board, archive] = await Promise.all([
    searchBoardWords(api, { words, project: null, bodies: false }, current),
    api.listArchive({
      text: words,
      source: null,
      project: null,
      limit: TICKETS_LISTED,
      offset: 0,
      sort: 'relevance',
      bodies: false,
    }),
  ]);
  const failed = board.ok ? (archive.ok ? null : archive) : board;
  if (failed !== null) return { words, failure: failed.error.kind === 'unauthorized' ? 'out' : 'failed' };
  if (!board.ok || !archive.ok) return { words, failure: 'failed' };
  const answer = {
    board: board.data.tickets,
    boardTotal: board.data.total,
    archived: archive.data.tickets,
    archivedTotal: archive.data.total,
  };
  return { words, answer };
}

type ServerAnswers = {
  answers: ReadonlyMap<string, ServerWords>;
  pending: boolean;
  failure: Failure | null;
  retry: () => void;
};

export function useServerWords(api: ApiClient, words: readonly string[]): ServerAnswers {
  const [answers, setAnswers] = useState<ReadonlyMap<string, ServerWords>>(() => new Map());
  const [failed, setFailed] = useState<{ asked: string; failure: Failure } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const held = useRef(answers);
  held.current = answers;
  const asked = JSON.stringify(words);

  useEffect(() => {
    const wanted: string[] = JSON.parse(asked);
    const missing = wanted.filter((entry) => !held.current.has(entry));
    if (missing.length === 0) return;
    let current = true;
    setFailed(null);
    const timer = window.setTimeout(
      () => {
        void Promise.all(missing.map((entry) => askServer(api, entry, () => current))).then((results) => {
          if (!current) return;
          setAnswers((known) => {
            const next = new Map(known);
            for (const result of results) if ('answer' in result) next.set(result.words, result.answer);
            return next;
          });
          const refused = results.find((result) => 'failure' in result);
          if (refused !== undefined && 'failure' in refused) setFailed({ asked, failure: refused.failure });
        });
      },
      attempt === 0 ? WAIT_MS : 0,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [api, asked, attempt]);

  const failure = failed?.asked === asked ? failed.failure : null;
  useSessionBack(() => {
    if (failure !== 'out') return;
    setFailed(null);
    setAttempt((current) => current + 1);
  });
  return {
    answers,
    pending: failure === null && words.some((entry) => !answers.has(entry)),
    failure,
    retry: () => {
      setFailed(null);
      setAttempt((current) => current + 1);
    },
  };
}

type Filtered = { asked: string; found: Found | null; failure: Failure | null };

function failureOf(error: ApiError): Failure {
  return error.kind === 'unauthorized' ? 'out' : 'failed';
}

export function useServerFilter(api: ApiClient, query: ChoicesQuery | null) {
  const asked = query === null ? null : JSON.stringify(query);
  const [held, setHeld] = useState<Filtered | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (asked === null) return;
    const sent: ChoicesQuery = JSON.parse(asked);
    let current = true;
    const timer = window.setTimeout(
      async () => {
        const result = await searchBoard(api, sent, () => current);
        if (!current) return;
        setHeld(
          result.ok
            ? { asked, found: result.data, failure: null }
            : { asked, found: null, failure: failureOf(result.error) },
        );
      },
      attempt === 0 ? WAIT_MS : 0,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [api, asked, attempt]);

  const answered = held !== null && held.asked === asked ? held : null;
  const retry = () => {
    setHeld(null);
    setAttempt((current) => current + 1);
  };
  useSessionBack(() => {
    if (answered?.failure === 'out') retry();
  });
  return {
    found: answered?.found ?? null,
    pending: asked !== null && answered === null,
    failure: answered?.failure ?? null,
    retry,
  };
}

type GithubAsked = { words: string; state: AskState; result: GithubWords | null };

export function useGithubSearch(api: ApiClient): { asked: GithubAsked; ask: (words: string) => void } {
  const [asked, setAsked] = useState<GithubAsked>({ words: '', state: 'idle', result: null });
  const generation = useRef(0);
  useSessionBack(() => setAsked((held) => (held.state === 'out' ? { ...held, state: 'idle' } : held)));
  const ask = async (words: string) => {
    generation.current += 1;
    const mine = generation.current;
    setAsked({ words, state: 'waits', result: null });
    const result = await api.searchTickets(words);
    if (generation.current !== mine) return;
    if (!result.ok) {
      setAsked({ words, state: result.error.kind === 'unauthorized' ? 'out' : 'failed', result: null });
      return;
    }
    const { tickets, total, githubBodySearch } = result.data;
    const coverage = githubBodySearch ?? 'complete';
    setAsked({ words, state: 'done', result: { words, tickets, total, coverage } });
  };
  return { asked, ask: (words) => void ask(words) };
}

export async function loadIgnoreRules(api: ApiClient, projects: readonly ProjectView[]) {
  const answers = await Promise.all(projects.map((project) => api.ignoreRules(project.key)));
  const read = answers.flatMap((answer) => (answer.ok ? [answer.data] : []));
  const rules: IgnoreRule[] = read.flatMap((list) => list.rules);
  const deskRules: DeskIgnoreRule[] = read[0]?.deskRules ?? [];
  return { ok: true as const, data: { rules, deskRules } };
}
