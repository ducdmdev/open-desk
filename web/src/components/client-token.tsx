import type { IssuedToken } from '@web/api.ts';
import { type ClientId, type Limits, type Script, tokenScript } from '@web/client-lines.ts';
import { calls } from '@web/components/client-connect.tsx';
import {
  DEFAULT_TTL_DAYS,
  describeTokenError,
  refuseToken,
  type TokenProblems,
  tokenName,
  tokenRequest,
} from '@web/connect-model.ts';
import { useApi } from '@web/session.tsx';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { CopyScript } from '@web/ui/script-lines.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { useCopy } from '@web/ui/use-copy.ts';
import { type FormEvent, useRef, useState } from 'react';

const NO_PROBLEMS: TokenProblems = { name: null, days: null };

const NEXT: Record<ClientId, string> = {
  'claude-code': 'Run them in a terminal.',
  codex: 'Run them in a terminal. Codex needs the first line in every new one.',
  'claude-desktop': 'Put it into claude_desktop_config.json, then restart Claude Desktop.',
  other: 'The address and the header to send.',
};

export function TokenForm({
  client,
  reads,
  admin,
  onMaking,
  onMade,
}: {
  client: ClientId;
  reads: boolean;
  admin: boolean;
  onMaking: (making: boolean) => void;
  onMade: (issued: IssuedToken) => void;
}) {
  const api = useApi();
  const form = useRef<HTMLFormElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [days, setDays] = useState(String(DEFAULT_TTL_DAYS));
  const [member, setMember] = useState(false);
  const [problems, setProblems] = useState(NO_PROBLEMS);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const name = tokenName(typed, client);

  const make = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const found = refuseToken(name, days);
    setProblems(found);
    if (found.name !== null || found.days !== null) {
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>('[aria-invalid=true]')?.focus());
      return;
    }
    setBusy(true);
    setFailure(null);
    onMaking(true);
    const result = await api.createToken(tokenRequest(name, days, member));
    setBusy(false);
    onMaking(false);
    if (result.ok) onMade(result.data);
    else if (result.error.kind !== 'unauthorized') setFailure(describeTokenError(result.error));
  };

  return (
    <form
      ref={form}
      onSubmit={(event) => void make(event)}
      className="grid max-w-160 gap-4"
      noValidate
      data-testid="token-form"
    >
      {client === 'claude-desktop' ? <p className="text-ink-quiet">Claude Desktop signs in with a token.</p> : null}
      <div className="grid grid-cols-[minmax(0,1fr)_9.375rem] items-start gap-4 max-tablet:grid-cols-[minmax(0,1fr)_6.875rem]">
        <Field label="Name of the token" error={problems.name}>
          {(control) => (
            <Input
              {...control}
              value={name}
              placeholder="nightly checks"
              autoComplete="off"
              onChange={(event) => {
                setTyped(event.target.value);
                setProblems((current) => ({ ...current, name: null }));
              }}
              data-testid="token-name"
            />
          )}
        </Field>
        <Field label="Days it works" error={problems.days}>
          {(control) => (
            <Input
              {...control}
              value={days}
              inputMode="numeric"
              autoComplete="off"
              onChange={(event) => {
                setDays(event.target.value);
                setProblems((current) => ({ ...current, days: null }));
              }}
              data-testid="token-days"
            />
          )}
        </Field>
      </div>
      {admin ? (
        <Tick checked={member} onChange={setMember} hint="Otherwise it can change settings, as you can.">
          Only member rights
        </Tick>
      ) : null}
      {reads ? <Hint tone="warning">Only this address is read-only. The token itself can change things.</Hint> : null}
      {failure === null ? null : <Hint tone="danger">{failure}</Hint>}
      <div className="flex flex-wrap items-center gap-x-4.5 gap-y-2">
        <Button type="submit" className="h-11 px-5.5 text-md max-tablet:w-full" loading={busy} data-testid="token-make">
          Make token
        </Button>
        <p className="text-ink-quiet">You see it only right here.</p>
      </div>
    </form>
  );
}

function copyName({ file, text }: Script): string {
  if (file) return 'Copy text';
  return text.includes('\n') ? 'Copy both lines' : 'Copy line';
}

export function IssuedLines({
  client,
  limits,
  issued,
  onCopied,
  onStored,
}: {
  client: ClientId;
  limits: Limits;
  issued: IssuedToken;
  onCopied: () => void;
  onStored: () => void;
}) {
  const script = tokenScript(client, window.location.origin, limits, issued.plaintext);
  const { copy } = useCopy(issued.plaintext);
  const copyToken = async () => {
    if (await copy()) onCopied();
  };
  return (
    <div className="flex flex-col gap-3" data-testid="token-shown">
      <Hint tone="warning">
        This token is shown only now.{client === 'claude-desktop' ? ' Keep the file to yourself.' : ''}
      </Hint>
      <CopyScript
        key={client}
        text={script.text}
        file={script.file}
        secret
        label={`What to use for ${calls(client)}, with the token`}
        name={copyName(script)}
        onCopy={(worked) => {
          if (worked) onCopied();
        }}
        testId="token-lines"
      >
        {NEXT[client]}
      </CopyScript>
      <p className="flex flex-wrap gap-x-5.5">
        <Button variant="text" onClick={() => void copyToken()}>
          Copy only the token
        </Button>
        <Button variant="text" onClick={onStored}>
          I have stored it
        </Button>
      </p>
    </div>
  );
}
