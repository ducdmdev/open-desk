ALTER TABLE "projects" ADD COLUMN "repo_issues" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "issue_labels" text[] DEFAULT '{}'::text[] NOT NULL;