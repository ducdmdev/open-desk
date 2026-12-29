ALTER TABLE "notifications" ADD COLUMN "via" "history_via";--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "status_since" timestamp with time zone;--> statement-breakpoint
UPDATE "tickets" SET "status_since" = coalesce(
	(SELECT max("ticket_history"."created_at") FROM "ticket_history" WHERE "ticket_history"."ticket_id" = "tickets"."id" AND "ticket_history"."field" = 'status'),
	"tickets"."created_at"
);--> statement-breakpoint
ALTER TABLE "tickets" ALTER COLUMN "status_since" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "visit_last_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "previous_visit_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "ticket_comments_deleted_idx" ON "ticket_comments" USING btree ("id") WHERE "ticket_comments"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ticket_history_created_idx" ON "ticket_history" USING btree ("created_at","ticket_id");