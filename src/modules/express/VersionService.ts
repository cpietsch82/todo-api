import { BaseModule } from "@/modules/core/BaseModule";
import packageJson from "../../../package.json";

export class VersionService extends BaseModule {
    constructor() {
        super("version.service", "Service to look up the current version of the API")
    }

    getVersionInfo = () => ({
        name: packageJson.name,
        version: packageJson.version,
        environment: process.env.APP_STAGE ?? "development",
        commit: process.env.APP_COMMIT ?? "unknown",
    });

}
