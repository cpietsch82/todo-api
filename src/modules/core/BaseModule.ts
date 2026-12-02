import { logger } from "@/utils/logger";
import { isConstructing, resolveModule, takeConstructPermit, type ModuleClass } from "@modules/core/resolveModule";

export abstract class BaseModule {
  private readonly moduleId;
  readonly description;
  protected readonly logger;

  constructor(moduleId: string, description: string) {
    // the one instance lives in the cache of resolveModule, a module built with new would be a second one
    if (!takeConstructPermit(new.target)) {
      const name = new.target.name;
      throw new Error(`${name} must be created via this.dependsOn(${name}) or resolveModule(${name})`);
    }
    // TODO: add name maybe!?
    this.moduleId = moduleId;
    this.description = description;

    this.logger = logger;
  }

  getModuleId() {
    return this.moduleId;
  }

  /**
   * Called by the resolver right after the constructor, when the subclass has filled all its fields.
   * dependsOn is no longer allowed here, use the fields. APIModule registers its routes here.
   */
  protected afterConstruction(): void {}

  /**
   * Returns the one instance of a module this module depends on, built on first use.
   * Only while this module is constructed, so the start sees every dependency and finds every cycle, see resolveModule.
   * Methods use the field the constructor filled.
   */
  protected dependsOn<T extends BaseModule>(ModuleClass: ModuleClass<T>): T {
    if (!isConstructing(this)) {
      const name = this.constructor.name;
      throw new Error(`${name}.dependsOn(${ModuleClass.name}) may only be called while ${name} is constructed, keep the dependency in a field`);
    }
    return resolveModule(ModuleClass);
  }
}
