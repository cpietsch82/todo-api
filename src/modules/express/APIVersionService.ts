import { BaseModule } from "@/modules/core/BaseModule";
import packageJson from "../../../package.json";

export class APIVersionService extends BaseModule {
  constructor() {
    super("api-version.service", "Service to look up the current version of the API");
  }

  getVersionInfo() {
    return {
      name: packageJson.name,
      version: packageJson.version,
      environment: process.env.APP_STAGE ?? "development",
      commit: process.env.APP_COMMIT ?? "unknown",
    };
  }
}

export default APIVersionService;
