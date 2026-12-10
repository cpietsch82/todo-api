import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");
const LAST_MIGRATION_BEFORE_SEEN_AT = 16;
const USER_ID = "00000000-0000-4000-8000-000000000011";
const LIST_ID = "00000000-0000-4000-8000-0000000000a1";
const TODO_ID = "00000000-0000-4000-8000-0000000000b1";
const OLD_COMMENT_ID = "00000000-0000-4000-8000-0000000000c1";
const NEW_COMMENT_ID = "00000000-0000-4000-8000-0000000000c2";

/**
 * 0017 adds seen_at to the mentions. Mentions that exist before the update count as seen,
 * so that the start page does not show all of them as new afterwards.
 */
describe("migration 0017_mention_seen_at", () => {
  let tmp: string;
  let pglite: PGlite;

  beforeAll(async () => {
    // the migrations up to 0016, so the database can be filled with a mention of the old structure
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-"));
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= LAST_MIGRATION_BEFORE_SEEN_AT);
    fs.mkdirSync(path.join(tmp, "meta"));
    fs.writeFileSync(path.join(tmp, "meta/_journal.json"), JSON.stringify(journal));
    for (const entry of journal.entries as { tag: string }[]) {
      fs.copyFileSync(path.join(MIGRATIONS, `${entry.tag}.sql`), path.join(tmp, `${entry.tag}.sql`));
    }
    pglite = new PGlite();

    const db = drizzle(pglite);
    await migrate(db, { migrationsFolder: tmp });
    await pglite.exec(`
      insert into users (user_id, email, username) values ('${USER_ID}', 'mention-probe@example.com', 'mention-probe');
      insert into todo_lists (list_id, name, owner_id) values ('${LIST_ID}', 'probe list', '${USER_ID}');
      insert into todos (todo_id, title, user_id, list_id) values ('${TODO_ID}', 'probe todo', '${USER_ID}', '${LIST_ID}');
      insert into todo_comments (comment_id, todo_id, user_id, comment) values
        ('${OLD_COMMENT_ID}', '${TODO_ID}', '${USER_ID}', 'old'),
        ('${NEW_COMMENT_ID}', '${TODO_ID}', '${USER_ID}', 'new');
      insert into todo_comment_mentions (comment_id, user_id) values ('${OLD_COMMENT_ID}', '${USER_ID}');
    `);

    await migrate(db, { migrationsFolder: MIGRATIONS });
    await pglite.exec(`insert into todo_comment_mentions (comment_id, user_id) values ('${NEW_COMMENT_ID}', '${USER_ID}')`);
  });

  afterAll(async () => {
    await pglite.close();
    fs.rmSync(tmp, { recursive: true });
  });

  it("marks existing mentions as seen", async () => {
    const { rows } = await pglite.query<{ seenAt: string | null }>(
      `select seen_at as "seenAt" from todo_comment_mentions where comment_id = '${OLD_COMMENT_ID}'`,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].seenAt).not.toBeNull();
  });

  it("starts new mentions unseen", async () => {
    const { rows } = await pglite.query<{ seenAt: string | null }>(
      `select seen_at as "seenAt" from todo_comment_mentions where comment_id = '${NEW_COMMENT_ID}'`,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].seenAt).toBeNull();
  });
});
