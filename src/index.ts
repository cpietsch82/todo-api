import { ExpressAPI } from "@modules/express/Express";
import { findModuleFiles, loadModules } from "@modules/core/moduleLoader";
import { waitForDatabase } from "@/db";
import { startRefreshTokenCleanup } from "@/modules/authentication/refreshTokenCleanup";
import { CommentEventsService } from "@/modules/todos/CommentEventsService";
import { resolveModule } from "@/modules/core/resolveModule";
import env from "../env";
import { logger } from "@/utils/logger";

async function bootstrap() {
  if (env.EXPOSE_ERROR_DETAILS) {
    logger.warn("EXPOSE_ERROR_DETAILS is enabled: complete error messages and stack traces are sent to clients");
  }

  await waitForDatabase();

  // all modules in one session: a dependency cycle stops the start here, with every cycle in the error, before the api listens
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the modules are found at runtime, see moduleLoader
  loadModules(findModuleFiles().map((file) => require(file)));
  const expressAPI = resolveModule(ExpressAPI);
  expressAPI.listen();
  const stopRefreshTokenCleanup = startRefreshTokenCleanup();
  const stopCommentHeartbeat = resolveModule(CommentEventsService).startHeartbeat();

  // graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received, shutting down gracefully...`);
    stopRefreshTokenCleanup();
    stopCommentHeartbeat();
    // open streams would keep server.close() waiting forever
    resolveModule(CommentEventsService).closeAll();
    await expressAPI.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

bootstrap().catch((error) => {
  console.error("Failed to start application: ", error);
  process.exit(1);
});
