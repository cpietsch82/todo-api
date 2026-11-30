import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");
const LAST_MIGRATION_BEFORE_TIMESTAMPTZ = 14;
const PROBE_USER_ID = "00000000-0000-4000-8000-000000000001";

/**
 * 0015 turns every timestamp into timestamptz. The existing values were written as UTC, so they have to stay UTC even
 * when the migration runs in a session with another time zone (a cast without AT TIME ZONE 'UTC' would use it).
 */
describe("migration 0015_timestamptz", () => {
  let tmp: string;
  let pglite: PGlite;

  beforeAll(async () => {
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

    const db = drizzle(pglite);
    await migrate(db, { migrationsFolder: tmp });
    await pglite.exec(`
      insert into roles (name, created_at, updated_at)
        values ('tz-probe', '2026-11-27 10:00:00.123456', '2026-11-27 10:00:00.123456');
      insert into users (user_id, email, username) values ('${PROBE_USER_ID}', 'tz-probe@example.com', 'tz-probe');
      insert into refresh_tokens (user_id, token_hash, expires_at, used_at)
        values ('${PROBE_USER_ID}', 'tz-probe-unused', '2026-12-04 10:00:00', null);
    `);

    await pglite.exec("SET TIME ZONE 'Europe/Berlin'");
    await migrate(db, { migrationsFolder: MIGRATIONS });
  });

  afterAll(async () => {
    await pglite.close();
    fs.rmSync(tmp, { recursive: true });
  });

  it("should keep existing values as UTC when the migration runs in a non-UTC session", async () => {
    const { rows } = await pglite.query<{ utc: string }>(
      "select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as utc from roles where name = 'tz-probe'",
    );
    expect(rows[0].utc).toBe("2026-11-27 10:00:00.123456");
  });

  it("should keep NULL values as NULL", async () => {
    const { rows } = await pglite.query<{ usedAt: string | null; expiresAt: string }>(
      `select used_at as "usedAt", to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') as "expiresAt"
        from refresh_tokens where token_hash = 'tz-probe-unused'`,
    );
    expect(rows).toEqual([{ usedAt: null, expiresAt: "2026-12-04 10:00:00" }]);
  });
});
