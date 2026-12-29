import type { TrackingRules as Saved } from '@web/api.ts';
import { useBar } from '@web/bar.ts';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { ClosedLines, ClosingLines, saysSomething } from '@web/components/tracking-effects.tsx';
import { TrackingRules } from '@web/components/tracking-rules.tsx';
import {
  blankRule,
  draftsFromRules,
  NEW_ROW,
  previewOf,
  RULE_LIMITS,
  trackingSaid,
} from '@web/release-tracking-model.ts';
import { useSession } from '@web/session.tsx';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { measuredFoot } from '@web/ui/measured-foot.ts';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useClosingPreview } from '@web/use-closing-preview.ts';
import { BESIDE, useMediaQuery } from '@web/use-media-query.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { useTrackingForm } from '@web/use-tracking-form.ts';
import { useUnderPointer } from '@web/use-under-pointer.ts';
import { Plus } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';

function Tracking({
  data,
  stale,
  update,
}: {
  data: Saved;
  stale: string | null;
  update: (change: () => Saved) => void;
}) {
  const { form, closed, trouble, edit, discard, saving } = useTrackingForm(data, update);
  const beside = useMediaQuery(BESIDE);
  const { rules } = form.values;
  const [open, setOpen] = useState<string | null>(null);
  const [seen, setSeen] = useState(form.errors);
  const [refusals, setRefusals] = useState(0);
  if (seen !== form.errors) {
    setSeen(form.errors);
    if (trouble !== null) {
      setRefusals(refusals + 1);
      setOpen(trouble.id);
    }
  }

  const under = useUnderPointer(open);
  const added = useRef(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const add = () => {
    added.current += 1;
    const id = `${NEW_ROW}${added.current}`;
    edit([...rules, blankRule(id)]);
    setOpen(id);
  };

  const preview = previewOf(draftsFromRules(data.rules), rules);
  const closing = useClosingPreview(form.dirty ? preview.rules : null, data.revision);
  const effects = <ClosingLines preview={closing} blank={preview.blank} />;
  const says = saysSomething(closing, preview.blank);
  const foot = form.dirty && !beside;

  const said = trackingSaid(rules);
  let sub: ReactNode = said.sub ?? undefined;
  if (form.dirty) sub = beside ? <output className="block">{effects}</output> : undefined;
  if (!form.dirty && closed !== null) sub = <output className="block">{<ClosedLines {...closed} />}</output>;

  return (
    <SettingsPage
      name="Release tracking"
      heading={rules.length === 0 ? 'No exceptions' : 'Exceptions'}
      note={rules.length > 1 ? 'The first rule that fits decides.' : undefined}
      say={form.dirty ? 'The rules are not saved.' : said.say}
      sub={sub}
      warnings={[stale]}
      actions={
        <Button
          ref={addButton}
          type="button"
          variant="outline"
          disabled={saving || rules.length >= RULE_LIMITS.rules}
          onClick={add}
          data-testid="tracking-add"
        >
          <Plus aria-hidden />
          Add rule
        </Button>
      }
      wide
      testId="settings-tracking"
    >
      <form
        ref={form.ref}
        noValidate
        onSubmit={form.submit}
        aria-label="Release tracking rules"
        data-testid="tracking-editor"
      >
        <TrackingRules
          rules={rules}
          open={open}
          onOpen={setOpen}
          trouble={trouble}
          refusals={refusals}
          locked={saving}
          onChange={edit}
          onEmpty={() => addButton.current?.focus()}
          keep={under.keep}
        />
        {rules.length >= RULE_LIMITS.rules ? (
          <p className="mt-2 text-ink-quiet">More than {RULE_LIMITS.rules} rules are not possible.</p>
        ) : null}
        <button type="submit" hidden />
        <div
          ref={foot ? measuredFoot : undefined}
          data-foot={foot || undefined}
          className={cn(
            foot && 'sticky bottom-0 z-sticky -mx-8 bg-surface-page px-8 max-tablet:-mx-5 max-tablet:px-5',
            foot && says && 'mt-4 border-t border-line',
          )}
        >
          {foot ? (
            <output className={cn('block text-ink-quiet', says && 'pt-3')} data-testid="tracking-effects">
              {effects}
            </output>
          ) : null}
          <SaveBar
            changed={form.dirty}
            saving={saving}
            onSave={form.save}
            onDiscard={() => {
              discard();
              setOpen(null);
            }}
          />
        </div>
      </form>
      <div aria-hidden style={{ height: under.room }} />
    </SettingsPage>
  );
}

export function DeskTrackingPage() {
  const { api } = useSession();
  const saving = useBar()?.tone === 'busy';
  const { resource, reload, update, stale } = useSettingsData(
    () => api.releaseTrackingRules(),
    'release-tracking-rules',
  );
  useAutoRefresh({ reload, paused: saving || resource.state === 'error' });
  if (resource.state === 'loading') return <SettingsWait testId="tracking-loading" />;
  if (resource.state === 'error') {
    return (
      <SettingsFailed
        name="Release tracking"
        error={resource.error}
        onRetry={() => void reload()}
        testId="tracking-error"
      />
    );
  }
  return <Tracking data={resource.data} stale={stale} update={update} />;
}
