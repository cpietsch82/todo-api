import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import * as schema from "@/db/schema";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");

/**
 * The tables of the public schema as postgres describes them. Postgres writes defaults, constraints and indexes
 * in one form, no matter how the sql that created them was written.
 */
async function describeDatabase(pglite: PGlite) {
  const query = async (sql: string) => (await pglite.query<Record<string, unknown>>(sql)).rows;

  return {
    enums: await query(`
      select t.typname as name, string_agg(e.enumlabel, ',' order by e.enumsortorder) as labels
      from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public' group by t.typname order by t.typname`),
    columns: await query(`
      select table_name, column_name, data_type, udt_name, character_maximum_length, is_nullable, column_default,
             is_identity, identity_generation
      from information_schema.columns where table_schema = 'public' order by table_name, column_name`),
    constraints: await query(`
      select c.conrelid::regclass::text as table_name, c.conname as name, pg_get_constraintdef(c.oid) as definition
      from pg_constraint c join pg_namespace n on n.oid = c.connamespace
      where n.nspname = 'public' and c.contype <> 'n' order by 1, 2`),
    indexes: await query(`
      select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2`),
  };
}

/**
 * `npm run db:generate` compares the schema with the snapshot of the newest migration. Without that snapshot,
 * or with a snapshot that does not match the database, it writes a migration with changes that already exist.
 * A migration written by hand therefore needs the snapshot as well, and schema, snapshot and database have to agree.
 */
describe("drizzle snapshot", () => {
  it("has a snapshot for the newest migration that matches the schema", async () => {
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"));
    const newest = journal.entries.at(-1) as { idx: number; tag: string };
    const snapshotFile = path.join(MIGRATIONS, "meta", `${String(newest.idx).padStart(4, "0")}_snapshot.json`);

    expect(fs.existsSync(snapshotFile), `snapshot of ${newest.tag} is missing`).toBe(true);

    const snapshot = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
    const statements = await generateMigration(snapshot, generateDrizzleJson(schema, snapshot.id));

    expect(statements).toEqual([]);
  });

  describe("database after all migrations", () => {
    let migrated: PGlite;
    let fromSchema: PGlite;

    beforeAll(async () => {
      migrated = new PGlite();
      await migrate(drizzle(migrated), { migrationsFolder: MIGRATIONS });

      // the same tables, created straight from the schema
      fromSchema = new PGlite();
      for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema))) {
        await fromSchema.exec(statement);
      }
    });

    afterAll(async () => {
      await migrated.close();
      await fromSchema.close();
    });

    it("matches the schema", async () => {
      expect(await describeDatabase(migrated)).toEqual(await describeDatabase(fromSchema));
    });
  });
});
