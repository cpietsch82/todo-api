import { logger } from "@/utils/logger";
import { resolveModule, type ModuleClass } from "@modules/core/resolveModule";

export abstract class BaseModule {
  private readonly moduleId;
  public description;
  protected logger;

  constructor(moduleId: string, description: string) {
    // TODO: add name maybe!?
    this.moduleId = moduleId;
    this.description = description;

    this.logger = logger;
  }

  getModuleId() {
    return this.moduleId;
  }

  /**
   * Returns the one instance of a module this module depends on, built on first use.
   * Called in constructors, it lets the start find every dependency cycle, see resolveModule.
   */
  protected dependsOn<T extends BaseModule>(ModuleClass: ModuleClass<T>): T {
    return resolveModule(ModuleClass);
  }
}
