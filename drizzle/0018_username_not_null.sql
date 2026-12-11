-- The column still had the type of the former "name" column (varchar(255), nullable), the api only accepts usernames
-- of 3 to 50 characters. Fails on purpose if an older user breaks that, usernames are never cut or filled silently.
-- Check before the deploy:
--   SELECT user_id, username FROM users WHERE username IS NULL OR length(username) > 50;
ALTER TABLE "users" ALTER COLUMN "username" SET DATA TYPE varchar(50);--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "username" SET NOT NULL;
