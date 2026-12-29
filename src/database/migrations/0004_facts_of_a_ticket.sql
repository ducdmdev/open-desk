ALTER TABLE "pull_evidence" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "pull_evidence" ADD COLUMN "author_login" text;--> statement-breakpoint
ALTER TABLE "pull_evidence" ADD COLUMN "pull_fetched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_evidence" ADD COLUMN "failing_checks" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "github_created_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "ticket_history_title_writer_idx" ON "ticket_history" USING btree ("ticket_id","created_at") WHERE "ticket_history"."field" in ('title', 'created');