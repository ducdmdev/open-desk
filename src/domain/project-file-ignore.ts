import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import {
  changeIgnoreRule,
  createIgnoreRule,
  deleteIgnoreRule,
  IgnoreRuleInputSchema,
  type IgnoreRuleView,
  listIgnoreRules,
  setIgnoreRuleEnabled,
} from '@desk/domain/ignore-rules.ts';
import { IGNORE_MESSAGES } from '@desk/domain/project-file-messages.ts';
import { added, changed, type Plan, removed, stays } from '@desk/domain/project-file-plan.ts';
import { type FileEntry, ignoreMatchOf } from '@desk/domain/project-file-read.ts';
import type { FileIgnoreRule } from '@desk/domain/project-file-schema.ts';
import type { ProjectRecord } from '@desk/domain/projects.ts';
import { FREE_TEXT_HINTS, type FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import { and, asc, eq, isNull } from 'drizzle-orm';

type Match = NonNullable<ReturnType<typeof ignoreMatchOf>>;

type Listed = { at: number; match: Match; reason: string | undefined; enabled: boolean | undefined };

type Paired = Listed & { existing: IgnoreRuleView | undefined };

function paired(list: readonly Listed[], current: readonly IgnoreRuleView[]): Paired[] {
  const free = [...current];
  const take = (rule: Listed, exact: boolean): IgnoreRuleView | undefined => {
    const index = free.findIndex(
      (candidate) =>
        candidate.field === rule.match.field &&
        candidate.pattern === rule.match.pattern.trim() &&
        (!exact ||
          ((rule.reason === undefined || candidate.reason === rule.reason.trim()) &&
            (rule.enabled === undefined || candidate.enabled === rule.enabled))),
    );
    return index < 0 ? undefined : free.splice(index, 1)[0];
  };
  const exact = list.map((rule) => ({ ...rule, existing: take(rule, true) }));
  return exact.map((rule) => ({ ...rule, existing: rule.existing ?? take(rule, false) }));
}

function label(rule: { field: string; pattern: string }): string {
  return `ignore rule ${rule.field} ${JSON.stringify(rule.pattern)}`;
}

function refuseText(plan: Plan, rule: Paired, failures: readonly { field: string; rule: FreeTextRule }[]): void {
  for (const failure of failures) {
    const message = failure.rule === 'not_clean' ? IGNORE_MESSAGES.notClean : FREE_TEXT_HINTS[failure.rule];
    plan.refuse(['ignore', rule.at, failure.field === 'reason' ? 'reason' : rule.match.field], message);
  }
}

async function update(plan: Plan, project: ProjectRecord, rule: Paired, existing: IgnoreRuleView): Promise<void> {
  const given = rule.reason?.trim();
  const reason = given === existing.reason ? undefined : given;
  const enabled = rule.enabled === existing.enabled ? undefined : rule.enabled;
  if (reason === undefined && enabled === undefined) return;
  const result = await changeIgnoreRule(
    plan.deps,
    { projectKey: project.key, id: existing.id, reason, enabled },
    plan.options.actor,
  );
  if (result.status === 'text_refused') {
    refuseText(plan, rule, result.failures);
    return;
  }
  if (result.status !== 'updated') throw new Error('a locked ignore rule vanished');
  if (reason !== undefined) changed(plan, `${label(existing)} reason`, existing.reason, reason);
  if (enabled !== undefined) changed(plan, `${label(existing)} enabled`, existing.enabled, enabled);
}

async function create(plan: Plan, project: ProjectRecord, rule: Paired): Promise<void> {
  if (rule.reason === undefined) {
    plan.refuse(['ignore', rule.at, 'reason'], 'is needed for a new rule');
    return;
  }
  const input = IgnoreRuleInputSchema.safeParse({ ...rule.match, reason: rule.reason });
  if (!input.success) {
    plan.refuse(['ignore', rule.at], 'the desk does not accept this rule');
    return;
  }
  const result = await createIgnoreRule(plan.deps, project.key, input.data, plan.options.actor);
  switch (result.status) {
    case 'created':
      if (rule.enabled === false) {
        await setIgnoreRuleEnabled(
          plan.deps,
          { projectKey: project.key, id: result.rule.id, enabled: false },
          plan.options.actor,
        );
      }
      added(
        plan,
        `${label(result.rule)} (reason ${JSON.stringify(result.rule.reason)}${rule.enabled === false ? ', off' : ''})`,
      );
      return;
    case 'text_refused':
      refuseText(plan, rule, result.failures);
      return;
    case 'too_many_ignore_rules':
      plan.refuse(['ignore', rule.at], IGNORE_MESSAGES.tooMany);
      return;
    case 'project_not_found':
      throw new Error('the project vanished under the projects lock');
    default:
      result satisfies never;
  }
}

export async function applyIgnore(
  plan: Plan,
  project: ProjectRecord,
  list: readonly FileEntry<FileIgnoreRule>[],
): Promise<void> {
  await plan.deps.db
    .select({ id: ignoreRules.id })
    .from(ignoreRules)
    .where(and(eq(ignoreRules.projectId, project.id), isNull(ignoreRules.deletedAt)))
    .orderBy(asc(ignoreRules.id))
    .for('no key update');
  const found = await listIgnoreRules(plan.deps, project.key);
  const current = found.status === 'ok' ? found.rules : [];
  const listed = list.flatMap(({ at, value }): Listed[] => {
    const match = ignoreMatchOf(value);
    return match === null ? [] : [{ at, match, reason: value.reason, enabled: value.enabled }];
  });
  const pairs = paired(listed, current);
  const taken = new Set(pairs.flatMap((rule) => (rule.existing === undefined ? [] : [rule.existing.id])));
  for (const extra of current.filter((rule) => !taken.has(rule.id))) {
    if (!plan.options.prune) {
      stays(plan, label(extra));
      continue;
    }
    await deleteIgnoreRule(plan.deps, { projectKey: project.key, id: extra.id }, plan.options.actor);
    removed(plan, label(extra));
  }
  for (const rule of pairs) {
    if (rule.existing === undefined) await create(plan, project, rule);
    else await update(plan, project, rule, rule.existing);
  }
}
