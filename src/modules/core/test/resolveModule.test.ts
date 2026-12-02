import { describe, it, expect } from "vitest";
import { BaseModule } from "@/modules/core/BaseModule";
import { DependencyCycleError, resolveModule, resolveModules } from "@/modules/core/resolveModule";
import { TodoListService } from "@/modules/todo-lists/TodoListService";

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

class CycleA extends BaseModule {
  constructor() {
    super("cycle-a", "cycle a");
    this.dependsOn(CycleB);
  }
}

class CycleB extends BaseModule {
  constructor() {
    super("cycle-b", "cycle b");
    this.dependsOn(CycleC);
  }
}

class CycleC extends BaseModule {
  constructor() {
    super("cycle-c", "cycle c");
    this.dependsOn(CycleB);
  }
}

class Leaf extends BaseModule {
  constructor() {
    super("leaf", "leaf");
  }
}

class Parent extends BaseModule {
  leaf: Leaf;

  constructor() {
    super("parent", "parent");
    this.leaf = this.dependsOn(Leaf);
  }

  leafFromMethod(): Leaf {
    return this.dependsOn(Leaf);
  }
}

class SetupInMethod extends BaseModule {
  leaf!: Leaf;

  constructor() {
    super("setup-in-method", "setup in method");
    this.setup();
  }

  private setup() {
    this.leaf = this.dependsOn(Leaf);
  }
}

// calls a method of another module that resolves a dependency of its own: that would be a hidden dependency
class CallsParentMethod extends BaseModule {
  constructor() {
    super("calls-parent-method", "calls parent method");
    this.dependsOn(Parent).leafFromMethod();
  }
}

class Broken extends BaseModule {
  constructor() {
    super("broken", "broken");
    throw new Error("boom");
  }
}

// C depends first on E (E ↔ F), then on D (D → C): the second cycle lies behind the first
class C extends BaseModule {
  constructor() {
    super("c", "c");
    this.dependsOn(E);
    this.dependsOn(D);
  }
}

class D extends BaseModule {
  constructor() {
    super("d", "d");
    this.dependsOn(C);
  }
}

class E extends BaseModule {
  constructor() {
    super("e", "e");
    this.dependsOn(F);
  }
}

class F extends BaseModule {
  constructor() {
    super("f", "f");
    this.dependsOn(E);
  }
}

class Self extends BaseModule {
  constructor() {
    super("self", "self");
    this.dependsOn(Self);
  }
}

function takesAnything(value: unknown): unknown {
  return value;
}

class UsesCyclic extends BaseModule {
  constructor() {
    super("uses-cyclic", "uses cyclic");
    this.dependsOn(Back);
  }
}

class Back extends BaseModule {
  constructor() {
    super("back", "back");
    const placeholder = this.dependsOn(UsesCyclic) as unknown as { route(path: string): { get(handler: () => number): void } };
    placeholder.route("/x").get(() => 1);
    takesAnything(this.dependsOn(UsesCyclic));
    void `${this.dependsOn(UsesCyclic)}`;
    for (const item of this.dependsOn(UsesCyclic) as unknown as Iterable<unknown>) takesAnything(item);
  }
}

let awaited = false;

class AwaitsCyclic extends BaseModule {
  constructor() {
    super("awaits-cyclic", "awaits cyclic");
    this.dependsOn(AwaitsBack);
  }
}

class AwaitsBack extends BaseModule {
  constructor() {
    super("awaits-back", "awaits back");
    const placeholder = this.dependsOn(AwaitsCyclic);
    void (async () => {
      await placeholder;
      awaited = true;
    })();
  }
}

class RootA extends BaseModule {
  constructor() {
    super("root-a", "root a");
    this.dependsOn(RootB);
  }
}

class RootB extends BaseModule {
  constructor() {
    super("root-b", "root b");
    this.dependsOn(RootA);
  }
}

let countedConstructions = 0;

class Counted extends BaseModule {
  constructor() {
    super("counted", "counted");
    countedConstructions++;
  }
}

class CyclicWithLeaf extends BaseModule {
  constructor() {
    super("cyclic-with-leaf", "cyclic with leaf");
    this.dependsOn(Leaf);
    this.dependsOn(CyclicWithLeaf);
  }
}

let freshConstructions = 0;

class Fresh extends BaseModule {
  constructor() {
    super("fresh", "fresh");
    freshConstructions++;
  }
}

class CyclicWithFresh extends BaseModule {
  constructor() {
    super("cyclic-with-fresh", "cyclic with fresh");
    this.dependsOn(Fresh);
    this.dependsOn(CyclicWithFresh);
  }
}

// a helper outside of any module that resolves a module, like the defaults in middleware/permissions.ts
function helperResolvingA(): HelperCycleA {
  return resolveModule(HelperCycleA);
}

class HelperCycleA extends BaseModule {
  constructor() {
    super("helper-cycle-a", "helper cycle a");
    this.dependsOn(HelperCycleB);
  }
}

class HelperCycleB extends BaseModule {
  constructor() {
    super("helper-cycle-b", "helper cycle b");
    helperResolvingA();
  }
}

let seenInAfterConstruction: Leaf | undefined;

class WithAfterConstruction extends BaseModule {
  leaf: Leaf;

  constructor() {
    super("with-after-construction", "with after construction");
    this.leaf = this.dependsOn(Leaf);
  }

  protected afterConstruction(): void {
    seenInAfterConstruction = this.leaf;
  }
}

class DependsOnInAfterConstruction extends BaseModule {
  constructor() {
    super("depends-on-in-after-construction", "depends on in after construction");
  }

  protected afterConstruction(): void {
    this.dependsOn(Leaf);
  }
}

// like a middleware default in initializeRoutes: resolves a module that depends back on the module being set up
class AfterConstructionCycleA extends BaseModule {
  constructor() {
    super("after-construction-cycle-a", "after construction cycle a");
  }

  protected afterConstruction(): void {
    resolveModule(AfterConstructionCycleB);
  }
}

class AfterConstructionCycleB extends BaseModule {
  constructor() {
    super("after-construction-cycle-b", "after construction cycle b");
    this.dependsOn(AfterConstructionCycleA);
  }
}

let selfNewTried = false;

// builds a second instance of itself with new while its own constructor runs
class SelfNew extends BaseModule {
  constructor() {
    super("self-new", "self new");
    if (!selfNewTried) {
      selfNewTried = true;
      new SelfNew();
    }
  }
}

describe("resolveModule", () => {
  it("should name the chain of a cycle", () => {
    expect(() => resolveModule(CycleA)).toThrow("Dependency cycle: CycleB → CycleC → CycleB");
  });

  it("should give the same message again, the session is forgotten after a cycle", () => {
    expect(() => resolveModule(CycleA)).toThrow("Dependency cycle: CycleB → CycleC → CycleB");
    expect(() => resolveModule(CycleA)).toThrow("Dependency cycle: CycleB → CycleC → CycleB");
  });

  it("should build a chain without a cycle", () => {
    const parent = resolveModule(Parent);
    expect(parent).toBeInstanceOf(Parent);
    expect(parent.leaf).toBeInstanceOf(Leaf);
  });

  it("should forget the session after an error in a constructor", () => {
    expect(() => resolveModule(Broken)).toThrow("boom");
    expect(resolveModule(Leaf)).toBeInstanceOf(Leaf);
    expect(() => resolveModule(Broken)).toThrow("boom");
  });

  it("should keep the singletons of the services", () => {
    expect(resolveModule(TodoListService)).toBe(resolveModule(TodoListService));
  });

  it("should report every cycle of a session at once", () => {
    const error = catchError(() => resolveModule(C)) as DependencyCycleError;
    expect(error).toBeInstanceOf(DependencyCycleError);
    expect(error.message).toContain("Dependency cycle: E → F → E");
    expect(error.message).toContain("Dependency cycle: C → D → C");
    expect(error.cycles).toHaveLength(2);
  });

  it("should report a module that depends on itself", () => {
    expect(() => resolveModule(Self)).toThrow("Dependency cycle: Self → Self");
  });

  it("should let a constructor use the placeholder of a cycle", () => {
    const error = catchError(() => resolveModule(UsesCyclic));
    expect(error).toBeInstanceOf(DependencyCycleError);
    expect((error as DependencyCycleError).followUpErrors).toEqual([]);
    expect((error as DependencyCycleError).message).toBe("Dependency cycle: UsesCyclic → Back → UsesCyclic");
  });

  it("should not hang when the placeholder is awaited", async () => {
    expect(() => resolveModule(AwaitsCyclic)).toThrow(DependencyCycleError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(awaited).toBe(true);
  });

  it("should report a cycle reached from two roots once", () => {
    const error = catchError(() => resolveModules([RootA, RootB])) as DependencyCycleError;
    expect(error).toBeInstanceOf(DependencyCycleError);
    expect(error.cycles).toHaveLength(1);
  });

  it("should run a constructor only once", () => {
    resolveModule(Counted);
    resolveModule(Counted);
    resolveModule(Counted);
    expect(countedConstructions).toBe(1);
  });

  it("should refuse dependsOn outside of the constructor", () => {
    const parent = resolveModule(Parent);
    expect(() => parent.leafFromMethod()).toThrow("Parent.dependsOn(Leaf) may only be called while Parent is constructed");
  });

  it("should allow dependsOn in a method the constructor calls", () => {
    // like initializeRoutes, which the APIModule constructor calls
    expect(resolveModule(SetupInMethod).leaf).toBe(resolveModule(Leaf));
  });

  it("should call afterConstruction once the constructor has filled the fields", () => {
    const module = resolveModule(WithAfterConstruction);
    expect(seenInAfterConstruction).toBeInstanceOf(Leaf);
    expect(seenInAfterConstruction).toBe(module.leaf);
  });

  it("should refuse dependsOn in afterConstruction", () => {
    expect(() => resolveModule(DependsOnInAfterConstruction)).toThrow(
      "DependsOnInAfterConstruction.dependsOn(Leaf) may only be called while DependsOnInAfterConstruction is constructed",
    );
  });

  it("should see a cycle through a module resolved in afterConstruction", () => {
    expect(() => resolveModule(AfterConstructionCycleA)).toThrow(
      "Dependency cycle: AfterConstructionCycleA → AfterConstructionCycleB → AfterConstructionCycleA",
    );
  });

  it("should refuse dependsOn of another module while a constructor runs", () => {
    expect(() => resolveModule(CallsParentMethod)).toThrow("Parent.dependsOn(Leaf) may only be called while Parent is constructed");
  });

  it("should keep instances of earlier sessions after a failed session", () => {
    const leaf = resolveModule(Leaf);
    expect(() => resolveModule(CyclicWithLeaf)).toThrow(DependencyCycleError);
    expect(resolveModule(Leaf)).toBe(leaf);
  });

  it("should drop the instances a failed session built", () => {
    expect(() => resolveModule(CyclicWithFresh)).toThrow(DependencyCycleError);
    expect(freshConstructions).toBe(1);
    resolveModule(Fresh);
    expect(freshConstructions).toBe(2);
  });

  it("should give dependsOn and resolveModule the same instance", () => {
    expect(resolveModule(Parent).leaf).toBe(resolveModule(Leaf));
  });

  it("should see a cycle through a helper function", () => {
    expect(() => resolveModule(HelperCycleA)).toThrow("Dependency cycle: HelperCycleA → HelperCycleB → HelperCycleA");
  });

  it("should continue with the next root after an error", () => {
    const error = catchError(() => resolveModules([Broken, CycleA])) as DependencyCycleError;
    expect(error).toBeInstanceOf(DependencyCycleError);
    expect(error.message).toContain("Dependency cycle: CycleB → CycleC → CycleB");
    expect(error.followUpErrors.map((e) => (e as Error).message)).toEqual(["boom"]);
  });

  it("should rethrow the first error when there is no cycle", () => {
    expect(() => resolveModules([Leaf, Broken])).toThrow("boom");
  });

  it("should refuse new outside of resolveModule", () => {
    expect(() => new Leaf()).toThrow("Leaf must be created via this.dependsOn(Leaf) or resolveModule(Leaf)");
  });

  it("should refuse new of a module inside its own constructor", () => {
    expect(() => resolveModule(SelfNew)).toThrow("SelfNew must be created via this.dependsOn(SelfNew) or resolveModule(SelfNew)");
  });

  it("should return the modules of a session in the order of the roots", () => {
    const [parent, leaf] = resolveModules([Parent, Leaf]);
    expect(parent).toBeInstanceOf(Parent);
    expect(leaf).toBe(resolveModule(Leaf));
  });
});
