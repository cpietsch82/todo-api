ALTER TABLE "todo_comment_mentions" ADD COLUMN "seen_at" timestamp with time zone;--> statement-breakpoint
-- mentions that exist before this update count as seen, so that not all of them show up as new afterwards
UPDATE "todo_comment_mentions" SET "seen_at" = now();--> statement-breakpoint
CREATE INDEX "idx_todo_comment_mentions_unseen" ON "todo_comment_mentions" USING btree ("user_id") WHERE "todo_comment_mentions"."seen_at" IS NULL;
