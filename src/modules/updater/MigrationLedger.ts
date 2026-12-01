import { count } from "drizzle-orm";
import { pgSchema, serial } from "drizzle-orm/pg-core";
import { db } from "@/db";

// the table in which drizzle notes every applied migration (see src/db/migrate.ts)
const migrationsTable = pgSchema("drizzle").table("__drizzle_migrations", { id: serial("id") });

/** How many database migrations are applied. The updater compares it before and after starting a new version. */
export interface MigrationLedger {
  countApplied(): Promise<number>;
}

export class DrizzleMigrationLedger implements MigrationLedger {
  /** a database on which the api never ran has no such table yet, that counts as none */
  async countApplied(): Promise<number> {
    try {
      const [{ value }] = await db.select({ value: count() }).from(migrationsTable);
      return value;
    } catch (error) {
      if (isUndefinedTable(error)) return 0;
      throw error;
    }
  }
}

function isUndefinedTable(error: unknown): boolean {
  // postgres: 42P01 undefined_table; drizzle wraps the driver error as cause
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    if ((current as { code?: unknown }).code === "42P01") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
