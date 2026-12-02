import { describe, it, expect } from "vitest";
import { APIModule } from "@/modules/core/APIModule";
import { resolveModule } from "@/modules/core/resolveModule";
import { VersionService } from "@/modules/express/VersionService";

let seenInRoutes: VersionService | undefined;

class FieldRoutesAPI extends APIModule {
  private versionService: VersionService;

  constructor() {
    super("field-routes.api", "API whose routes use a field of the subclass", "/field-routes");
    this.versionService = this.dependsOn(VersionService);
  }

  protected initializeRoutes(): void {
    seenInRoutes = this.versionService;
  }
}

describe("APIModule", () => {
  it("should initialize the routes after the constructor of the subclass filled its fields", () => {
    resolveModule(FieldRoutesAPI);
    expect(seenInRoutes).toBe(resolveModule(VersionService));
  });
});
