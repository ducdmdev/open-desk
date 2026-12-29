import { filterSearch } from '@web/board-filter-model.ts';
import { useBoardList } from '@web/board-list-context.ts';
import { serverQuery, unloadedOf } from '@web/board-server-model.ts';
import { filterOfView } from '@web/board-views-model.ts';
import { FindSheet, TicketLine } from '@web/components/find-sheet.tsx';
import {
  type Answer,
  exampleQueries,
  findDeeds,
  findPages,
  findSections,
  foundTickets,
  matchesSomething,
  NOTHING,
  narrowedBeyondWords,
  ruleHint,
  ruleLabel,
  type ServerFilter,
  serverLine,
  wordsToAsk,
} from '@web/find-model.ts';
import { nowIso } from '@web/format.ts';
import { nextStep } from '@web/next-step-model.ts';
import { ALL_PROJECTS_PARAM } from '@web/project-scope-model.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { useShell } from '@web/shell.ts';
import { chooseTheme, shownMode, useThemeChoice } from '@web/theme/theme.ts';
import { headlineText } from '@web/today-model.ts';
import { Dialog } from '@web/ui/dialog.tsx';
import { useFocusReturn } from '@web/ui/use-focus-return.ts';
import { loadIgnoreRules, useGithubSearch, useServerFilter, useServerWords } from '@web/use-find.ts';
import { useResource } from '@web/use-resource.ts';
import { useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

const NO_RULES = Promise.resolve({ ok: true as const, data: { rules: [], deskRules: [] } });
const LISTS = ['/today', '/board', '/archive'];

type Leave = { then: () => void; restore: boolean };

function TicketAnswer({ answer, step }: { answer: Extract<Answer, { kind: 'ticket' }>; step: string }) {
  const { ticket, archived } = answer;
  return (
    <TicketLine
      severity={ticket.severity}
      title={headlineText(ticket)}
      about={`${ticket.key}, ${archived ? 'archived' : `${ticket.status.name}. ${step}`}`}
    />
  );
}

function TwoLines({ first, second }: { first: string; second: string }) {
  return (
    <span className="grid min-w-0 flex-1 leading-snug">
      <b className="truncate font-bold max-sm:line-clamp-2 max-sm:whitespace-normal">{first}</b>
      <span className="truncate text-sm text-ink-quiet max-sm:line-clamp-2 max-sm:whitespace-normal">{second}</span>
    </span>
  );
}

function Body({ answer, stepOf }: { answer: Answer; stepOf: (answer: Extract<Answer, { kind: 'ticket' }>) => string }) {
  switch (answer.kind) {
    case 'example':
      return <span>{answer.text}</span>;
    case 'ticket':
      return <TicketAnswer answer={answer} step={stepOf(answer)} />;
    case 'view':
      return <span className="min-w-0 wrap-anywhere">{answer.view.name}</span>;
    case 'rule':
      return <TwoLines first={ruleLabel(answer.rule)} second={ruleHint(answer.rule, answer.of)} />;
    case 'server':
      return <span>{answer.line.text}</span>;
    case 'page':
    case 'deed':
    case 'more':
      return <span className="min-w-0 wrap-anywhere">{answer.label}</span>;
    default:
      return answer satisfies never;
  }
}

function Finder({ onClose, onShortcuts }: { onClose: () => void; onShortcuts: () => void }) {
  const { api, me } = useSession();
  const shell = useShell();
  const location = useLocation();
  const navigate = useNavigate();
  const lists = useBoardList();
  const focus = useFocusReturn();
  const theme = useThemeChoice();
  const leaving = useRef<Leave | null>(null);
  const [typed, setTyped] = useState('');
  const [now] = useState(nowIso);
  const admin = canAdminister(me);
  const reader = useMemo(() => ({ meId: me.id, admin, seesGithub: me.githubVisible !== false }), [me, admin]);

  const board = useResource(() => lists.load(null), 'find-board');
  const views = useResource(() => api.listBoardViews(), `find-views:${me.id}`);
  const projects = shell.projects ?? [];
  const wantsRules = admin && typed.trim() !== '' && shell.projects !== null;
  const rules = useResource(() => (wantsRules ? loadIgnoreRules(api, projects) : NO_RULES), `find-rules:${wantsRules}`);

  const data = board.resource.state === 'ready' ? board.resource.data : lists.peek(null);
  const findBoard = useMemo(() => (data === null ? null : { tickets: data.tickets, workflow: data.workflow }), [data]);
  const words = useMemo(() => wordsToAsk(typed, reader, findBoard, now), [typed, reader, findBoard, now]);
  const server = useServerWords(api, words);
  const github = useGithubSearch(api);
  const beyond = data !== null && data.total > data.tickets.length;
  const meant = beyond ? narrowedBeyondWords(typed, reader) : null;
  const askFrom = { meId: me.id, project: null, environments: new Map() };
  const filtering = useServerFilter(api, meant === null ? null : serverQuery(meant, askFrom));
  const filtered = useMemo((): ServerFilter => {
    if (filtering.pending) return 'pending';
    if (filtering.found === null) return null;
    return { tickets: filtering.found.tickets, unloaded: unloadedOf(filtering.found) };
  }, [filtering.pending, filtering.found]);
  const found = useMemo(
    () =>
      findBoard === null
        ? null
        : foundTickets(typed, reader, {
            board: findBoard,
            server: server.answers,
            filtered,
            github: github.asked.result,
            now,
          }),
    [typed, reader, findBoard, server.answers, filtered, github.asked.result, now],
  );

  const readsGithub = projects.some((project) => project.repos.length > 0);
  const asking = found?.filter.words ?? '';
  const failure = server.failure ?? filtering.failure ?? (board.resource.state === 'error' ? 'failed' : null);
  const line =
    typed.trim() === ''
      ? null
      : serverLine({
          pending: (server.pending && words.length > 0) || filtering.pending,
          failure,
          offersGithub: reader.seesGithub && readsGithub && asking !== '',
          github: {
            state: github.asked.words === asking ? github.asked.state : 'idle',
            coverage: github.asked.result?.coverage ?? null,
            found: found?.github ?? 0,
          },
        });
  const pages = findPages({
    projects,
    admin,
    places: { today: shell.todayPath, board: shell.boardPath, archive: shell.archivePath },
  });
  const dark = theme === 'system' ? shownMode() === 'dark' : theme === 'dark';
  const sections = findSections({
    typed,
    examples: exampleQueries({ seesGithub: reader.seesGithub, readsGithub }),
    found: found ?? NOTHING,
    pages,
    deeds: findDeeds({ canStart: shell.canStartTicket, dark }),
    views: views.resource.state === 'ready' ? views.resource.data : [],
    ...(rules.resource.state === 'ready' ? rules.resource.data : { rules: [], deskRules: [] }),
    deskRulesAt: projects.find((project) => project.key === shell.project)?.key ?? projects[0]?.key ?? null,
    projects,
    line,
  });
  const flat = sections.flatMap((section) => section.answers);
  const searching = server.pending || filtering.pending;
  const nothing = typed.trim() !== '' && !matchesSomething(sections) && !searching && findBoard !== null;

  const leave = (then: () => void, restore = false) => {
    leaving.current = { then, restore };
    onClose();
  };

  const openTicket = (key: string) => {
    const here = `${location.pathname}${location.search}`;
    const back = LISTS.includes(location.pathname) ? here : (shell.memory.trail?.back ?? shell.todayPath);
    shell.memory.trail = { back, keys: found?.keys ?? [key] };
    void navigate(`/tickets/${key}`);
  };

  const openView = (answer: Extract<Answer, { kind: 'view' }>) => {
    const project = answer.view.filters.origin.project;
    const inAddress = projects.length > 1 ? (project ?? ALL_PROJECTS_PARAM) : project;
    void navigate(`/board${filterSearch(filterOfView(answer.view.filters, me.id), inAddress)}`);
  };

  const run = (answer: Answer) => {
    switch (answer.kind) {
      case 'example':
        setTyped(answer.text);
        return;
      case 'server':
        if (answer.line.act === 'github') github.ask(asking);
        if (answer.line.act === 'retry') {
          server.retry();
          if (filtering.failure !== null) filtering.retry();
          if (board.resource.state === 'error') void board.reload();
        }
        return;
      case 'ticket':
        return leave(() => openTicket(answer.ticket.key));
      case 'page':
      case 'more':
        return leave(() => void navigate(answer.to));
      case 'view':
        return leave(() => openView(answer));
      case 'rule':
        return leave(() => void navigate(answer.to));
      case 'deed':
        if (answer.deed === 'theme') return leave(() => chooseTheme(dark ? 'light' : 'dark'), true);
        return leave(answer.deed === 'shortcuts' ? onShortcuts : shell.startTicket, true);
      default:
        return answer satisfies never;
    }
  };

  const stepOf = (answer: Extract<Answer, { kind: 'ticket' }>) =>
    data === null ? '' : nextStep(answer.ticket, { id: me.id, seesGithub: reader.seesGithub }, data.workflow, now).text;

  const groups = sections.map((section) => ({
    name: section.name,
    rows: section.answers.map((answer) => ({ id: answer.id, body: <Body answer={answer} stepOf={stepOf} /> })),
  }));

  return (
    <FindSheet
      title="Find"
      placeholder="Key, word, person or page"
      typed={typed}
      onType={setTyped}
      groups={groups}
      onRun={(id) => {
        const answer = flat.find((entry) => entry.id === id);
        if (answer !== undefined) run(answer);
      }}
      nothing={nothing ? 'Nothing has these words.' : null}
      said={line?.text}
      testId="find"
      onOpenAutoFocus={focus.onOpenAutoFocus}
      onCloseAutoFocus={(event) => {
        const left = leaving.current;
        leaving.current = null;
        if (left === null || left.restore) focus.onCloseAutoFocus(event);
        else event.preventDefault();
        left?.then();
      }}
    />
  );
}

export function Find({ open, onClose, onShortcuts }: { open: boolean; onClose: () => void; onShortcuts: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      {open ? <Finder onClose={onClose} onShortcuts={onShortcuts} /> : null}
    </Dialog>
  );
}
