import { ask, busy, done, failed } from '@web/bar.ts';
import { AnswerBar } from '@web/components/answer-bar.tsx';
import { Level } from '@web/components/level.tsx';
import { ClampedMarkdown } from '@web/components/markdown.tsx';
import { StatusDot } from '@web/components/status-dot.tsx';
import { ThemeSwitch } from '@web/components/theme-switch.tsx';
import { Alert } from '@web/ui/alert.tsx';
import { Awaits } from '@web/ui/awaits.tsx';
import { Button } from '@web/ui/button.tsx';
import { Checkbox } from '@web/ui/checkbox.tsx';
import { CopyBlock } from '@web/ui/copy-block.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Under,
} from '@web/ui/dropdown-menu.tsx';
import { Face, Faces, type Person } from '@web/ui/face.tsx';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { Kbd } from '@web/ui/kbd.tsx';
import { Options } from '@web/ui/options.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@web/ui/popover.tsx';
import { RadioGroup, RadioGroupItem } from '@web/ui/radio-group.tsx';
import { Row as ListRow, Rows } from '@web/ui/row.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { CopyScript, ScriptLines } from '@web/ui/script-lines.tsx';
import { SegmentedControl } from '@web/ui/segmented-control.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/ui/select.tsx';
import { Skeleton } from '@web/ui/skeleton.tsx';
import { Spinner } from '@web/ui/spinner.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { Line, Lines, Say, Sub, Warn } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { When } from '@web/ui/when.tsx';
import { Word } from '@web/ui/word.tsx';
import { STATUS_PALETTE } from '@web/workflow-model.ts';
import { ClipboardCopy, Ellipsis, Plus, RotateCw, Search } from 'lucide-react';
import { type ComponentProps, type ReactNode, useId, useState } from 'react';

const SWATCHES: readonly { group: string; names: readonly string[] }[] = [
  {
    group: 'Surfaces',
    names: ['surface-page', 'surface-sunken', 'surface', 'surface-raised', 'surface-active'],
  },
  { group: 'Text', names: ['ink-strong', 'ink', 'ink-quiet', 'ink-disabled'] },
  { group: 'Lines', names: ['line', 'line-control'] },
  {
    group: 'Panel',
    names: [
      'deep',
      'deep-sunken',
      'deep-lift',
      'deep-line',
      'deep-quiet',
      'deep-word',
      'deep-paper',
      'deep-ink',
      'deep-on',
      'deep-danger',
      'deep-warning',
      'deep-success',
    ],
  },
  {
    group: 'Accent',
    names: [
      'accent-solid',
      'accent-solid-hover',
      'accent-solid-active',
      'accent-on',
      'accent-ink',
      'accent-tint',
      'accent-line',
      'accent-focus',
    ],
  },
  { group: 'Danger', names: ['danger-tint', 'danger-ink', 'danger-line', 'danger-solid', 'danger-on'] },
  { group: 'Warning', names: ['warning-tint', 'warning-ink'] },
  { group: 'Success', names: ['success-tint', 'success-ink', 'success-solid', 'success-on'] },
];

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2" data-testid={`gallery-${title.toLowerCase()}`}>
      <h2 className="text-md font-semibold text-ink-strong">{title}</h2>
      <div className="flex flex-col gap-3 border-t border-line pt-3">{children}</div>
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

function Swatches() {
  return (
    <Block title="Colour">
      {SWATCHES.map(({ group, names }) => (
        <div key={group} className="flex flex-col gap-1">
          <p className="text-xs font-medium text-ink-quiet">{group}</p>
          <ul className="flex flex-wrap gap-2">
            {names.map((name) => (
              <li key={name} className="flex w-28 flex-col gap-1">
                <span className="h-row rounded-control border border-line" style={{ background: `var(--${name})` }} />
                <span className="truncate font-mono text-2xs text-ink-quiet">{name}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Block>
  );
}

const SIZES = [
  ['text-say', 'say, what the panel says'],
  ['text-say-ticket', 'say-ticket, the title of a ticket'],
  ['text-say-phone', 'say-phone, 23 px on a phone'],
  ['text-2xl font-bold', '2xl 23 px, heading of a part'],
  ['text-xl font-semibold', 'xl 19 px, a quiet lead'],
  ['text-lg font-bold', 'lg 17.5 px, title of a row'],
  ['text-md font-semibold', 'md 16 px, heading of a group'],
  ['text-base', 'base 15 px, the body of the desk'],
  ['text-sm', 'sm 14 px, tables and hints'],
  ['text-xs text-ink-quiet', 'xs 13 px, quiet lines'],
  ['text-2xs text-ink-quiet', '2xs 12 px, pills and keys'],
] as const;

function Type() {
  return (
    <Block title="Type">
      {SIZES.map(([style, words]) => (
        <p key={words} className={style}>
          {words}
        </p>
      ))}
      <p>
        <span className="font-normal">Normal 420</span>, <span className="font-medium">medium 550</span>,{' '}
        <span className="font-semibold">semibold 650</span>, <span className="font-bold">bold 700</span>.
      </p>
      <p className="font-mono text-xs">SHOP-41 · ed-4f1a09c2 · v2.18.0 · src/cart/total.ts:88</p>
      <p>
        A{' '}
        <a href="#type" className="desk-link">
          link in a sentence
        </a>{' '}
        and keys <Kbd>Ctrl</Kbd> <Kbd>K</Kbd>
      </p>
    </Block>
  );
}

function Buttons() {
  return (
    <Block title="Buttons">
      {(['default', 'outline', 'ghost', 'destructive', 'destructive-solid', 'text'] as const).map((variant) => (
        <Row key={variant}>
          <Button variant={variant}>
            <Plus aria-hidden />
            New ticket
          </Button>
          <Button variant={variant} size="sm">
            Compact
          </Button>
          <Button variant={variant} size="icon" aria-label={`Reload, ${variant}`}>
            <RotateCw aria-hidden />
          </Button>
          <Button variant={variant} disabled>
            Disabled
          </Button>
          <Button variant={variant} loading>
            Loading
          </Button>
          <span className="text-xs text-ink-quiet">{variant}</span>
        </Row>
      ))}
      <Row>
        <Button variant="outline" aria-pressed>
          Pressed
        </Button>
        <Button variant="outline">
          <ClipboardCopy aria-hidden />
          Copy prompt
        </Button>
        <Button variant="outline" size="icon" aria-label="More actions">
          <Ellipsis aria-hidden />
        </Button>
      </Row>
      <div data-tone="deep" className="flex flex-col gap-2 rounded-surface bg-deep p-4">
        {(['deep', 'deep-outline'] as const).map((variant) => (
          <Row key={variant}>
            <Button variant={variant}>
              <Plus aria-hidden />
              New ticket
            </Button>
            <Button variant={variant} size="sm">
              Compact
            </Button>
            <Button variant={variant} size="icon" aria-label={`Reload, ${variant}`}>
              <RotateCw aria-hidden />
            </Button>
            <Button variant={variant} disabled>
              Disabled
            </Button>
            <Button variant={variant} loading>
              Loading
            </Button>
            <span className="text-xs text-deep-quiet">{variant}</span>
          </Row>
        ))}
      </div>
    </Block>
  );
}

function Fields() {
  const [status, setStatus] = useState('open');
  return (
    <Block title="Fields">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Title" hint="What went wrong, in one line.">
          {(control) => <Input {...control} placeholder="Checkout times out" />}
        </Field>
        <Field label="Repository" error="Write it as owner/name.">
          {(control) => <Input {...control} defaultValue="acme shop" />}
        </Field>
        <Field label="Key">{(control) => <Input {...control} defaultValue="SHOP" disabled />}</Field>
        <Field label="Token ends on">{(control) => <Input {...control} type="date" />}</Field>
        <Field label="Status">
          {(control) => (
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger {...control}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="open">Open</SelectItem>
                <SelectItem value="done">Done</SelectItem>
                <SelectItem value="blocked" disabled>
                  Blocked
                </SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
        <Field label="Severity" error="Choose a severity.">
          {(control) => (
            <Select>
              <SelectTrigger {...control}>
                <SelectValue placeholder="None" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="s1">S1</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
        <Field label="Steps to reproduce" className="sm:col-span-2">
          {(control) => <Textarea {...control} defaultValue="1. Put two items in the cart." />}
        </Field>
      </div>
    </Block>
  );
}

function Choice({ label, ...props }: ComponentProps<typeof Checkbox> & { label: string }) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} {...props} />
      <label htmlFor={id}>{label}</label>
    </div>
  );
}

function Choices() {
  const [view, setView] = useState<'board' | 'list'>('board');
  const [client, setClient] = useState<'claude-code' | 'codex'>('claude-code');
  return (
    <Block title="Choices">
      <Row>
        <Choice label="Unchecked" />
        <Choice label="Checked" defaultChecked />
        <Choice label="Some" checked="indeterminate" />
        <Choice label="Disabled" disabled />
        <Choice label="Missing" aria-invalid />
      </Row>
      <RadioGroup defaultValue="bug" aria-label="Ticket type" className="flex flex-wrap gap-4">
        {['bug', 'task', 'idea'].map((value) => (
          <label key={value} htmlFor={`gallery-type-${value}`} className="flex items-center gap-2">
            <RadioGroupItem id={`gallery-type-${value}`} value={value} disabled={value === 'idea'} />
            {value}
          </label>
        ))}
      </RadioGroup>
      <Row>
        <SegmentedControl
          label="Layout"
          value={view}
          onChange={setView}
          options={[
            { value: 'board', label: 'Board' },
            { value: 'list', label: 'List' },
          ]}
        />
        <ThemeSwitch />
      </Row>
      <SegmentedControl
        label="Your AI client"
        large
        value={client}
        onChange={setClient}
        options={[
          { value: 'claude-code', label: 'Claude Code' },
          { value: 'codex', label: 'Codex' },
        ]}
      />
    </Block>
  );
}

function Feedback() {
  return (
    <Block title="Feedback">
      <Alert tone="danger" title="The board could not be loaded">
        <p>The desk did not answer.</p>
      </Alert>
      <Alert tone="warning">
        <p>As of 23:23. The desk does not answer.</p>
      </Alert>
    </Block>
  );
}

const NOW = '2026-12-25T12:00:00.000Z';

const PEOPLE: readonly Person[] = [
  { name: 'Anna Novak', kind: 'you' },
  { name: 'Bob Miller' },
  { name: 'Dana Fischer' },
  { name: 'acme desk', kind: 'desk' },
];

const PROJECTS = ['All projects', 'Online shop', 'Store kiosk'] as const;
const STATUSES = ['In progress', 'In review', 'Closed'] as const;
const LEVELS = ['S1', 'S2', 'S3', 'S4'] as const;
const LABELS = ['checkout', 'basket', 'search'] as const;

function Choosing<Value extends string>({
  values,
  current,
  onChoose,
}: {
  values: readonly Value[];
  current: Value;
  onChoose: (value: Value) => void;
}) {
  return values.map((value) => (
    <DropdownMenuItem key={value} checked={value === current} onSelect={() => onChoose(value)}>
      {value}
    </DropdownMenuItem>
  ));
}

function Words() {
  const [project, setProject] = useState<(typeof PROJECTS)[number]>('All projects');
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('In review');
  const [severity, setSeverity] = useState<(typeof LEVELS)[number]>('S1');
  return (
    <Block title="Words">
      <p>
        In{' '}
        <Word what="project" items={<Choosing values={PROJECTS} current={project} onChoose={setProject} />}>
          {project}
        </Word>
        , most urgent first.
      </p>
      <p>
        Moved to{' '}
        <Word quiet what="status" items={<Choosing values={STATUSES} current={status} onChoose={setStatus} />}>
          {status}
        </Word>{' '}
        by Bob.
      </p>
      <div data-tone="deep" className="flex flex-col gap-2 rounded-surface bg-deep p-4 text-deep-quiet">
        <p>
          <Word what="severity" items={<Choosing values={LEVELS} current={severity} onChoose={setSeverity} />}>
            {severity}
          </Word>{' '}
          in{' '}
          <Word quiet what="project" items={<Choosing values={PROJECTS} current={project} onChoose={setProject} />}>
            {project}
          </Word>
          .
        </p>
      </div>
    </Block>
  );
}

function Menus() {
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('In review');
  const [labels, setLabels] = useState<readonly string[]>(['checkout']);
  const toggle = (label: string) =>
    setLabels((current) =>
      current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label],
    );
  return (
    <Block title="Menus">
      <Row>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">Entries</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuGroup label="Move it to">
              <Choosing values={STATUSES} current={status} onChoose={setStatus} />
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem hint="It still counts, but stays quiet">Mute</DropdownMenuItem>
            <DropdownMenuItem count={23}>Unassigned</DropdownMenuItem>
            <DropdownMenuItem disabled>Released</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuGroup label="Labels">
              {LABELS.map((label) => (
                <DropdownMenuItem key={label} stay checked={labels.includes(label)} onSelect={() => toggle(label)}>
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <Under label="Move to another project">
              <DropdownMenuItem>Online shop</DropdownMenuItem>
              <DropdownMenuItem>Store kiosk</DropdownMenuItem>
            </Under>
          </DropdownMenuContent>
        </DropdownMenu>
      </Row>
    </Block>
  );
}

function Lists() {
  return (
    <Block title="Lists">
      <div>
        <Heading
          note="The first rule that fits decides."
          actions={
            <Button variant="outline" size="sm">
              <Plus aria-hidden />
              Add rule
            </Button>
          }
        >
          Needs a person
        </Heading>
        <Rows>
          <ListRow
            level={<Level value="S1" />}
            to="/tickets/SHOP-41"
            title="Checkout fails for guests with a slow voucher"
            meta={
              <>
                <span>SHOP-41</span>
                <span>Backlog</span>
                <Faces people={PEOPLE.slice(0, 2)} />
              </>
            }
            actions={
              <>
                <Button variant="outline" size="sm">
                  Review #12
                </Button>
                <Button variant="ghost" size="icon" aria-label="More actions for SHOP-41">
                  <Ellipsis aria-hidden />
                </Button>
              </>
            }
          >
            <p>
              <b>Your AI asks:</b> <q>Should the shop refuse such addresses?</q>
            </p>
          </ListRow>
          <ListRow level={<Level value="S3" />} title="Idle screen stays on after the checkout">
            <p>Bug, filed 11 d ago.</p>
          </ListRow>
          <ListRow title="Claude Code" actions={<Button variant="text">End it</Button>}>
            <p>Used 6 min ago.</p>
          </ListRow>
        </Rows>
      </div>
      <Fold title="4 more, 2 from dependencies">
        <p className="font-mono text-sm">placeOrder src/checkout/order.js:88</p>
      </Fold>
      <Fold title="Why, and by which model" note="AI guess, high confidence" open>
        <p>The basket is empty when the voucher answers late.</p>
      </Fold>
    </Block>
  );
}

const MARKED = [
  '## Cause',
  '**The sum** reads `basketTotal` before [the voucher](https://docs.example.com/voucher) is there.',
  '',
  '1. Open the cart.',
  '   - With a voucher.',
  '2. Pay.',
  '',
  '```ts',
  'const total = basket.total - voucher.value;',
  '```',
].join('\n');

function Written() {
  return (
    <Block title="Written">
      <ClampedMarkdown text={MARKED} />
    </Block>
  );
}

function Messages() {
  return (
    <Block title="Messages">
      <Hint>The first rule that fits decides.</Hint>
      <Hint tone="warning">2 error sources take in no errors.</Hint>
      <Hint tone="danger">The desk does not answer.</Hint>
      <Hint tone="good">Both error sources work.</Hint>
      <CopyBlock
        label="the 2 commands"
        value={'claude mcp add --transport http desk https://desk.example.com/mcp\nclaude mcp login desk'}
      />
      <CopyBlock label="the token" secret value="dsk_sample_7Qm2Xv9pLr4sTn8wYb3cKd6f" />
      <CopyScript
        label="What to run for Claude Code"
        name="Copy both lines"
        text={'claude mcp add --transport http desk https://desk.example.com/mcp\nclaude mcp login desk'}
      >
        Your browser opens, and you allow it.
      </CopyScript>
      <ScriptLines label="What to use, with the token" secret text="export DESK_MCP_TOKEN=dsk_sample_7Qm2Xv9p" />
      <ScriptLines label="The file .mcp.json" file text={'{\n  "mcpServers": {}\n}'} />
      <Awaits>Waiting for Claude Code.</Awaits>
    </Block>
  );
}

function Forms() {
  const [anywhere, setAnywhere] = useState(false);
  const [hides, setHides] = useState<'standard' | 'healthcare-de' | 'off'>('standard');
  const [saved, setSaved] = useState('Online shop');
  const [name, setName] = useState(saved);
  return (
    <Block title="Forms">
      <Tick checked={anywhere} onChange={setAnywhere}>
        Members may move tickets anywhere
      </Tick>
      <Tick checked onChange={() => undefined} hint="The desk drops new ones.">
        Ignore errors like this
      </Tick>
      <Tick checked={false} onChange={() => undefined} disabled>
        Release tracking is off
      </Tick>
      <Options
        label="What the desk hides"
        value={hides}
        onChange={setHides}
        options={[
          { value: 'standard', name: 'Standard', hint: 'E-mail addresses, phone and card numbers, keys.' },
          { value: 'healthcare-de', name: 'Healthcare, Germany', hint: 'Also names, dates and insurance numbers.' },
          { value: 'off', name: 'Off', hint: 'Only passwords and keys.', disabled: true },
        ]}
      />
      <div>
        <Field label="Name of the project">
          {(control) => <Input {...control} value={name} onChange={(event) => setName(event.target.value)} />}
        </Field>
        <SaveBar changed={name !== saved} onSave={() => setSaved(name)} onDiscard={() => setName(saved)} />
      </div>
      <div>
        <SaveBar changed saving onSave={() => undefined} onDiscard={() => undefined} />
      </div>
    </Block>
  );
}

function Waiting() {
  return (
    <Block title="Waiting">
      <Row>
        <Spinner label="Loading" />
        <Skeleton className="h-4 w-48" />
      </Row>
      <Wait rows={4} />
      <div data-tone="deep" className="rounded-surface bg-deep p-4">
        <Wait rows={2} />
      </div>
    </Block>
  );
}

function Marks() {
  return (
    <Block title="Marks">
      <Row>
        {LEVELS.map((level) => (
          <Level key={level} value={level} />
        ))}
      </Row>
      <Row>
        {STATUS_PALETTE.map((status) => (
          <span key={status.value} className="inline-flex items-center gap-1.5">
            <StatusDot color={status.value} />
            {status.label}
          </span>
        ))}
      </Row>
      <Row>
        <Face name="Anna Novak" kind="you" />
        <Face name="Bob Miller" />
        <Face name="acme desk" kind="desk" />
        <Faces people={PEOPLE} />
      </Row>
      <p>
        Merged <When at="2026-12-25T09:00:00.000Z" now={NOW} />.
      </p>
    </Block>
  );
}

function Panel() {
  const [pressed, setPressed] = useState(false);
  return (
    <Block title="Panel">
      <div data-tone="deep" className="flex flex-col items-start rounded-surface bg-deep p-5 text-deep-quiet">
        <Say>4 more S1 are open.</Say>
        <Sub>170 errors in 24 h.</Sub>
        <Lines>
          <Line on={pressed} short="5 yours" onClick={() => setPressed(!pressed)}>
            5 tickets are yours
          </Line>
          <Line on={false} short="23 unassigned" onClick={() => setPressed(false)}>
            23 are unassigned
          </Line>
        </Lines>
        <div className="mt-3 w-full rounded-control bg-deep-sunken px-4 py-3 font-semibold text-deep-on">
          2 checks fail on Bob's pull request.
        </div>
        <p className="mt-3 flex flex-wrap gap-4 font-semibold">
          <span className="text-deep-danger">Fix is gone</span>
          <span className="text-deep-warning">Has a question</span>
          <span className="text-deep-success">Silent for 33 h</span>
        </p>
        <span className="mt-3 rounded-full bg-deep-paper px-4 py-1.5 font-bold text-deep-ink">General</span>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="deep">Load it again</Button>
          <Button variant="deep-outline">Copy prompt</Button>
          <Button variant="text">Show all</Button>
        </div>
        <Warn className="w-full">Office logs take in no errors.</Warn>
      </div>
    </Block>
  );
}

function Answers() {
  const nothing = () => undefined;
  return (
    <Block title="The bar">
      <Row>
        <Button variant="outline" onClick={() => done('SHOP-2 is in review now.', nothing)}>
          Done
        </Button>
        <Button variant="outline" onClick={() => busy('Signing out')}>
          Busy
        </Button>
        <Button
          variant="outline"
          onClick={() => failed('Not saved.', { name: 'Try again', main: true, run: () => done('Saved.') })}
        >
          Failed
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            void ask(
              'Leave without saving?',
              { name: 'Leave', run: nothing },
              { name: 'Stay', main: true, escape: true, run: nothing },
            )
          }
        >
          Question
        </Button>
      </Row>
      <AnswerBar />
    </Block>
  );
}

function Floating() {
  return (
    <Block title="Floating">
      <Row>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">Menu</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuLabel>Move to</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem>In progress</DropdownMenuItem>
            <DropdownMenuItem disabled>Released</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline">
              <Search aria-hidden />
              Popover
            </Button>
          </PopoverTrigger>
          <PopoverContent>Saved views of this board.</PopoverContent>
        </Popover>
        <GalleryDialog />
      </Row>
    </Block>
  );
}

function GalleryDialog() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Dialog
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove this file?</DialogTitle>
            <DialogDescription>It cannot be restored.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive-solid" onClick={() => setOpen(false)}>
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function GalleryPage() {
  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-3 py-4 sm:px-4">
      <h1 className="text-lg font-semibold text-ink-strong">Components</h1>
      <Swatches />
      <Type />
      <Buttons />
      <Words />
      <Menus />
      <Fields />
      <Choices />
      <Forms />
      <Lists />
      <Marks />
      <Messages />
      <Written />
      <Feedback />
      <Waiting />
      <Panel />
      <Answers />
      <Floating />
    </main>
  );
}
