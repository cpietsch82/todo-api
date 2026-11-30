import { afterEach, describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import path from "node:path";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { pglite } from "@tests/test.db";
import { generateUser } from "@tests/test.helpers";

/**
 * Every point in time is stored as timestamptz: a timestamp without time zone set by now() (defaultNow) would depend
 * on the time zone of the database session, while the values written by the code are always UTC.
 */
describe("timestamps with time zone", () => {
  afterEach(async () => {
    await pglite.exec("RESET TIME ZONE");
  });

  it("should declare every timestamp column of the schema with time zone", async () => {
    // every schema file, not only those collected in @/db/schema (todo.comment.schema is not part of it)
    const modulesDir = path.resolve(__dirname, "../src/modules");
    const schemaFiles = readdirSync(modulesDir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".schema.ts"));
    const schemas: Record<string, unknown>[] = await Promise.all(schemaFiles.map((file) => import(path.join(modulesDir, file))));

    const naive = schemas
      .flatMap((exported) => Object.values(exported))
      .filter((value): value is PgTable => is(value, PgTable))
      .flatMap((table) =>
        Object.values(getTableColumns(table))
          .filter((column) => column.getSQLType().startsWith("timestamp") && !column.getSQLType().endsWith("with time zone"))
          .map((column) => `${getTableName(table)}.${column.name}`),
      );
    expect(naive).toEqual([]);
  });

  it("should have no column of type timestamp without time zone in the database", async () => {
    const { rows } = await pglite.query(
      "select table_name, column_name from information_schema.columns where table_schema = 'public' and data_type = 'timestamp without time zone'",
    );
    expect(rows).toEqual([]);
  });

  it("should store defaultNow as the current instant when the session time zone is not UTC", async () => {
    await pglite.exec("SET TIME ZONE 'Europe/Berlin'");
    const user = await generateUser();
    expect(Math.abs(user.createdAt.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
