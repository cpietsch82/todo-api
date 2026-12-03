import { BaseModule } from "./BaseModule";
import { ExpressService, SubRouter } from "@/modules/express/ExpressService";

export abstract class APIModule extends BaseModule {
  protected readonly router: SubRouter;
  private readonly expressService: ExpressService;

  constructor(moduleId: string, description: string, apiRoute: string, isPreAuthRoute: boolean = false) {
    if (!apiRoute.startsWith("/")) throw new Error("you most certainly don't want that.");
    if (!moduleId.endsWith(".api")) throw new Error("API Module IDs must end with .api");
    super(moduleId, description);

    this.expressService = this.dependsOn(ExpressService);
    this.router = isPreAuthRoute ? this.expressService.preAuthRoute(apiRoute) : this.expressService.route(apiRoute);
  }

  /**
   * The routes come after the constructor of the subclass, so initializeRoutes can use the fields it filled.
   */
  protected afterConstruction(): void {
    this.initializeRoutes();
  }

  /** registers the routes on this.router; the dependencies are in the fields by now, dependsOn is not allowed here */
  protected abstract initializeRoutes(): void;
}
