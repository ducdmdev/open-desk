ALTER TYPE "public"."notification_kind" ADD VALUE 'asked';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'answered';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'attached';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'reopened';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'released';--> statement-breakpoint
ALTER TYPE "public"."ticket_comment_kind" ADD VALUE 'question';--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "actor_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "environment_name" text;--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD COLUMN "asked_user_id" text;--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD COLUMN "answers_comment_id" text;--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD CONSTRAINT "ticket_comments_asked_user_id_users_id_fk" FOREIGN KEY ("asked_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD CONSTRAINT "ticket_comments_answers_comment_id_ticket_comments_id_fk" FOREIGN KEY ("answers_comment_id") REFERENCES "public"."ticket_comments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_read_idx" ON "notifications" USING btree ("recipient_user_id","created_at","id") WHERE "notifications"."read_at" IS NOT NULL AND "notifications"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ticket_comments_kind_idx" ON "ticket_comments" USING btree ("kind","ticket_id");--> statement-breakpoint
CREATE INDEX "ticket_comments_answers_idx" ON "ticket_comments" USING btree ("answers_comment_id") WHERE "ticket_comments"."answers_comment_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_actor_unless_the_desk" CHECK ("notifications"."actor_user_id" IS NOT NULL OR "notifications"."kind"::text IN ('reopened', 'released'));--> statement-breakpoint
ALTER TABLE "ticket_comments" ADD CONSTRAINT "ticket_comments_only_a_question_asks" CHECK ("ticket_comments"."asked_user_id" IS NULL OR "ticket_comments"."kind"::text = 'question');