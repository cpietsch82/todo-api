import type { BaseModule } from "@modules/core/BaseModule";

export type ModuleClass<T extends BaseModule = BaseModule> = new () => T;

type Session = { built: ModuleClass[]; cycles: string[][]; errors: unknown[] };

/** one instance per module class, filled by successful sessions only */
const cache = new Map<ModuleClass, BaseModule>();
/** the module classes whose constructors are running right now, innermost last */
const stack: ModuleClass[] = [];
/** the running session: from the outermost resolve until it returns */
let session: Session | null = null;

/**
 * All dependency cycles of one session, one line each, so all of them can be fixed in one go.
 * followUpErrors are errors thrown in the same session, most likely by a constructor that used the placeholder of a cycle.
 */
export class DependencyCycleError extends Error {
  readonly cycles: string[][];
  readonly followUpErrors: unknown[];

  constructor(cycles: string[][], followUpErrors: unknown[]) {
    const lines = cycles.map((cycle) => `Dependency cycle: ${cycle.join(" → ")}`);
    if (followUpErrors.length > 0) {
      const messages = followUpErrors.map((error) => (error instanceof Error ? error.message : String(error)));
      lines.push(`Followed by ${followUpErrors.length} error(s), probably caused by the cycle placeholder: ${messages.join("; ")}`);
    }
    super(lines.join("\n"));
    this.name = "DependencyCycleError";
    this.cycles = cycles;
    this.followUpErrors = followUpErrors;
  }
}

/**
 * Returns the one instance of a module. Builds it on first use and reports dependency cycles with their chain of names.
 * Module code uses this.dependsOn(X) instead, this function is for code without a module of its own.
 */
export function resolveModule<T extends BaseModule>(ModuleClass: ModuleClass<T>): T {
  return inSession(() => resolveInSession(ModuleClass));
}

/**
 * Resolves several modules in one session: an error in one of them does not stop the others,
 * so the error at the end names every cycle of all of them.
 */
export function resolveModules(classes: ModuleClass[]): BaseModule[] {
  return inSession((current) => {
    const modules: BaseModule[] = [];
    for (const ModuleClass of classes) {
      try {
        modules.push(resolveInSession(ModuleClass));
      } catch (error) {
        current.errors.push(error);
      }
    }
    return modules;
  });
}

/** the one class the resolver is about to create with new, taken by the BaseModule constructor */
let constructPermit: ModuleClass | null = null;

/**
 * True exactly once per creation by the resolver, see the check in BaseModule.
 * A permit instead of a look at the stack, so even new X() inside the constructor of X is refused.
 */
export function takeConstructPermit(ModuleClass: object): boolean {
  if (constructPermit === null || constructPermit !== ModuleClass) return false;
  constructPermit = null;
  return true;
}

/**
 * True while the constructor of this very module runs, including methods it calls (like initializeRoutes from the APIModule constructor).
 * The innermost class on the stack is the one being built, any other module is done.
 */
export function isConstructing(module: object): boolean {
  return stack.length > 0 && stack[stack.length - 1] === module.constructor;
}

function inSession<R>(run: (current: Session) => R): R {
  // a nested call (from a constructor or a helper it calls) belongs to the running session
  if (session) return run(session);

  const current: Session = { built: [], cycles: [], errors: [] };
  session = current;
  let result: R | undefined;
  try {
    result = run(current);
  } catch (error) {
    current.errors.push(error);
  } finally {
    session = null;
  }

  if (current.cycles.length === 0 && current.errors.length === 0) return result as R;

  // built during a failed session: may hold placeholders or depend on a broken module
  for (const ModuleClass of current.built) cache.delete(ModuleClass);
  if (current.cycles.length > 0) throw new DependencyCycleError(current.cycles, current.errors);
  throw current.errors[0];
}

function resolveInSession<T extends BaseModule>(ModuleClass: ModuleClass<T>): T {
  const cached = cache.get(ModuleClass);
  if (cached) return cached as T;

  const start = stack.indexOf(ModuleClass);
  if (start !== -1) {
    addCycle([...stack.slice(start), ModuleClass].map((module) => module.name));
    return placeholder as T;
  }

  stack.push(ModuleClass);
  constructPermit = ModuleClass;
  try {
    const module = new ModuleClass();
    cache.set(ModuleClass, module);
    session!.built.push(ModuleClass);
    return module;
  } finally {
    // a constructor that throws before super() leaves its permit behind, it must not let a later new through
    constructPermit = null;
    stack.pop();
  }
}

/** the same cycle seen from another module (A → B → A and B → A → B) is added once */
function addCycle(chain: string[]) {
  const key = rotateToSmallest(chain.slice(0, -1)).join("\u0000");
  if (session!.cycles.some((cycle) => rotateToSmallest(cycle.slice(0, -1)).join("\u0000") === key)) return;
  session!.cycles.push(chain);
}

function rotateToSmallest(names: string[]): string[] {
  const smallest = names.indexOf([...names].sort()[0]);
  return [...names.slice(smallest), ...names.slice(0, smallest)];
}

/**
 * Stands in for the module of a cycle, so the constructor can go on and later cycles are found as well.
 * Every access and call gives the placeholder again. The session fails anyway, nothing built with it is kept.
 */
const placeholder: unknown = new Proxy(function placeholder() {}, {
  get(_target, property) {
    // not thenable, an await on it must not wait forever
    if (property === "then") return undefined;
    if (property === Symbol.iterator) return function* () {};
    if (property === Symbol.toPrimitive) return () => "";
    return placeholder;
  },
  apply() {
    return placeholder;
  },
});
