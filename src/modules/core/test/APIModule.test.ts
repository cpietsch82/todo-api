import { describe, it, expect } from "vitest";
import { APIModule } from "@/modules/core/APIModule";
import { resolveModule } from "@/modules/core/resolveModule";
import { APIVersionService } from "@/modules/express/APIVersionService";

let seenInRoutes: APIVersionService | undefined;

class FieldRoutesAPI extends APIModule {
  private apiVersionService: APIVersionService;

  constructor() {
    super("field-routes.api", "API whose routes use a field of the subclass", "/field-routes");
    this.apiVersionService = this.dependsOn(APIVersionService);
  }

  protected initializeRoutes(): void {
    seenInRoutes = this.apiVersionService;
  }
}

describe("APIModule", () => {
  it("should initialize the routes after the constructor of the subclass filled its fields", () => {
    resolveModule(FieldRoutesAPI);
    expect(seenInRoutes).toBe(resolveModule(APIVersionService));
  });
});
