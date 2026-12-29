import type { IssuedSourceToken, SourceKindView } from '@web/api.ts';
import { done, failed } from '@web/bar.ts';
import { SendWays } from '@web/components/send-ways.tsx';
import { describeSourceError } from '@web/error-sources-model.ts';
import { useSession } from '@web/session.tsx';
import type { SourceValues } from '@web/source-form-model.ts';
import {
  COLLECTOR_START,
  collectorEnv,
  collectorSettings,
  pushAddress,
  pushUrl,
  testErrorMessage,
} from '@web/source-lines-model.ts';
import { Button } from '@web/ui/button.tsx';
import { CopyBlock } from '@web/ui/copy-block.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { type ReactNode, useEffect, useRef, useState } from 'react';

const FOCUS_AFTER_MS = 60;

export function PasteLines({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="font-semibold text-ink-strong">{title}</h3>
      {note === undefined ? null : <p className="text-ink-quiet">{note}</p>}
      <div className="mt-1.75">{children}</div>
    </div>
  );
}

function CollectorFile({ sourceKey, values, token }: { sourceKey: string; values: SourceValues; token: string }) {
  const file = collectorEnv(window.location.origin, sourceKey, collectorSettings(values), token, values.services ?? '');
  return (
    <>
      <PasteLines
        title="Fill deploy/collector.env next to your logs"
        note="That machine needs a checkout of the desk. Replace what stands in angle brackets. Empty the line of a store you lack."
      >
        <CopyBlock value={file} label="these settings" secret testId="collector-env" />
      </PasteLines>
      <PasteLines title="Start it there">
        <CopyBlock value={COLLECTOR_START} label="the start command" testId="collector-start" />
      </PasteLines>
    </>
  );
}

function TestError({
  issued,
  name,
  enabled,
  onSwitchOn,
}: {
  issued: IssuedSourceToken;
  name: string;
  enabled: boolean;
  onSwitchOn: (() => void) | undefined;
}) {
  const { api } = useSession();
  const [busy, setBusy] = useState(false);

  const send = async () => {
    if (!enabled && onSwitchOn !== undefined) {
      failed('The desk refused it: it is off.', { name: 'Switch it on', main: true, run: onSwitchOn });
      return;
    }
    setBusy(true);
    const protocol = issued.otlpEnv == null ? 'http' : 'otlp';
    const result = await api.sendTestError(issued.token, protocol, testErrorMessage(name));
    setBusy(false);
    if (result.ok) done('The desk took it.');
    else failed(`Not sent. ${describeSourceError(result.error)}`, { name: 'Try again', main: true, run: send });
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
      <Button type="button" variant="outline" loading={busy} onClick={() => void send()} data-testid="send-test-error">
        Send test error
      </Button>
      <p className="min-w-60 flex-1 text-ink-quiet">The desk sends it for you. It becomes a real ticket.</p>
    </div>
  );
}

export function IssuedSourceBlock({
  issued,
  source,
  kind,
  onStored,
  onSwitchOn,
  testable = true,
}: {
  issued: IssuedSourceToken;
  source: { key: string; name: string; enabled: boolean; values: SourceValues };
  kind: SourceKindView | undefined;
  onStored?: (() => void) | undefined;
  onSwitchOn?: (() => void) | undefined;
  testable?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { curl, otlpEnv } = issued;
  const sends = curl != null || otlpEnv != null;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (document.activeElement === document.body) box.current?.focus({ preventScroll: true });
    }, FOCUS_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div ref={box} tabIndex={-1} className="mt-4 flex flex-col gap-5.5 outline-none" data-testid="issued-source-token">
      <Hint tone="warning">Copy the token now. You see it only right here.</Hint>
      <PasteLines title="Token">
        <CopyBlock value={issued.token} label="the token" secret testId="issued-source-token-value" />
      </PasteLines>
      {curl == null ? null : (
        <SendWays
          address={pushAddress(curl) ?? pushUrl(window.location.origin)}
          token={issued.token}
          testId="issued-source-curl"
        />
      )}
      {otlpEnv == null ? null : (
        <PasteLines title="Set 3 variables in your program">
          <CopyBlock value={otlpEnv} label="these lines" secret testId="issued-source-otlp" />
        </PasteLines>
      )}
      {sends || kind?.heartbeat !== true ? null : (
        <CollectorFile sourceKey={source.key} values={source.values} token={issued.token} />
      )}
      {sends && testable ? (
        <TestError issued={issued} name={source.name} enabled={source.enabled} onSwitchOn={onSwitchOn} />
      ) : null}
      {onStored === undefined ? null : (
        <Button type="button" className="self-start" onClick={onStored} data-testid="issued-source-dismiss">
          I have stored it
        </Button>
      )}
    </div>
  );
}
