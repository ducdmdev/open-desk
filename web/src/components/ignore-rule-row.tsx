import type { DeskIgnoreRule, IgnoreRule } from '@web/api.ts';
import { RowMenu } from '@web/components/row-menu.tsx';
import { droppedSentence, IGNORE_PARTS } from '@web/ignore-rules-model.ts';
import { Row } from '@web/ui/row.tsx';

const capital = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

export function IgnoreRuleRow({
  rule,
  now,
  changes,
}: {
  rule: IgnoreRule | DeskIgnoreRule;
  now: string;
  changes: { onSwitch: () => void; onDelete: (from: HTMLElement | null) => void } | null;
}) {
  const dropped = droppedSentence(rule, now);
  return (
    <Row
      className="wrap-anywhere"
      data-testid="ignore-rule"
      data-enabled={rule.enabled}
      title={
        <>
          <span className="mr-0.75 font-medium text-ink-quiet">{capital(IGNORE_PARTS[rule.field].name)}</span>{' '}
          <code className="font-mono text-[0.94em] font-semibold" data-testid="ignore-rule-pattern">
            {rule.pattern}
          </code>
        </>
      }
      meta={
        <>
          {rule.enabled ? null : <span className="font-bold text-ink">Off</span>}
          {'project' in rule ? null : <span>For the whole desk.</span>}
          {dropped === null ? null : <span data-testid="ignore-rule-dropped">{dropped}</span>}
        </>
      }
      actionsClassName="max-sm:col-span-1 max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end"
      actions={
        changes === null ? undefined : (
          <RowMenu
            label={`More for the rule ${rule.pattern}`}
            testId="ignore-rule-menu"
            actions={[
              { name: rule.enabled ? 'Switch off' : 'Switch on', run: changes.onSwitch },
              { name: 'Delete', danger: true, run: changes.onDelete },
            ]}
          />
        )
      }
    >
      <p>{rule.reason}</p>
    </Row>
  );
}
