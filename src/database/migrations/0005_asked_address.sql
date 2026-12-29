ALTER TABLE "oauth_authorizations" ADD COLUMN "asked_read_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD COLUMN "asked_project" text;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD COLUMN "asked_read_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "oauth_grants" SET "asked_project" = "oauth_authorizations"."asked_project"
FROM "oauth_authorizations"
WHERE "oauth_authorizations"."grant_id" = "oauth_grants"."id";