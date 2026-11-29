import path from "node:path";
import { readdirSync } from "node:fs";
import { BaseModule } from "@modules/core/BaseModule";
import { resolveModules, type ModuleClass } from "@modules/core/resolveModule";
import { logger } from "@/utils/logger";
import { APIModule } from "@modules/core/APIModule";
import { StorageModule } from "@modules/core/StorageModule";

const ABSTRACT_BASES = new Set<unknown>([APIModule, StorageModule]);

/**
 * Finds all files named *API.ts or *Service.ts (or *.js once compiled) below the modules directory, as absolute, sorted paths.
 * Test folders are skipped: the build compiles their helpers too, and a module file there must not reach production.
 */
export function findModuleFiles(modulesDir = path.join(__dirname, "..")): string[] {
  return readdirSync(modulesDir, { recursive: true, encoding: "utf8" })
    .filter((entry) => /(API|Service)\.(ts|js)$/.test(entry) && !entry.split(path.sep).includes("test"))
    .map((entry) => path.join(modulesDir, entry))
    .sort();
}

/**
 * Creates every exported module class exactly once, all in one session, so the start fails with every dependency cycle at once.
 * The abstract bases are left out by name: Function.length cannot tell them apart, a module with an optional parameter has length 1 as well.
 */
export function loadModules(moduleExports: Record<string, unknown>[]): BaseModule[] {
  const classes = new Set<ModuleClass>();
  for (const exported of moduleExports) {
    for (const value of Object.values(exported)) {
      if (typeof value === "function" && value.prototype instanceof BaseModule && !ABSTRACT_BASES.has(value)) classes.add(value as ModuleClass);
    }
  }

  const modules = resolveModules([...classes]);
  for (const module of modules) logger.info({ moduleId: module.getModuleId() }, "Module registered");
  return modules;
}
