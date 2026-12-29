import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { apiTokens } from './schemas/api-tokens.ts';
import { collectorStates } from './schemas/collector-states.ts';
import { environmentEpisodes } from './schemas/environment-episodes.ts';
import { environmentVersions } from './schemas/environment-versions.ts';
import { errorEvents } from './schemas/error-events.ts';
import { errorSources } from './schemas/error-sources.ts';
import { fingerprintAliases } from './schemas/fingerprint-aliases.ts';
import { fingerprints } from './schemas/fingerprints.ts';
import { githubMirrorCursors } from './schemas/github-mirror-cursors.ts';
import { githubSyncState } from './schemas/github-sync-state.ts';
import { ignoreRules } from './schemas/ignore-rules.ts';
import { issuePublications } from './schemas/issue-publications.ts';
import { lessons } from './schemas/lessons.ts';
import { notifications } from './schemas/notifications.ts';
import { oauthAuthorizations } from './schemas/oauth-authorizations.ts';
import { oauthClients } from './schemas/oauth-clients.ts';
import { oauthGrants } from './schemas/oauth-grants.ts';
import { oauthRefreshTokens } from './schemas/oauth-refresh-tokens.ts';
import { oauthStates } from './schemas/oauth-states.ts';
import { projects } from './schemas/projects.ts';
import { pullEvidence } from './schemas/pull-evidence.ts';
import { releaseContainmentCache } from './schemas/release-containment-cache.ts';
import { releaseEnvironments } from './schemas/release-environments.ts';
import { releaseTrackingRules } from './schemas/release-tracking-rules.ts';
import { savedBoardViews } from './schemas/saved-board-views.ts';
import { sessions } from './schemas/sessions.ts';
import { settings } from './schemas/settings.ts';
import { sourceCursors } from './schemas/source-cursors.ts';
import { sourceTokens } from './schemas/source-tokens.ts';
import { ticketAssignees } from './schemas/ticket-assignees.ts';
import { ticketAttachments } from './schemas/ticket-attachments.ts';
import { ticketComments } from './schemas/ticket-comments.ts';
import { ticketEnvironmentStates } from './schemas/ticket-environment-states.ts';
import { ticketFixCoverage } from './schemas/ticket-fix-coverage.ts';
import { ticketFixes } from './schemas/ticket-fixes.ts';
import { ticketHistory } from './schemas/ticket-history.ts';
import { ticketLinks } from './schemas/ticket-links.ts';
import { ticketRelations } from './schemas/ticket-relations.ts';
import { tickets } from './schemas/tickets.ts';
import { triageRuns } from './schemas/triage-runs.ts';
import { users } from './schemas/users.ts';
import { workflowStatuses } from './schemas/workflow-statuses.ts';
import { workflowTransitions } from './schemas/workflow-transitions.ts';

export const deskSchema = {
  apiTokens,
  collectorStates,
  environmentEpisodes,
  environmentVersions,
  errorEvents,
  fingerprints,
  fingerprintAliases,
  githubMirrorCursors,
  githubSyncState,
  ignoreRules,
  errorSources,
  issuePublications,
  lessons,
  notifications,
  oauthAuthorizations,
  oauthClients,
  oauthGrants,
  oauthRefreshTokens,
  oauthStates,
  projects,
  pullEvidence,
  releaseContainmentCache,
  releaseEnvironments,
  releaseTrackingRules,
  savedBoardViews,
  sessions,
  settings,
  sourceCursors,
  sourceTokens,
  ticketAttachments,
  ticketAssignees,
  ticketComments,
  ticketEnvironmentStates,
  ticketFixCoverage,
  ticketFixes,
  ticketHistory,
  ticketLinks,
  ticketRelations,
  tickets,
  triageRuns,
  users,
  workflowStatuses,
  workflowTransitions,
} as const;
export type Schema = typeof deskSchema;

export type DeskDb = PostgresJsDatabase<Schema>;
