import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");
const LAST_MIGRATION_BEFORE_TIMESTAMPTZ = 14;

/**
 * 0015 turns every timestamp into timestamptz. The existing values were written as UTC, so they have to stay UTC even
 * when the migration runs in a session with another time zone (a cast without AT TIME ZONE 'UTC' would use it).
 */
describe("migration 0015_timestamptz", () => {
  let tmp: string;
  let pglite: PGlite;

  beforeAll(() => {
    // the migrations up to 0014, so the database has the old column types and can be filled with old values
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-"));
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= LAST_MIGRATION_BEFORE_TIMESTAMPTZ);
    fs.mkdirSync(path.join(tmp, "meta"));
    fs.writeFileSync(path.join(tmp, "meta/_journal.json"), JSON.stringify(journal));
    for (const entry of journal.entries as { tag: string }[]) {
      fs.copyFileSync(path.join(MIGRATIONS, `${entry.tag}.sql`), path.join(tmp, `${entry.tag}.sql`));
    }
    pglite = new PGlite();
  });

  afterAll(async () => {
    await pglite.close();
    fs.rmSync(tmp, { recursive: true });
  });

  it("should keep existing values as UTC when the migration runs in a non-UTC session", async () => {
    const db = drizzle(pglite);
    await migrate(db, { migrationsFolder: tmp });
    await pglite.exec(
      "insert into roles (name, created_at, updated_at) values ('tz-probe', '2026-11-27 10:00:00.123456', '2026-11-27 10:00:00.123456')",
    );

    await pglite.exec("SET TIME ZONE 'Europe/Berlin'");
    await migrate(db, { migrationsFolder: MIGRATIONS });

    const { rows } = await pglite.query<{ utc: string }>(
      "select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as utc from roles where name = 'tz-probe'",
    );
    expect(rows[0].utc).toBe("2026-11-27 10:00:00.123456");
  });
});
