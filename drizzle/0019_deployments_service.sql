CREATE TYPE "public"."deployment_service" AS ENUM('api', 'frontend');--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "service" "deployment_service" DEFAULT 'api' NOT NULL;