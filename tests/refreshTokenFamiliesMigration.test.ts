import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");
const LAST_MIGRATION_BEFORE_FAMILIES = 15;
const PROBE_USER_ID = "00000000-0000-4000-8000-000000000002";
const FAMILY_1 = "00000000-0000-4000-8000-0000000000f1";
const FAMILY_2 = "00000000-0000-4000-8000-0000000000f2";

/**
 * 0016 gives every refresh token the start of its login (family_created_at) and a fixed order (seq).
 * Existing logins have to start at their oldest token that is still stored, not at the time of the migration.
 */
describe("migration 0016_refresh_token_families", () => {
  let tmp: string;
  let pglite: PGlite;

  beforeAll(async () => {
    // the migrations up to 0015, so the database can be filled with tokens of the old structure
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-"));
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= LAST_MIGRATION_BEFORE_FAMILIES);
    fs.mkdirSync(path.join(tmp, "meta"));
    fs.writeFileSync(path.join(tmp, "meta/_journal.json"), JSON.stringify(journal));
    for (const entry of journal.entries as { tag: string }[]) {
      fs.copyFileSync(path.join(MIGRATIONS, `${entry.tag}.sql`), path.join(tmp, `${entry.tag}.sql`));
    }
    pglite = new PGlite();

    const db = drizzle(pglite);
    await migrate(db, { migrationsFolder: tmp });
    await pglite.exec(`
      insert into users (user_id, email, username) values ('${PROBE_USER_ID}', 'family-probe@example.com', 'family-probe');
      insert into refresh_tokens (user_id, family_id, token_hash, expires_at, used_at, created_at) values
        ('${PROBE_USER_ID}', '${FAMILY_1}', 'f1-used', '2026-11-27 08:00:00+00', '2026-11-25 08:00:00+00', '2026-11-20 08:00:00+00'),
        ('${PROBE_USER_ID}', '${FAMILY_1}', 'f1-current', '2026-12-02 08:00:00+00', null, '2026-11-25 08:00:00+00'),
        ('${PROBE_USER_ID}', '${FAMILY_2}', 'f2-current', '2026-12-05 12:00:00+00', null, '2026-11-28 12:00:00+00');
    `);

    await migrate(db, { migrationsFolder: MIGRATIONS });
  });

  afterAll(async () => {
    await pglite.close();
    fs.rmSync(tmp, { recursive: true });
  });

  it("should set family_created_at to the oldest created_at of each family", async () => {
    const { rows } = await pglite.query<{ tokenHash: string; familyCreatedAt: string }>(
      `select token_hash as "tokenHash",
          to_char(family_created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') as "familyCreatedAt"
        from refresh_tokens order by token_hash`,
    );

    expect(rows).toEqual([
      { tokenHash: "f1-current", familyCreatedAt: "2026-11-20 08:00:00" },
      { tokenHash: "f1-used", familyCreatedAt: "2026-11-20 08:00:00" },
      { tokenHash: "f2-current", familyCreatedAt: "2026-11-28 12:00:00" },
    ]);
  });

  it("should give every existing token a distinct seq", async () => {
    const { rows } = await pglite.query<{ distinctSeq: number; missingSeq: number }>(
      `select count(distinct seq)::int as "distinctSeq", count(*) filter (where seq is null)::int as "missingSeq"
        from refresh_tokens`,
    );

    expect(rows[0]).toEqual({ distinctSeq: 3, missingSeq: 0 });
  });
});
