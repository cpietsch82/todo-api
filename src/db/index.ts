import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import env from "../../env";
import { logger } from "@/utils/logger";

const connectionString = env.DATABASE_URL;

// For Queries
const client = postgres(connectionString);
export const db = drizzle(client, { schema });

/** a running transaction, as db.transaction passes it to its callback */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** the database or a running transaction: for reads and writes that may take part in the transaction of the caller */
export type DbExecutor = typeof db | DbTransaction;

// For Migrations
export const migrationClient = postgres(connectionString, { max: 1 });

/**
 * Verifies the database connection by running a lightweight probe query.
 * Retries up to `retries` times with `delayMs` milliseconds between attempts.
 * Throws an error if the database is not reachable after all retries.
 */
export async function waitForDatabase(retries = 5, delayMs = 2000): Promise<void> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await db.execute(sql`SELECT 1`);
      logger.info("Database connection established")
      return;
    } catch (error: unknown) {
      if (attempt === retries) {
        throw new Error(
          `Database not reachable after ${retries} attempt(s). Last error: ${error instanceof Error ? error.message : String(error)}`, {cause: error},
        );
      }
      logger.warn(`[DB] Connection attempt ${attempt}/${retries} failed — retrying in ${delayMs}ms...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
