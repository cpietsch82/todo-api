import { describe, it, expect, beforeAll } from "vitest";
import path from "node:path";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Server } from "node:http";
import { APIModule } from "@modules/core/APIModule";
import { BaseModule } from "@modules/core/BaseModule";
import { StorageModule } from "@modules/core/StorageModule";
import { DependencyCycleError } from "@modules/core/resolveModule";
import { findModuleFiles, loadModules } from "@modules/core/moduleLoader";
import { TodoListContactAPI } from "@modules/todo-lists/TodoListContactAPI";
import { getTestServer } from "@tests/integration.setup";

// Source scan independent of the loader: every "class X extends APIModule|BaseModule" in *API.ts and *Service.ts under src/modules, without test folders.
function scanSource(): { file: string; className: string }[] {
  const modulesDir = path.resolve(__dirname, "../..");
  const found: { file: string; className: string }[] = [];
  for (const entry of readdirSync(modulesDir, { recursive: true, encoding: "utf8" })) {
    if (!/(API|Service)\.ts$/.test(entry) || entry.split(path.sep).includes("test")) continue;
    const file = path.join(modulesDir, entry);
    for (const match of readFileSync(file, "utf8").matchAll(/class (\w+) extends (?:APIModule|BaseModule)\b/g)) {
      found.push({ file, className: match[1] });
    }
  }
  return found;
}

class LoaderCycleA extends BaseModule {
  constructor() {
    super("loader-cycle-a", "loader cycle a");
    this.dependsOn(LoaderCycleB);
  }
}

class LoaderCycleB extends BaseModule {
  constructor() {
    super("loader-cycle-b", "loader cycle b");
    this.dependsOn(LoaderCycleA);
  }
}

class OtherCycleA extends BaseModule {
  constructor() {
    super("other-cycle-a", "other cycle a");
    this.dependsOn(OtherCycleB);
  }
}

class OtherCycleB extends BaseModule {
  constructor() {
    super("other-cycle-b", "other cycle b");
    this.dependsOn(OtherCycleA);
  }
}

// a concrete module whose constructor has an optional parameter, so Function.length is 1
class OptionalParamModule extends BaseModule {
  label: string;

  constructor(label?: string) {
    super("optional-param", "optional param");
    this.label = label ?? "default";
  }
}

describe("moduleLoader", () => {
  let server: Server;
  const declared = scanSource();

  beforeAll(() => {
    server = getTestServer();
  });

  it("should find the file of every module class", () => {
    expect(server).toBeDefined();
    expect(declared.length).toBeGreaterThanOrEqual(22);
    expect(findModuleFiles()).toEqual(expect.arrayContaining(declared.map((d) => d.file)));
  });

  it("should create every module class and nothing else", async () => {
    const exports = await Promise.all(findModuleFiles().map((file) => import(file)));
    const created = loadModules(exports);
    expect(created.map((m) => m.constructor.name).sort()).toEqual(declared.map((d) => d.className).sort());
  });

  it("should create a class exported twice only once", () => {
    expect(loadModules([{ TodoListContactAPI }, { TodoListContactAPI }])).toHaveLength(1);
  });

  it("should ignore exports that are no module classes", () => {
    expect(loadModules([{ answer: 42, fn: () => 1, APIModule, BaseModule, StorageModule }])).toEqual([]);
  });

  it("should load a module whose constructor has an optional parameter", () => {
    const [module] = loadModules([{ OptionalParamModule }]);
    expect(module).toBeInstanceOf(OptionalParamModule);
  });

  it("should report every cycle of the start session", () => {
    let error: unknown;
    try {
      loadModules([{ LoaderCycleA }, { LoaderCycleB }, { OtherCycleA }]);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(DependencyCycleError);
    expect((error as DependencyCycleError).message).toContain("Dependency cycle: LoaderCycleA → LoaderCycleB → LoaderCycleA");
    expect((error as DependencyCycleError).message).toContain("Dependency cycle: OtherCycleA → OtherCycleB → OtherCycleA");
    expect((error as DependencyCycleError).cycles).toHaveLength(2);
  });

  it("should return sorted absolute paths without tests", () => {
    const files = findModuleFiles();
    expect(files).toEqual([...files].sort());
    expect(files.every((f) => path.isAbsolute(f) && /(API|Service)\.(ts|js)$/.test(f))).toBe(true);
  });

  it("should skip test folders, test files and everything not named *API or *Service", () => {
    // the build compiles helpers in test folders too, a module file there must not reach production
    const root = mkdtempSync(path.join(tmpdir(), "module-loader-"));
    try {
      for (const file of [
        "todos/TodoAPI.ts",
        "todos/TodoService.ts",
        "todos/test/FakeAPI.ts",
        "todos/test/FakeService.ts",
        "todos/test/TodoAPI.test.ts",
        "core/APIModule.ts",
        "users/UserAPI.js",
      ]) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), "");
      }

      expect(findModuleFiles(root)).toEqual([
        path.join(root, "todos/TodoAPI.ts"),
        path.join(root, "todos/TodoService.ts"),
        path.join(root, "users/UserAPI.js"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
