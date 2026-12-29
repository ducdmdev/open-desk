import { type BrowserClientId, CLIENTS, type ClientId, type Limits, signInScript } from '@web/client-lines.ts';
import { startingSentence } from '@web/client-names.ts';
import { isolatedNames } from '@web/components/isolated-names.tsx';
import { ACCESS_CHOICES, type Arrival, type ProjectName, projectWords } from '@web/connect-model.ts';
import { Awaits } from '@web/ui/awaits.tsx';
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from '@web/ui/dropdown-menu.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { CopyScript } from '@web/ui/script-lines.tsx';
import { SegmentedControl } from '@web/ui/segmented-control.tsx';
import { Word } from '@web/ui/word.tsx';

export function calls(client: ClientId): string {
  if (client === 'other') return 'your AI client';
  return CLIENTS.find((entry) => entry.id === client)?.name ?? '';
}

export function ClientPicker({ value, onChange }: { value: ClientId; onChange: (client: ClientId) => void }) {
  return (
    <SegmentedControl
      label="Your AI client"
      value={value}
      options={CLIENTS.map((entry) => ({ value: entry.id, label: entry.name }))}
      onChange={onChange}
      large
      className="max-w-full flex-wrap max-tablet:grid max-tablet:w-full max-tablet:grid-cols-2"
      testId="connect-client"
    />
  );
}

function howToRun(client: BrowserClientId, everywhere: boolean): string {
  switch (client) {
    case 'claude-code':
      if (everywhere) return 'Run them in a terminal. Your browser opens, and you allow it.';
      return 'Run them in the folder of your code. Your browser opens, and you allow it.';
    case 'codex':
      return 'Run it in a terminal. Your browser opens, and you allow it.';
    case 'other':
      return 'For any AI client with MCP over HTTP.';
    default:
      return client satisfies never;
  }
}

function copyName(client: BrowserClientId, text: string): string {
  if (client === 'other') return 'Copy address';
  return text.includes('\n') ? 'Copy both lines' : 'Copy line';
}

export function SignInLines({
  client,
  limits,
  quiet = false,
  onCopy,
}: {
  client: BrowserClientId;
  limits: Limits;
  quiet?: boolean;
  onCopy: () => void;
}) {
  const script = signInScript(client, window.location.origin, limits);
  return (
    <CopyScript
      key={client}
      text={script.text}
      label={`What to run for ${calls(client)}`}
      name={copyName(client, script.text)}
      quiet={quiet}
      onCopy={onCopy}
      testId="client-lines"
    >
      {howToRun(client, limits.everywhere)}
    </CopyScript>
  );
}

export function Waiting({ client, arrival }: { client: ClientId | null; arrival: Arrival | null }) {
  return (
    <output className="block" data-testid="waiting">
      {client === null || arrival === null ? null : <Waited client={client} arrival={arrival} />}
    </output>
  );
}

function Waited({ client, arrival }: { client: ClientId; arrival: Arrival }) {
  if (arrival.connected !== null) {
    return (
      <Hint tone="good" className="mt-3.5">
        {isolatedNames(startingSentence(`${arrival.connected} is connected.`))} Ask it: “What needs me on the desk?”
      </Hint>
    );
  }
  return (
    <div className="mt-3.5 flex flex-col gap-3">
      {arrival.meanwhile === null ? null : (
        <Hint tone="good">{isolatedNames(startingSentence(`${arrival.meanwhile} is connected.`))}</Hint>
      )}
      <Awaits>Waiting for {calls(client)}.</Awaits>
    </div>
  );
}

export function LimitWords({
  client,
  limits,
  projects,
  onChange,
}: {
  client: ClientId;
  limits: Limits;
  projects: readonly ProjectName[];
  onChange: (limits: Partial<Limits>) => void;
}) {
  const access = ACCESS_CHOICES.find((choice) => choice.id === limits.access)?.words ?? '';
  return (
    <p className="mt-6 text-md leading-8 text-ink max-tablet:mt-4.5" data-testid="connect-limits">
      {client === 'claude-code' ? (
        <>
          In <FolderWord everywhere={limits.everywhere} onChange={onChange} />, it{' '}
        </>
      ) : (
        'It '
      )}
      {projects.length < 2 ? null : (
        <>
          sees <ProjectWord project={limits.project} projects={projects} onChange={onChange} /> and{' '}
        </>
      )}
      <Word
        what="what it can do"
        items={ACCESS_CHOICES.map((choice) => (
          <DropdownMenuItem
            key={choice.id}
            checked={limits.access === choice.id}
            hint={choice.help}
            onSelect={() => onChange({ access: choice.id })}
          >
            {choice.words}
          </DropdownMenuItem>
        ))}
      >
        {access}
      </Word>
      .
    </p>
  );
}

function FolderWord({ everywhere, onChange }: { everywhere: boolean; onChange: (limits: Partial<Limits>) => void }) {
  return (
    <Word
      what="where it works"
      items={
        <>
          <DropdownMenuItem
            checked={!everywhere}
            hint="Where you run the lines."
            onSelect={() => onChange({ everywhere: false })}
          >
            this folder
          </DropdownMenuItem>
          <DropdownMenuItem
            checked={everywhere}
            hint="In all your work on this computer."
            onSelect={() => onChange({ everywhere: true })}
          >
            every folder
          </DropdownMenuItem>
        </>
      }
    >
      {everywhere ? 'every folder' : 'this folder'}
    </Word>
  );
}

function ProjectWord({
  project,
  projects,
  onChange,
}: {
  project: string | null;
  projects: readonly ProjectName[];
  onChange: (limits: Partial<Limits>) => void;
}) {
  return (
    <Word
      what="the projects it sees"
      items={
        <>
          <DropdownMenuItem checked={project === null} onSelect={() => onChange({ project: null })}>
            All projects
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {projects.map((entry) => (
            <DropdownMenuItem
              key={entry.key}
              checked={project === entry.key}
              onSelect={() => onChange({ project: entry.key })}
            >
              {entry.name}
            </DropdownMenuItem>
          ))}
          <DropdownMenuLabel>It then files new tickets there, too.</DropdownMenuLabel>
        </>
      }
    >
      {projectWords(project, projects)}
    </Word>
  );
}
