import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { migrationClient } from "./index";
import { logger } from "@/utils/logger";

async function main() {
  logger.info("Running migrations...");

  // its own client with a single connection, which is closed again below (the query client of the api is not needed)
  await migrate(drizzle(migrationClient), { migrationsFolder: "./drizzle" });

  logger.info("Migrations complete!");

  await migrationClient.end();
  process.exit(0);
}

main().catch((err) => {
  logger.error("Migration failed");
  logger.error(err);
  process.exit(1);
});
