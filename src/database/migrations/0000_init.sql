CREATE TYPE "public"."error_event_kind" AS ENUM('log', 'span');--> statement-breakpoint
CREATE TYPE "public"."github_mirror_bootstrap_state" AS ENUM('open_pass', 'closed_pass', 'done');--> statement-breakpoint
CREATE TYPE "public"."github_mirror_resource" AS ENUM('issues', 'pulls');--> statement-breakpoint
CREATE TYPE "public"."github_issue_state" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."ignore_rule_field" AS ENUM('service', 'operation', 'message', 'environment');--> statement-breakpoint
CREATE TYPE "public"."lesson_feedback" AS ENUM('correct', 'partly', 'wrong');--> statement-breakpoint
CREATE TYPE "public"."lesson_verdict" AS ENUM('confirmed', 'partial', 'missed', 'no_fix_pr', 'no_prediction');--> statement-breakpoint
CREATE TYPE "public"."notification_kind" AS ENUM('assigned', 'commented', 'moved');--> statement-breakpoint
CREATE TYPE "public"."privacy_profile" AS ENUM('off', 'standard', 'healthcare-de');--> statement-breakpoint
CREATE TYPE "public"."pull_ci_verdict" AS ENUM('success', 'failure', 'pending', 'none');--> statement-breakpoint
CREATE TYPE "public"."pull_request_state" AS ENUM('draft', 'open', 'merged', 'closed');--> statement-breakpoint
CREATE TYPE "public"."pull_review_decision" AS ENUM('approved', 'changes_requested', 'none');--> statement-breakpoint
CREATE TYPE "public"."release_tracking_outcome" AS ENUM('tracked', 'untracked');--> statement-breakpoint
CREATE TYPE "public"."ticket_attachment_state" AS ENUM('uploading', 'ready', 'deleting', 'sweeping', 'deleted', 'failed');--> statement-breakpoint
CREATE TYPE "public"."comment_author_kind" AS ENUM('user', 'agent', 'github', 'system');--> statement-breakpoint
CREATE TYPE "public"."ticket_comment_kind" AS ENUM('comment', 'feedback');--> statement-breakpoint
CREATE TYPE "public"."ticket_fix_source" AS ENUM('close_commit', 'cross_reference', 'manual', 'backport', 'pr_link');--> statement-breakpoint
CREATE TYPE "public"."history_actor_kind" AS ENUM('user', 'system', 'agent', 'github');--> statement-breakpoint
CREATE TYPE "public"."history_via" AS ENUM('ui', 'mcp', 'api', 'job', 'github');--> statement-breakpoint
CREATE TYPE "public"."ticket_link_kind" AS ENUM('pr', 'issue', 'commit', 'trace');--> statement-breakpoint
CREATE TYPE "public"."ticket_relation_kind" AS ENUM('parent', 'blocked_by');--> statement-breakpoint
CREATE TYPE "public"."release_tracking" AS ENUM('auto', 'tracked', 'untracked');--> statement-breakpoint
CREATE TYPE "public"."ticket_priority" AS ENUM('P1', 'P2', 'P3', 'P4');--> statement-breakpoint
CREATE TYPE "public"."ticket_severity" AS ENUM('S1', 'S2', 'S3', 'S4');--> statement-breakpoint
CREATE TYPE "public"."ticket_source" AS ENUM('error', 'github', 'desk');--> statement-breakpoint
CREATE TYPE "public"."ticket_type" AS ENUM('bug', 'feature', 'task');--> statement-breakpoint
CREATE TYPE "public"."triage_confidence" AS ENUM('high', 'medium', 'low');--> statement-breakpoint
CREATE TYPE "public"."triage_run_status" AS ENUM('running', 'succeeded', 'failed', 'skipped_budget', 'timed_out', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."triage_trigger" AS ENUM('new', 'regression', 'manual');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('admin', 'member', 'collector');--> statement-breakpoint
CREATE TYPE "public"."board_visibility" AS ENUM('column', 'archive');--> statement-breakpoint
CREATE TYPE "public"."workflow_category" AS ENUM('open', 'active', 'done');--> statement-breakpoint
CREATE TYPE "public"."workflow_lifecycle_role" AS ENUM('fix_merged', 'deployed', 'in_review', 'released');--> statement-breakpoint
CREATE TABLE "api_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"error_source_id" text,
	"oauth_grant_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "api_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "collector_states" (
	"id" text PRIMARY KEY NOT NULL,
	"error_source_id" text NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"collector_version" text NOT NULL,
	"interval_ms" integer NOT NULL,
	"sources" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "environment_episodes" (
	"id" text PRIMARY KEY NOT NULL,
	"release_environment_id" text NOT NULL,
	"version" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by_episode_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "environment_episodes_seen_in_order" CHECK ("environment_episodes"."last_seen_at" >= "environment_episodes"."first_seen_at"),
	CONSTRAINT "environment_episodes_successor_needs_end" CHECK ("environment_episodes"."ended_by_episode_id" IS NULL OR "environment_episodes"."ended_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "environment_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"release_environment_id" text NOT NULL,
	"version" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "error_events" (
	"id" text PRIMARY KEY NOT NULL,
	"error_source_id" text NOT NULL,
	"source" text NOT NULL,
	"natural_key" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"service" text NOT NULL,
	"service_version" text,
	"environment" text,
	"level" text,
	"kind" "error_event_kind" NOT NULL,
	"operation" text,
	"error_code" text,
	"exception_type" text,
	"failure_kind" text,
	"setup_step" text,
	"message_redacted" text NOT NULL,
	"frames" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trace_id" text,
	"span_id" text,
	"covered_span_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"ancestor_span_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"fingerprint_id" text,
	"report_hash" text,
	"counted" boolean DEFAULT true NOT NULL,
	"raw_digest" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "error_events_natural_key_unique" UNIQUE("natural_key"),
	CONSTRAINT "error_events_source_name" CHECK ("error_events"."source" ~ '^[a-z][a-z0-9_-]{0,31}$')
);
--> statement-breakpoint
CREATE TABLE "error_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"key" text NOT NULL,
	"display_name" text NOT NULL,
	"kind" text NOT NULL,
	"settings" jsonb NOT NULL,
	"environment" text NOT NULL,
	"services" text[] DEFAULT '{}'::text[] NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"ignored_count" integer DEFAULT 0 NOT NULL,
	"last_ignored_at" timestamp with time zone,
	"last_ignored_reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "error_sources_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "fingerprint_aliases" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"hash" text NOT NULL,
	"fingerprint_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fingerprints" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"hash" text NOT NULL,
	"key_parts" jsonb NOT NULL,
	"error_code" text,
	"exception_type" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"environments" text[] DEFAULT '{}'::text[] NOT NULL,
	"sample_trace_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	"ticket_source_id" text,
	"ticket_opened_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "github_mirror_cursors" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"resource" "github_mirror_resource" NOT NULL,
	"since" timestamp with time zone,
	"etag" text,
	"bootstrap_state" "github_mirror_bootstrap_state" DEFAULT 'open_pass' NOT NULL,
	"bootstrap_page" integer,
	"last_run_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "github_sync_state" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"issue_node_id" text NOT NULL,
	"last_pulled_at" timestamp with time zone,
	"etag" text,
	"last_seen_issue_state" "github_issue_state",
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "github_sync_state_ticket_id_unique" UNIQUE("ticket_id"),
	CONSTRAINT "github_sync_state_issue_node_id_unique" UNIQUE("issue_node_id")
);
--> statement-breakpoint
CREATE TABLE "ignore_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text,
	"field" "ignore_rule_field" NOT NULL,
	"pattern" text NOT NULL,
	"reason" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"dropped_count" integer DEFAULT 0 NOT NULL,
	"last_dropped_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "issue_publications" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"last_error" text,
	"issue_number" integer NOT NULL,
	"issue_node_id" text NOT NULL,
	"repo" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "issue_publications_ticket_id_unique" UNIQUE("ticket_id")
);
--> statement-breakpoint
CREATE TABLE "lessons" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"fingerprint_ref" text,
	"service" text,
	"operation" text,
	"error_code" text,
	"exception_type" text,
	"component" text,
	"product_area" text,
	"triage_run_id" text,
	"predicted_paths" text[] DEFAULT '{}'::text[] NOT NULL,
	"predicted_area" text,
	"predicted_severity" text,
	"predicted_confidence" text,
	"fix_pr_number" integer,
	"fix_pr_title" text,
	"fix_merged_sha" text,
	"fix_paths" text[] DEFAULT '{}'::text[] NOT NULL,
	"computed_verdict" "lesson_verdict" NOT NULL,
	"human_verdict" "lesson_feedback",
	"human_note" text,
	"human_by" text,
	"human_at" timestamp with time zone,
	"verdict" "lesson_verdict" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "lessons_ticket_id_unique" UNIQUE("ticket_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"recipient_user_id" text NOT NULL,
	"ticket_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"kind" "notification_kind" NOT NULL,
	"status_name" text,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "oauth_authorizations" (
	"id" text PRIMARY KEY NOT NULL,
	"request_hash" text NOT NULL,
	"binding_hash" text NOT NULL,
	"session_id" text,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"state" text,
	"asked_project" text,
	"code_challenge" text NOT NULL,
	"request_expires_at" timestamp with time zone NOT NULL,
	"decision" text,
	"decided_at" timestamp with time zone,
	"user_id" text,
	"role" "user_role",
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_consumed_at" timestamp with time zone,
	"grant_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "oauth_authorizations_request_hash_unique" UNIQUE("request_hash"),
	CONSTRAINT "oauth_authorizations_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "oauth_clients" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"registered_from" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "oauth_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "user_role" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "oauth_refresh_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"grant_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "oauth_refresh_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "oauth_states" (
	"id" text PRIMARY KEY NOT NULL,
	"state_hash" text NOT NULL,
	"code_verifier" text NOT NULL,
	"return_to" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "oauth_states_state_hash_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"repos" text[] DEFAULT '{}'::text[] NOT NULL,
	"area_labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"work_rules" text,
	"privacy" "privacy_profile" DEFAULT 'standard' NOT NULL,
	"agent_enabled" boolean DEFAULT true NOT NULL,
	"agent_daily_usd_cap" numeric(12, 6),
	"revision" integer DEFAULT 1 NOT NULL,
	"next_number" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "pull_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"number" integer NOT NULL,
	"url" text NOT NULL,
	"state" "pull_request_state" NOT NULL,
	"head_sha" text NOT NULL,
	"referenced_issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"referenced_tickets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"closing_issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"closing_fetched_at" timestamp with time zone,
	"ci_verdict" "pull_ci_verdict",
	"ci_passed" integer,
	"ci_failed" integer,
	"ci_pending" integer,
	"ci_fetched_at" timestamp with time zone,
	"review_decision" "pull_review_decision",
	"review_approvals" integer,
	"review_changes_requested" integer,
	"review_fetched_at" timestamp with time zone,
	"refreshed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "release_containment_cache" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"sha" text NOT NULL,
	"version" text NOT NULL,
	"contained" boolean NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "release_environments" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"version_url" text,
	"version_field" text NOT NULL,
	"repo" text NOT NULL,
	"is_closing" boolean DEFAULT false NOT NULL,
	"status_id" text,
	"grace_ms" integer NOT NULL,
	"poll_interval_ms" integer NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_polled_at" timestamp with time zone,
	"last_poll_error" text,
	"last_version" text,
	"last_frontend_version" text,
	"last_backend_version" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "release_environments_closing_has_no_status" CHECK (NOT ("release_environments"."is_closing" AND "release_environments"."status_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "release_tracking_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"position" integer NOT NULL,
	"outcome" "release_tracking_outcome" NOT NULL,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"sources" "ticket_source"[] DEFAULT '{}'::ticket_source[] NOT NULL,
	"types" "ticket_type"[] DEFAULT '{}'::ticket_type[] NOT NULL,
	"repos" text[] DEFAULT '{}'::text[] NOT NULL,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "saved_board_views" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"filters" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"secret_hash" text NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"user_agent" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "sessions_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "source_cursors" (
	"id" text PRIMARY KEY NOT NULL,
	"error_source_id" text NOT NULL,
	"source" text NOT NULL,
	"watermark_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_error" text,
	"seen_keys_window" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "source_cursors_source_name" CHECK ("source_cursors"."source" ~ '^[a-z][a-z0-9_-]{0,31}$')
);
--> statement-breakpoint
CREATE TABLE "source_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"error_source_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "source_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "ticket_assignees" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "ticket_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"object_key" text NOT NULL,
	"file_name" text,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"state" "ticket_attachment_state" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"uploaded_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "ticket_attachments_size_positive" CHECK ("ticket_attachments"."size_bytes" > 0),
	CONSTRAINT "ticket_attachments_attempts_not_negative" CHECK ("ticket_attachments"."attempts" >= 0),
	CONSTRAINT "ticket_attachments_content_type" CHECK ("ticket_attachments"."content_type" IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/markdown', 'text/html', 'application/a2ui+json')),
	CONSTRAINT "ticket_attachments_deleted_has_time" CHECK ("ticket_attachments"."state" NOT IN ('deleted', 'failed') OR "ticket_attachments"."deleted_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "ticket_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"author_kind" "comment_author_kind" NOT NULL,
	"author_user_id" text,
	"body" text NOT NULL,
	"kind" "ticket_comment_kind" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "ticket_comments_user_author_has_id" CHECK ("ticket_comments"."author_kind" <> 'user' OR "ticket_comments"."author_user_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "ticket_environment_states" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"release_environment_id" text NOT NULL,
	"fix_id" text NOT NULL,
	"version" text NOT NULL,
	"deployed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "ticket_fix_coverage" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"fix_id" text NOT NULL,
	"covers_fix_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "ticket_fixes" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"merge_sha" text,
	"merged_at" timestamp with time zone,
	"source" "ticket_fix_source" NOT NULL,
	"backport_of_fix_id" text,
	"superseded_at" timestamp with time zone,
	"superseded_by" text,
	"backports_checked_at" timestamp with time zone,
	"excluded_at" timestamp with time zone,
	"excluded_by" text,
	"excluded_reason" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "ticket_history" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"actor_kind" "history_actor_kind" NOT NULL,
	"actor_user_id" text,
	"field" text NOT NULL,
	"from_value" jsonb,
	"to_value" jsonb,
	"via" "history_via" NOT NULL,
	"forced" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	CONSTRAINT "ticket_history_user_actor_has_id" CHECK ("ticket_history"."actor_kind" <> 'user' OR "ticket_history"."actor_user_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "ticket_links" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"kind" "ticket_link_kind" NOT NULL,
	"url" text NOT NULL,
	"number" integer,
	"state" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "ticket_relations" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"related_ticket_id" text NOT NULL,
	"kind" "ticket_relation_kind" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "ticket_relations_not_self" CHECK ("ticket_relations"."ticket_id" <> "ticket_relations"."related_ticket_id")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" text PRIMARY KEY NOT NULL,
	"number" integer NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"status_id" text NOT NULL,
	"severity" "ticket_severity",
	"priority" "ticket_priority",
	"assignee_user_id" text,
	"summary" text,
	"environments" text[] DEFAULT '{}'::text[] NOT NULL,
	"evidence" jsonb,
	"suspected_root_cause" text,
	"component" text,
	"reproduction" text,
	"suggested_fix" text,
	"expected_result" text,
	"acceptance_criteria" text,
	"type" "ticket_type",
	"confidence" "triage_confidence",
	"triage_model" text,
	"fingerprint_id" text,
	"canonical_ticket_id" text,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"regressed_at" timestamp with time zone,
	"github_issue_number" integer,
	"github_issue_url" text,
	"source" "ticket_source" NOT NULL,
	"github_repo" text,
	"github_labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"github_author_login" text,
	"correlation_checked_at" timestamp with time zone,
	"assignees_revision" integer DEFAULT 0 NOT NULL,
	"github_updated_at" timestamp with time zone,
	"project_id" text NOT NULL,
	"release_tracking" "release_tracking" DEFAULT 'auto' NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "tickets_key_unique" UNIQUE("key"),
	CONSTRAINT "tickets_fingerprint_id_unique" UNIQUE("fingerprint_id")
);
--> statement-breakpoint
CREATE TABLE "triage_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"ticket_id" text NOT NULL,
	"fingerprint_id" text,
	"project_id" text NOT NULL,
	"trigger" "triage_trigger" NOT NULL,
	"model" text NOT NULL,
	"status" "triage_run_status" NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT 0 NOT NULL,
	"tool_calls" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"error" text,
	"output" jsonb,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"handle" text NOT NULL,
	"display_name" text,
	"email" text,
	"role" "user_role" NOT NULL,
	"github_login" text,
	"github_id" bigint,
	"avatar_url" text,
	"disabled" boolean DEFAULT false NOT NULL,
	"internal_team" boolean DEFAULT false NOT NULL,
	"invited_at" timestamp with time zone,
	"invited_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text
);
--> statement-breakpoint
CREATE TABLE "workflow_statuses" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"category" "workflow_category" NOT NULL,
	"color" text NOT NULL,
	"is_initial" boolean DEFAULT false NOT NULL,
	"is_terminal" boolean DEFAULT false NOT NULL,
	"lifecycle_role" "workflow_lifecycle_role",
	"board_visibility" "board_visibility" DEFAULT 'column' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "workflow_statuses_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "workflow_transitions" (
	"id" text PRIMARY KEY NOT NULL,
	"from_status_id" text NOT NULL,
	"to_status_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"updated_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "workflow_transitions_distinct_statuses" CHECK ("workflow_transitions"."from_status_id" <> "workflow_transitions"."to_status_id")
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_error_source_id_error_sources_id_fk" FOREIGN KEY ("error_source_id") REFERENCES "public"."error_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_oauth_grant_id_oauth_grants_id_fk" FOREIGN KEY ("oauth_grant_id") REFERENCES "public"."oauth_grants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collector_states" ADD CONSTRAINT "collector_states_error_source_id_error_sources_id_fk" FOREIGN KEY ("error_source_id") REFERENCES "public"."error_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_episodes" ADD CONSTRAINT "environment_episodes_release_environment_fk" FOREIGN KEY ("release_environment_id") REFERENCES "public"."release_environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_episodes" ADD CONSTRAINT "environment_episodes_ended_by_episode_fk" FOREIGN KEY ("ended_by_episode_id") REFERENCES "public"."environment_episodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_versions" ADD CONSTRAINT "environment_versions_release_environment_fk" FOREIGN KEY ("release_environment_id") REFERENCES "public"."release_environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_events" ADD CONSTRAINT "error_events_error_source_id_error_sources_id_fk" FOREIGN KEY ("error_source_id") REFERENCES "public"."error_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_events" ADD CONSTRAINT "error_events_fingerprint_id_fingerprints_id_fk" FOREIGN KEY ("fingerprint_id") REFERENCES "public"."fingerprints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_sources" ADD CONSTRAINT "error_sources_project_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fingerprint_aliases" ADD CONSTRAINT "fingerprint_aliases_fingerprint_id_fingerprints_id_fk" FOREIGN KEY ("fingerprint_id") REFERENCES "public"."fingerprints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fingerprint_aliases" ADD CONSTRAINT "fingerprint_aliases_project_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fingerprints" ADD CONSTRAINT "fingerprints_project_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fingerprints" ADD CONSTRAINT "fingerprints_ticket_source_fk" FOREIGN KEY ("ticket_source_id") REFERENCES "public"."error_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_sync_state" ADD CONSTRAINT "github_sync_state_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ignore_rules" ADD CONSTRAINT "ignore_rules_project_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_publications" ADD CONSTRAINT "issue_publications_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_triage_run_id_triage_runs_id_fk" FOREIGN KEY ("triage_run_id") REFERENCES "public"."triage_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_authorizations" ADD CONSTRAINT "oauth_authorizations_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_authorizations" ADD CONSTRAINT "oauth_authorizations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_authorizations" ADD CONSTRAINT "oauth_authorizations_grant_id_oauth_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ADD CONSTRAINT "oauth_refresh_tokens_grant_id_oauth_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_environments" ADD CONSTRAINT "release_environments_project_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_environments" ADD CONSTRAINT "release_environments_status_fk" FOREIGN KEY ("status_id") REFERENCES "public"."workflow_statuses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_board_views" ADD CONSTRAINT "saved_board_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_cursors" ADD CONSTRAINT "source_cursors_error_source_id_error_sources_id_fk" FOREIGN KEY ("error_source_id") REFERENCES "public"."error_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_tokens" ADD CONSTRAINT "source_tokens_error_source_id_error_sources_id_fk" FOREIGN KEY ("error_source_id") REFERENCES "public"."error_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_assignees" ADD CONSTRAINT "ticket_assignees_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_assignees" ADD CONSTRAINT "ticket_assignees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_attachments" ADD CONSTRAINT "ticket_attachments_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_attachments" ADD CONSTRAINT "ticket_attachments_uploaded_by_user_id_users_id_fk" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD CONSTRAINT "ticket_comments_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD CONSTRAINT "ticket_comments_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_environment_states" ADD CONSTRAINT "ticket_environment_states_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_environment_states" ADD CONSTRAINT "ticket_environment_states_fix_id_ticket_fixes_id_fk" FOREIGN KEY ("fix_id") REFERENCES "public"."ticket_fixes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_environment_states" ADD CONSTRAINT "ticket_environment_states_release_environment_fk" FOREIGN KEY ("release_environment_id") REFERENCES "public"."release_environments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_fix_coverage" ADD CONSTRAINT "ticket_fix_coverage_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_fix_coverage" ADD CONSTRAINT "ticket_fix_coverage_fix_id_ticket_fixes_id_fk" FOREIGN KEY ("fix_id") REFERENCES "public"."ticket_fixes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_fix_coverage" ADD CONSTRAINT "ticket_fix_coverage_covers_fix_id_ticket_fixes_id_fk" FOREIGN KEY ("covers_fix_id") REFERENCES "public"."ticket_fixes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_fixes" ADD CONSTRAINT "ticket_fixes_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_fixes" ADD CONSTRAINT "ticket_fixes_backport_of_fix_id_ticket_fixes_id_fk" FOREIGN KEY ("backport_of_fix_id") REFERENCES "public"."ticket_fixes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_history" ADD CONSTRAINT "ticket_history_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_history" ADD CONSTRAINT "ticket_history_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_links" ADD CONSTRAINT "ticket_links_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_relations" ADD CONSTRAINT "ticket_relations_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_relations" ADD CONSTRAINT "ticket_relations_related_ticket_id_tickets_id_fk" FOREIGN KEY ("related_ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_status_id_workflow_statuses_id_fk" FOREIGN KEY ("status_id") REFERENCES "public"."workflow_statuses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_assignee_user_id_users_id_fk" FOREIGN KEY ("assignee_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_fingerprint_id_fingerprints_id_fk" FOREIGN KEY ("fingerprint_id") REFERENCES "public"."fingerprints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_canonical_ticket_id_tickets_id_fk" FOREIGN KEY ("canonical_ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_fingerprint_id_fingerprints_id_fk" FOREIGN KEY ("fingerprint_id") REFERENCES "public"."fingerprints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_from_status_id_workflow_statuses_id_fk" FOREIGN KEY ("from_status_id") REFERENCES "public"."workflow_statuses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD CONSTRAINT "workflow_transitions_to_status_id_workflow_statuses_id_fk" FOREIGN KEY ("to_status_id") REFERENCES "public"."workflow_statuses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_tokens_user_id_idx" ON "api_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "api_tokens_oauth_grant_id_idx" ON "api_tokens" USING btree ("oauth_grant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "collector_states_error_source_key" ON "collector_states" USING btree ("error_source_id");--> statement-breakpoint
CREATE INDEX "environment_episodes_environment_first_seen_idx" ON "environment_episodes" USING btree ("release_environment_id","first_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "environment_episodes_one_open_key" ON "environment_episodes" USING btree ("release_environment_id") WHERE ended_at IS NULL AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "environment_versions_environment_version_key" ON "environment_versions" USING btree ("release_environment_id","version");--> statement-breakpoint
CREATE INDEX "error_events_fingerprint_occurred_idx" ON "error_events" USING btree ("fingerprint_id","occurred_at");--> statement-breakpoint
CREATE INDEX "error_events_trace_id_idx" ON "error_events" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "error_events_source_occurred_idx" ON "error_events" USING btree ("error_source_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "fingerprint_aliases_project_hash_key" ON "fingerprint_aliases" USING btree ("project_id","hash");--> statement-breakpoint
CREATE UNIQUE INDEX "fingerprints_project_hash_key" ON "fingerprints" USING btree ("project_id","hash");--> statement-breakpoint
CREATE INDEX "fingerprints_ticket_source_idx" ON "fingerprints" USING btree ("ticket_source_id","ticket_opened_at");--> statement-breakpoint
CREATE UNIQUE INDEX "github_mirror_cursors_repo_resource_key" ON "github_mirror_cursors" USING btree ("repo","resource") WHERE "github_mirror_cursors"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "lessons_error_code_idx" ON "lessons" USING btree ("error_code");--> statement-breakpoint
CREATE INDEX "lessons_operation_idx" ON "lessons" USING btree ("operation");--> statement-breakpoint
CREATE INDEX "lessons_product_area_idx" ON "lessons" USING btree ("product_area");--> statement-breakpoint
CREATE INDEX "lessons_closed_at_idx" ON "lessons" USING btree ("closed_at");--> statement-breakpoint
CREATE INDEX "notifications_unread_idx" ON "notifications" USING btree ("recipient_user_id","created_at","id") WHERE "notifications"."read_at" IS NULL AND "notifications"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "oauth_authorizations_client_created_idx" ON "oauth_authorizations" USING btree ("client_id","created_at");--> statement-breakpoint
CREATE INDEX "oauth_authorizations_unanswered_created_idx" ON "oauth_authorizations" USING btree ("created_at") WHERE "oauth_authorizations"."grant_id" IS NULL AND "oauth_authorizations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "oauth_clients_live_created_idx" ON "oauth_clients" USING btree ("created_at") WHERE "oauth_clients"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "oauth_clients_registered_from_idx" ON "oauth_clients" USING btree ("registered_from") WHERE "oauth_clients"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "oauth_grants_user_id_idx" ON "oauth_grants" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_grants_client_id_idx" ON "oauth_grants" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_tokens_grant_id_idx" ON "oauth_refresh_tokens" USING btree ("grant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_key_key" ON "projects" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_live_name_key" ON "projects" USING btree (lower("name")) WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_one_default" ON "projects" USING btree ("is_default") WHERE is_default AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pull_evidence_repo_number_key" ON "pull_evidence" USING btree ("repo","number") WHERE "pull_evidence"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pull_evidence_url_idx" ON "pull_evidence" USING btree ("url");--> statement-breakpoint
CREATE INDEX "pull_evidence_refresh_idx" ON "pull_evidence" USING btree ("refreshed_at") WHERE "pull_evidence"."deleted_at" IS NULL AND "pull_evidence"."state" IN ('draft', 'open');--> statement-breakpoint
CREATE UNIQUE INDEX "release_containment_cache_repo_sha_version_key" ON "release_containment_cache" USING btree ("repo","sha","version");--> statement-breakpoint
CREATE UNIQUE INDEX "release_environments_live_project_key_key" ON "release_environments" USING btree ("project_id","key") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "release_environments_single_closing_key" ON "release_environments" USING btree ("project_id") WHERE is_closing AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "release_tracking_rules_live_position_key" ON "release_tracking_rules" USING btree ("position") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "saved_board_views_user_idx" ON "saved_board_views" USING btree ("user_id") WHERE "saved_board_views"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "source_cursors_error_source_source_key" ON "source_cursors" USING btree ("error_source_id","source");--> statement-breakpoint
CREATE INDEX "source_tokens_error_source_idx" ON "source_tokens" USING btree ("error_source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_assignees_ticket_user_key" ON "ticket_assignees" USING btree ("ticket_id","user_id") WHERE "ticket_assignees"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ticket_assignees_user_id_idx" ON "ticket_assignees" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_attachments_object_key_key" ON "ticket_attachments" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "ticket_attachments_ticket_id_idx" ON "ticket_attachments" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "ticket_attachments_live_ticket_idx" ON "ticket_attachments" USING btree ("ticket_id") WHERE "ticket_attachments"."state" IN ('uploading', 'ready');--> statement-breakpoint
CREATE INDEX "ticket_attachments_pending_idx" ON "ticket_attachments" USING btree ("state","created_at") WHERE "ticket_attachments"."state" IN ('uploading', 'deleting', 'sweeping');--> statement-breakpoint
CREATE INDEX "ticket_comments_ticket_id_idx" ON "ticket_comments" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "ticket_environment_states_ticket_id_idx" ON "ticket_environment_states" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_environment_states_ticket_env_fix_key" ON "ticket_environment_states" USING btree ("ticket_id","release_environment_id","fix_id");--> statement-breakpoint
CREATE INDEX "ticket_fix_coverage_ticket_id_idx" ON "ticket_fix_coverage" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_fix_coverage_fix_covers_key" ON "ticket_fix_coverage" USING btree ("fix_id","covers_fix_id");--> statement-breakpoint
CREATE INDEX "ticket_fixes_ticket_id_idx" ON "ticket_fixes" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_fixes_ticket_repo_pr_key" ON "ticket_fixes" USING btree ("ticket_id","repo","pr_number");--> statement-breakpoint
CREATE INDEX "ticket_history_ticket_created_idx" ON "ticket_history" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "ticket_links_ticket_id_idx" ON "ticket_links" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_links_ticket_url_key" ON "ticket_links" USING btree ("ticket_id","url");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_relations_edge_key" ON "ticket_relations" USING btree ("kind","ticket_id","related_ticket_id") WHERE "ticket_relations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_relations_one_parent_key" ON "ticket_relations" USING btree ("ticket_id") WHERE "ticket_relations"."kind" = 'parent' AND "ticket_relations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ticket_relations_ticket_idx" ON "ticket_relations" USING btree ("ticket_id") WHERE "ticket_relations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ticket_relations_related_idx" ON "ticket_relations" USING btree ("related_ticket_id") WHERE "ticket_relations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tickets_status_id_idx" ON "tickets" USING btree ("status_id");--> statement-breakpoint
CREATE INDEX "tickets_canonical_ticket_id_idx" ON "tickets" USING btree ("canonical_ticket_id");--> statement-breakpoint
CREATE INDEX "tickets_project_id_idx" ON "tickets" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_github_repo_issue_number_key" ON "tickets" USING btree ("github_repo","github_issue_number") WHERE "tickets"."github_issue_number" IS NOT NULL AND "tickets"."canonical_ticket_id" IS NULL AND "tickets"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "triage_runs_ticket_id_idx" ON "triage_runs" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "triage_runs_started_at_idx" ON "triage_runs" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_handle_lower_key" ON "users" USING btree (lower("handle"));--> statement-breakpoint
CREATE UNIQUE INDEX "users_github_login_lower_key" ON "users" USING btree (lower("github_login"));--> statement-breakpoint
CREATE UNIQUE INDEX "users_github_id_key" ON "users" USING btree ("github_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_statuses_single_initial_key" ON "workflow_statuses" USING btree ("is_initial") WHERE is_initial AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_statuses_single_fix_merged_key" ON "workflow_statuses" USING btree ("lifecycle_role") WHERE lifecycle_role = 'fix_merged' AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_transitions_from_to_key" ON "workflow_transitions" USING btree ("from_status_id","to_status_id");--> statement-breakpoint
CREATE FUNCTION "ticket_history_block_mutation"() RETURNS trigger AS $$
BEGIN
	RAISE EXCEPTION 'ticket_history is append-only: % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "trg_ticket_history_no_update_delete" BEFORE UPDATE OR DELETE ON "ticket_history" FOR EACH ROW EXECUTE FUNCTION "ticket_history_block_mutation"();--> statement-breakpoint
CREATE TRIGGER "trg_ticket_history_no_truncate" BEFORE TRUNCATE ON "ticket_history" FOR EACH STATEMENT EXECUTE FUNCTION "ticket_history_block_mutation"();