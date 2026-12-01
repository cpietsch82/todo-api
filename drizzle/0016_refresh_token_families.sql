-- every login (token family) remembers when it started, so it can end after a fixed maximum age.
-- New tokens get now(), rotated ones take the value of the rotated token (set by the api).
ALTER TABLE "refresh_tokens" ADD COLUMN "family_created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
-- existing logins start at their oldest token that is still stored, not at the time of this migration
UPDATE "refresh_tokens" AS t SET "family_created_at" = f.first_created
  FROM (SELECT "family_id", min("created_at") AS first_created FROM "refresh_tokens" GROUP BY "family_id") AS f
  WHERE t."family_id" = f."family_id";
--> statement-breakpoint
-- a fixed order of creation, created_at alone can be equal for two tokens
ALTER TABLE "refresh_tokens" ADD COLUMN "seq" bigint GENERATED ALWAYS AS IDENTITY;
--> statement-breakpoint
CREATE INDEX "idx_refresh_tokens_family_created_at" ON "refresh_tokens" USING btree ("family_created_at");
