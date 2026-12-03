import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import request from "supertest";
import { findModuleFiles, loadModules } from "@/modules/core/moduleLoader";
import { getTestServer } from "@tests/integration.setup";
import { createAuthHeader, generateUser } from "@tests/test.helpers";

describe("moduleLoader in the app", () => {
  it("should load every module of the app without a cycle and serve the routes of all APIs", async () => {
    const exports = await Promise.all(findModuleFiles().map((file) => import(file)));
    expect(() => loadModules(exports)).not.toThrow();
    const user = await generateUser();

    for (const path of ["/api/todo-list-contacts", "/api/todo-list-invitations", "/api/todo-lists", "/api/todos"]) {
      expect((await request(getTestServer()).get(path).set(await createAuthHeader(user))).status).toBe(200);
    }
  });

  it("should start the app through the loader before it takes the express module", () => {
    const index = readFileSync("src/index.ts", "utf8");
    const loader = index.indexOf("loadModules(findModuleFiles()");
    const express = index.indexOf("resolveModule(ExpressService)");
    expect(loader).toBeGreaterThan(-1);
    expect(express).toBeGreaterThan(loader);
    expect(index).not.toMatch(/new \w+(API|Service)\(\)/);
  });
});
