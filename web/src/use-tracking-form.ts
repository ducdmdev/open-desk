import type { ClosingTickets, TrackingRules, TrackingRulesSaved } from '@web/api.ts';
import { compareKeys } from '@web/board-filter-model.ts';
import { describeApiError } from '@web/board-model.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import {
  checkRules,
  conflictRules,
  RULES_NAMES,
  type RuleDraft,
  type RulesRefused,
  type RulesValues,
  ruleInput,
  rulesDiffer,
  rulesRefusal,
  savedRules,
  savedSaid,
  sentText,
  type Trouble,
  troubleOf,
} from '@web/release-tracking-model.ts';
import { useSession } from '@web/session.tsx';
import { changedByOf, notSaved, passing } from '@web/settings-save-model.ts';
import { useClosingQuestion } from '@web/use-closing-question.ts';
import { type Save, type SettingsForm, useSettingsForm } from '@web/use-settings-form.ts';
import { useRef, useState } from 'react';

type Closed = { closed: string[]; failed: string[] };

type Sent =
  | { status: 'saved'; data: TrackingRulesSaved }
  | { status: 'closes'; closing: ClosingTickets }
  | { status: 'stale'; by: string | null; theirs: TrackingRules }
  | { status: 'refused'; refused: RulesRefused }
  | { status: 'failed'; message: string }
  | { status: 'held' };

type Update = (change: () => TrackingRules) => void;

export function useTrackingForm(data: TrackingRules, update: Update) {
  const { api } = useSession();
  const [closed, setClosed] = useState<Closed | null>(null);
  const [writing, setWriting] = useState(false);
  const [refused, setRefused] = useState<Trouble | null>(null);
  const latest = useRef<SettingsForm<RulesValues, string> | null>(null);
  const drafted = () => sentText(latest.current?.values.rules ?? []);
  const closing = useClosingQuestion(() => JSON.stringify([drafted(), data.revision]));

  const read = ({ rules, revision }: TrackingRules) => update(() => ({ rules, revision }));

  const taken = (saved: TrackingRulesSaved) => {
    read(saved);
    const none = saved.closed.length + saved.failed.length === 0;
    const keys = saved.closed.map((entry) => entry.key).sort(compareKeys);
    setClosed(none ? null : { closed: keys, failed: [...saved.failed].sort(compareKeys) });
  };

  const send = async (rules: readonly RuleDraft[], revision: string, closeTickets: boolean): Promise<Sent> => {
    const sent = rules.map(ruleInput);
    const result = await api.putReleaseTrackingRules({ revision, rules: sent, closeTickets });
    if (result.ok) return { status: 'saved', data: result.data };
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: describeApiError(error) };
    const closing = error.kind === 'request_failed' ? error.detail?.closing : undefined;
    if (closing !== undefined) return { status: 'closes', closing };
    const theirs = conflictRules(error);
    if (theirs !== null) return { status: 'stale', by: changedByOf(error), theirs };
    return { status: 'refused', refused: rulesRefusal(error, rules) };
  };

  const askToClose = (values: RulesValues, revision: string, tickets: ClosingTickets, since: string) => {
    const close = () => changeAtOnce(() => write(values, revision, true, since), closing.offer);
    closing.put(tickets, close, { since, again: () => latest.current?.save() });
  };

  const write = async (
    values: RulesValues,
    revision: string,
    closeTickets: boolean,
    asked: string | null,
  ): Promise<ChangeAnswer> => {
    if (asked !== null && closing.now() !== asked) {
      latest.current?.save();
      return { status: 'held' };
    }
    const since = closing.now();
    setWriting(true);
    const sent = await send(values.rules, revision, closeTickets);
    setWriting(false);
    switch (sent.status) {
      case 'saved': {
        const form = latest.current;
        const untouched = form !== null && sentText(form.values.rules) === sentText(values.rules);
        form?.adopt(savedRules(sent.data));
        if (untouched) form.discard();
        taken(sent.data);
        return { status: 'done', said: savedSaid(sent.data.closed.length) };
      }
      case 'closes':
        askToClose(values, revision, sent.closing, since);
        return { status: 'held' };
      case 'stale': {
        read(sent.theirs);
        latest.current?.adopt(savedRules(sent.theirs));
        const held = drafted();
        const mine = () => (drafted() === held ? values : (latest.current?.values ?? values));
        return {
          status: 'stale',
          by: sent.by,
          mine: () => write(mine(), sent.theirs.revision, false, null),
          theirs: () => latest.current?.discard(),
        };
      }
      case 'refused':
        return { status: 'failed', message: notSaved(sent.refused.problem), again: false };
      case 'failed':
        return { status: 'failed', message: notSaved(sent.message), again: true };
      case 'held':
        return { status: 'held' };
      default:
        return sent satisfies never;
    }
  };

  const save: Save<RulesValues, string> = async (values, _, revision) => {
    const since = closing.now();
    const sent = await send(values.rules, revision, false);
    switch (sent.status) {
      case 'saved':
        taken(sent.data);
        return { status: 'saved', saved: savedRules(sent.data) };
      case 'closes':
        askToClose(values, revision, sent.closing, since);
        return { status: 'held' };
      case 'stale':
        read(sent.theirs);
        return { status: 'stale', by: sent.by, theirs: savedRules(sent.theirs) };
      case 'refused': {
        const { trouble, problem } = sent.refused;
        setRefused(trouble);
        return { status: 'refused', errors: trouble === null ? {} : { rules: trouble.text }, problem };
      }
      case 'failed':
        return { status: 'failed', message: sent.message };
      case 'held':
        return { status: 'held' };
      default:
        return sent satisfies never;
    }
  };

  const form = useSettingsForm<RulesValues, string>({
    page: 'Release tracking',
    current: savedRules(data),
    names: RULES_NAMES,
    check: checkRules,
    save,
    changed: rulesDiffer,
  });
  latest.current = form;

  const trouble = form.errors.rules === undefined ? null : (troubleOf(form.values.rules) ?? refused);

  const edit = (rules: RuleDraft[]) => {
    form.set({ rules });
    setClosed(null);
  };

  const discard = () => {
    closing.drop();
    form.discard();
  };

  return { form, closed, trouble, edit, discard, saving: form.saving || writing };
}
