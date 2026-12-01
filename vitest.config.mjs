import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    reporters: ['verbose'],
    globals: true,
    // the strict limits of the auth routes and the docker operations would block the many requests of the tests
    env: {
      LOGIN_RATE_LIMIT_MAX: "1000",
      LOGIN_ACCOUNT_RATE_LIMIT_MAX: "1000",
      REGISTER_RATE_LIMIT_MAX: "1000",
      TOKEN_RATE_LIMIT_MAX: "1000",
      DOCKER_OPERATION_RATE_LIMIT_MAX: "1000",
      INVITATION_RATE_LIMIT_MAX: "1000",
      // the tests check that error details stay hidden, a local .env that enables them must not change that
      EXPOSE_ERROR_DETAILS: "false",
      // the CORS tests need an allowed origin; .env.test is not in the repository, so the CI would have none
      ALLOWED_ORIGINS: "http://localhost:3000",
    },
    environment: "node",
    setupFiles: ["./tests/setup.ts"],
    fileParallelism: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      exclude: ["node_modules/", "tests/", "**/*.spec.ts", "**/*.test.ts", "**/*.schema.ts"],
    },
  },
  resolve: {
    alias: [
      // Redirect @/db exactly to the in-memory PGlite test database.
      // The regex ensures @/db/schema and other sub-paths are NOT affected
      // and continue to resolve through the general "@" alias below.
      { find: /^@\/db$/, replacement: path.resolve(import.meta.dirname, "./tests/test.db.ts") },
      { find: "@middleware", replacement: path.resolve(import.meta.dirname, "./src/middleware") },
      { find: "@db", replacement: path.resolve(import.meta.dirname, "./src/db") },
      { find: "@utils", replacement: path.resolve(import.meta.dirname, "./src/utils") },
      { find: "@modules", replacement: path.resolve(import.meta.dirname, "./src/modules") },
      { find: "@tests", replacement: path.resolve(import.meta.dirname, "./tests") },
      { find: "@", replacement: path.resolve(import.meta.dirname, "./src") },
    ],
  },
});
