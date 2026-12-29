import type { IssuedSourceToken, ListedErrorSource, SourceKindView, SourceTokenView } from '@web/api.ts';
import { busy, failed, inTurn, settle } from '@web/bar.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  describeSourceError,
  expiryIn,
  hasRoomForToken,
  isPublic,
  lateSentences,
  replacesSentence,
  tokenSentence,
  tokenTerms,
  unusedToken,
} from '@web/error-sources-model.ts';
import { TOKEN_QUESTION } from '@web/first-run-model.ts';
import { focusAfterRemoval } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { notSaved, passing } from '@web/settings-save-model.ts';
import { refusedValues } from '@web/source-form-model.ts';
import { Button } from '@web/ui/button.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@web/ui/dropdown-menu.tsx';
import { Row, Rows } from '@web/ui/row.tsx';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';

const TOKEN_HEADING = '[data-testid="source-tokens"] h3';

function TokenRow({ token, onRevoke }: { token: SourceTokenView; onRevoke: (from: HTMLElement) => void }) {
  const now = nowIso();
  const late = lateSentences(token, now);
  return (
    <Row
      data-testid="source-token"
      title={<span className="font-mono font-medium">{token.prefix}…</span>}
      actions={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Revoke ${token.prefix}`}
          onClick={(event) => onRevoke(event.currentTarget)}
          data-testid="source-token-revoke"
        >
          Revoke
        </Button>
      }
    >
      <p data-testid="source-token-text">
        {tokenSentence(token, now)}
        {late === null ? null : (
          <>
            {' '}
            <span className="text-warning-ink">{late[0]}</span>
          </>
        )}
      </p>
      {late === null ? null : (
        <p className="text-warning-ink" data-testid="source-token-warning">
          {late[1]}
        </p>
      )}
    </Row>
  );
}

export function SourceTokens({
  projectKey,
  source,
  kind,
  onMade,
  onChanged,
}: {
  projectKey: string;
  source: ListedErrorSource;
  kind: SourceKindView;
  onMade: (issued: IssuedSourceToken) => void;
  onChanged: () => void;
}) {
  const { api } = useSession();
  const tokens = source.tokens ?? [];
  const now = nowIso();
  const spare = unusedToken(tokens, now);
  const plural = tokens.length > 1 ? 's' : '';
  const question = useQuestionAbout((id) => String(tokens.some((token) => token.id === id)));
  const [making, setMaking] = useState(false);
  useUnsaved(making, TOKEN_QUESTION);

  const make = async (days: number | null): Promise<void> => {
    const result = await api.createSourceToken(projectKey, source.key, expiryIn(days, nowIso()), spare !== null);
    setMaking(false);
    if (result.ok) {
      settle();
      onMade(result.data);
      onChanged();
      return;
    }
    const { error } = result;
    if (error.kind === 'unauthorized') {
      settle();
      return;
    }
    const why = refusedValues(error, kind).errors.expiresAt ?? describeSourceError(error);
    const again = passing(error) ? [{ name: 'Try again', main: true, run: () => start(days) }] : [];
    failed(notSaved(why), ...again);
    onChanged();
  };
  const start = (days: number | null) => {
    setMaking(true);
    inTurn(() => {
      busy('Saving');
      void make(days);
    });
  };

  const revoke = async (token: SourceTokenView, refocus: () => void): Promise<ChangeAnswer> => {
    const result = await api.revokeSourceToken(projectKey, source.key, token.id);
    if (result.ok) {
      refocus();
      onChanged();
      return { status: 'done', said: `${token.prefix} is revoked.` };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    onChanged();
    return { status: 'failed', message: notSaved(describeSourceError(error)), again: passing(error) };
  };
  const askToRevoke = (token: SourceTokenView, from: HTMLElement) => {
    const refocus = focusAfterRemoval(from, TOKEN_HEADING);
    question.put({
      text: `Programs with ${token.prefix} are refused from now on.`,
      subject: token.id,
      yes: { name: 'Revoke it', run: () => changeAtOnce(() => revoke(token, refocus)) },
      no: { name: 'Keep it', main: true, escape: true, run: () => undefined },
    });
  };

  return (
    <section data-testid="source-tokens">
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="text-lg font-bold text-ink-strong">
          {isPublic(source) ? 'Public token' : 'Token'}
          {plural}
        </h3>
        {hasRoomForToken(tokens, now) ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" data-testid="source-token-new">
                Make token
                <ChevronDown aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup label={replacesSentence(spare)}>
                {tokenTerms(kind.heartbeat !== true, now).map((term) => (
                  <DropdownMenuItem key={term.name} onSelect={() => start(term.days)}>
                    {term.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <p className="text-ink-quiet" data-testid="source-tokens-full">
            Revoke a token to make another.
          </p>
        )}
      </div>
      {tokens.length === 0 ? null : (
        <Rows aria-label={`Tokens of ${source.displayName}`}>
          {tokens.map((token) => (
            <TokenRow key={token.id} token={token} onRevoke={(from) => askToRevoke(token, from)} />
          ))}
        </Rows>
      )}
    </section>
  );
}
