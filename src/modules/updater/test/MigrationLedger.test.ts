import { describe, it, expect, vi } from "vitest";
import { db } from "@/db";
import fs from "node:fs";
import path from "node:path";
import { DrizzleMigrationLedger } from "@/modules/updater/MigrationLedger";
// the test database has all migrations applied (tests/setup.ts)
import "@tests/integration.setup";

describe("DrizzleMigrationLedger", () => {
  it("should count the migrations applied to the database", async () => {
    const journal = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../drizzle/meta/_journal.json"), "utf8"));

    expect(await new DrizzleMigrationLedger().countApplied()).toBe(journal.entries.length);
  });

  it("should count no migration on a database on which the api never ran", async () => {
    const select = vi.spyOn(db, "select").mockImplementation(() => {
      throw Object.assign(new Error("Failed query"), { cause: { code: "42P01" } });
    });

    try {
      expect(await new DrizzleMigrationLedger().countApplied()).toBe(0);
    } finally {
      select.mockRestore();
    }
  });

  it("should pass on any other error", async () => {
    const select = vi.spyOn(db, "select").mockImplementation(() => {
      throw new Error("connection refused");
    });

    try {
      await expect(new DrizzleMigrationLedger().countApplied()).rejects.toThrow("connection refused");
    } finally {
      select.mockRestore();
    }
  });
});
