import { resolveModule } from "@/modules/core/resolveModule";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import type { Request, Response } from "express";
import { ExpressService, parseAllowedOrigins } from "@/modules/express/ExpressService";
import { APIVersionService } from "@/modules/express/APIVersionService";
import { db } from "@/db";
import pino from "pino";
import { logger } from "@/utils/logger";
import { HttpError } from "@/utils/HttpError";
import { DrizzleQueryError } from "drizzle-orm/errors";
import env from "../../../../env";
import { createAuthHeader, generateUser, UUID_REGEX } from "@tests/test.helpers";
import { getTestApp, getTestServer } from "@tests/integration.setup";
import packageJson from "../../../../package.json";

describe("ExpressService", () => {
  let server: Server;
  let api: ExpressService;

  beforeAll(() => {
    server = getTestServer();
    api = resolveModule(ExpressService);

    // routes without authentication, used to check the predefined response helpers
    const open = api.preAuthRoute("/express-test");
    open.get("/respond-error", (_req: Request, res: Response) => res.respondError("something broke", 500, true));
    open.get("/respond-error-hidden", (_req: Request, res: Response) => res.respondError("secret details"));
    open.get("/respond-error-custom", (_req: Request, res: Response) => res.respondError("teapot", 418, true));
    open.get("/respond-401", (_req: Request, res: Response) => res.respondAuthorizationRequired());
    open.get("/respond-403", (_req: Request, res: Response) => res.respondAuthorizationInsufficient());
    open.get("/respond-403-detailed", (_req: Request, res: Response) =>
      res.respondAuthorizationInsufficient("Missing permissions: secret:permission", true),
    );
    open.get("/respond-service-unavailable", (_req: Request, res: Response) =>
      res.respondServiceUnavailable("maintenance"),
    );
    open.get("/respond-bad-request", (_req: Request, res: Response) => res.respondBadRequest());
    open.get("/respond-bad-request-custom", (_req: Request, res: Response) => res.respondBadRequest("check your input"));
    open.get("/respond-conflict", (_req: Request, res: Response) => res.respondConflict());
    open.get("/respond-conflict-custom", (_req: Request, res: Response) => res.respondConflict("already exists"));
    open.get("/respond-too-many-requests", (_req: Request, res: Response) => res.respondTooManyRequests());
    open.get("/respond-internal-server-error", (_req: Request, res: Response) => res.respondInternalServerError());
    open.get("/respond-no-content", (_req: Request, res: Response) => res.respondOkNoContent());
    open.get("/respond-not-found", (_req: Request, res: Response) => res.respondNotFound());
    open.get("/respond-not-found-custom", (_req: Request, res: Response) => res.respondNotFound("no todo here"));
    open.get("/throw", () => {
      throw new Error("sync failure");
    });
    open.get("/throw-async", async () => {
      throw new Error("async failure");
    });
    open.get("/throw-with-status", () => {
      throw Object.assign(new Error("internal details"), { status: 403 });
    });
    open.get("/throw-with-status-code", () => {
      throw Object.assign(new Error("internal details"), { statusCode: 429 });
    });
    open.get("/throw-invalid-status", () => {
      throw Object.assign(new Error("weird status"), { status: 200 });
    });
    open.get("/throw-exposed", () => {
      throw Object.assign(new Error("visible for the client"), { status: 422, expose: true });
    });
    open.get("/throw-http-error", () => {
      throw HttpError.forbidden("not allowed here");
    });
    open.get("/throw-http-error-conflict", () => {
      throw HttpError.conflict("already taken");
    });
    open.get("/throw-http-error-unauthorized", () => {
      throw HttpError.unauthorized("who are you");
    });
    open.get("/throw-http-error-not-found", () => {
      throw HttpError.notFound("no such thing");
    });
    open.get("/throw-http-error-bad-request", () => {
      throw HttpError.badRequest("that is wrong");
    });
    open.get("/throw-unique-violation", () => {
      throw Object.assign(new Error("Failed query: insert into users ... params: secret@mail.com"), {
        cause: Object.assign(new Error("duplicate key value"), { code: "23505" }),
      });
    });
    open.get("/throw-check-violation", () => {
      throw Object.assign(new Error("Failed query: update todos ... params: secret@mail.com"), {
        cause: Object.assign(new Error("violates check constraint"), { code: "23514", constraint: "chk_todos_owner_or_list" }),
      });
    });
    open.get("/throw-other-check-violation", () => {
      throw Object.assign(new Error("Failed query: insert into users ..."), {
        cause: Object.assign(new Error("violates check constraint"), { code: "23514", constraint_name: "chk_users_email_lowercase" }),
      });
    });
    open.get("/throw-deadlock", () => {
      throw Object.assign(new Error("Failed query: delete from todo_lists ..."), {
        cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
      });
    });
    open.get("/throw-foreign-key-violation", () => {
      throw Object.assign(new Error("Failed query: insert into todos ..."), {
        cause: Object.assign(new Error("violates foreign key constraint"), { code: "23503" }),
      });
    });
    open.get("/throw-failed-query", () => {
      // a failed query as drizzle reports it: the values of the query are part of message and stack
      throw new DrizzleQueryError(
        'select * from "authentications" where "password" = $1 and "email" = $2',
        ["$2b$10$secretPasswordHash", "jane@example.com"],
        Object.assign(new Error("connection terminated"), { code: "57P01" }),
      );
    });
    open.get("/throw-string", () => {
      throw "plain string failure";
    });

    // routes for the HTTP methods, body parsing and nested routes
    const methods = api.preAuthRoute("/express-methods");
    methods.get("/", (_req: Request, res: Response) => res.json({ method: "get" }));
    methods.post("/", (req: Request, res: Response) => res.status(201).json({ method: "post", body: req.body }));
    methods.put("/", (req: Request, res: Response) => res.json({ method: "put", body: req.body }));
    methods.patch("/", (req: Request, res: Response) => res.json({ method: "patch", body: req.body }));
    methods.delete("/", (_req: Request, res: Response) => res.json({ method: "delete" }));
    methods.get("/query", (req: Request, res: Response) => res.json({ query: req.query }));
    methods.route("/nested").get("/deep", (_req: Request, res: Response) => res.json({ nested: true }));
    methods.param("itemId", (req: Request, _res: Response, next, value) => {
      (req as Request & { resolvedItemId?: string }).resolvedItemId = `item-${value}`;
      next();
    });
    methods.get("/items/:itemId", (req: Request, res: Response) =>
      res.json({ itemId: (req as Request & { resolvedItemId?: string }).resolvedItemId }),
    );

    // route protected by the authentication of the main router
    api.route("/express-protected").get("/ping", (req: Request, res: Response) => res.json({ userId: req.user?.id }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Module basics
  // ---------------------------------------------------------------------------
  describe("module", () => {
    it("should always return the same singleton instance", () => {
      expect(resolveModule(ExpressService)).toBe(api);
    });

    it("should expose its module id and description", () => {
      expect(api.getModuleId()).toBe("express.service");
      expect(api.description).toBeTruthy();
    });

    it("should expose the express app, the router and the running server", () => {
      expect(api.getApp()).toBe(getTestApp());
      expect(api.getRouter()).toBeDefined();
      expect(api.getServer()).not.toBeNull();
      expect(api.getServer()?.listening).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/health
  // ---------------------------------------------------------------------------
  describe("CORS", () => {
    it("should allow an allowed origin to send the header that asks for the refresh token cookie", async () => {
      const response = await request(server)
        .options("/api/auth/refresh")
        .set("Origin", "http://localhost:3000")
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "x-auth-transport,content-type");

      expect(response.status).toBeLessThan(300);
      expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
      expect(response.headers["access-control-allow-headers"]?.toLowerCase()).toContain("x-auth-transport");
    });
  });

  describe("parseAllowedOrigins", () => {
    it("should read a comma separated list and ignore spaces and empty entries", () => {
      expect(parseAllowedOrigins("https://a.example, https://b.example ,,")).toEqual(["https://a.example", "https://b.example"]);
    });

    it("should allow no foreign origin when nothing is configured", () => {
      expect(parseAllowedOrigins("")).toEqual([]);
      expect(parseAllowedOrigins(" , ")).toEqual([]);
    });
  });

  describe("GET /api/health", () => {
    it("should return the status without authentication", async () => {
      const response = await request(server).get("/api/health");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ status: "OK", db: "connected" });
      expect(typeof response.body.uptime).toBe("number");
      expect(new Date(response.body.timestamp).toString()).not.toBe("Invalid Date");
    });

    it("should return 503 when the database is unreachable", async () => {
      vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("connection refused"));
      const error = vi.spyOn(logger, "error");

      const response = await request(server).get("/api/health");

      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({ status: "degraded", db: "unreachable" });
      // under err, so the error serializer of the logger (which removes query values) is used
      expect(error).toHaveBeenCalledWith(
        { err: expect.objectContaining({ message: "connection refused" }) },
        "Health check: database unreachable",
      );
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/version
  // ---------------------------------------------------------------------------
  describe("GET /api/version", () => {
    it("should return the version info without authentication", async () => {
      const response = await request(server).get("/api/version");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        name: packageJson.name,
        version: packageJson.version,
        environment: "test",
      });
      expect(response.body.commit).toBeDefined();
    });

    it("should match the output of the APIVersionService", async () => {
      const response = await request(server).get("/api/version");

      expect(response.body).toEqual(resolveModule(APIVersionService).getVersionInfo());
    });

    it("should use the commit from the environment when available", async () => {
      vi.stubEnv("APP_COMMIT", "abc1234");

      const response = await request(server).get("/api/version");

      expect(response.body.commit).toBe("abc1234");
      vi.unstubAllEnvs();
    });
  });

  // ---------------------------------------------------------------------------
  // Authentication of the main router
  // ---------------------------------------------------------------------------
  describe("authentication", () => {
    it("should return 401 for a protected route without a token", async () => {
      const response = await request(server).get("/api/express-protected/ping");

      expect(response.status).toBe(401);
    });

    it("should return 401 for a protected route with an invalid token and tell why", async () => {
      const response = await request(server)
        .get("/api/express-protected/ping")
        .set("Authorization", "Bearer not-a-valid-token");

      expect(response.status).toBe(401);
      expect(response.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
    });

    it("should return 401 for a protected route when the header is not a Bearer token", async () => {
      const response = await request(server).get("/api/express-protected/ping").set("Authorization", "Basic dXNlcjpwdw==");

      expect(response.status).toBe(401);
    });

    it("should not tell anything about the token when there is none", async () => {
      const response = await request(server).get("/api/express-protected/ping");

      expect(response.headers["www-authenticate"]).toBeUndefined();
    });

    it("should keep public routes usable when the client still sends an invalid token", async () => {
      const response = await request(server).get("/api/version").set("Authorization", "Bearer expired-or-broken");

      expect(response.status).toBe(200);
    });

    it("should allow a protected route with a valid token and attach the user", async () => {
      const user = await generateUser();

      const response = await request(server).get("/api/express-protected/ping").set(await createAuthHeader(user));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ userId: user.userId });
    });

    it("should not require a token for pre-auth routes", async () => {
      const response = await request(server).get("/api/express-methods");

      expect(response.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------
  // Routing
  // ---------------------------------------------------------------------------
  describe("routing", () => {
    it("should route the HTTP methods to their handlers", async () => {
      const body = { hello: "world" };

      expect((await request(server).get("/api/express-methods")).body).toEqual({ method: "get" });

      const post = await request(server).post("/api/express-methods").send(body);
      expect(post.status).toBe(201);
      expect(post.body).toEqual({ method: "post", body });

      expect((await request(server).put("/api/express-methods").send(body)).body).toEqual({ method: "put", body });
      expect((await request(server).patch("/api/express-methods").send(body)).body).toEqual({
        method: "patch",
        body,
      });
      expect((await request(server).delete("/api/express-methods")).body).toEqual({ method: "delete" });
    });

    it("should not parse form bodies, only json is accepted", async () => {
      const response = await request(server).post("/api/express-methods").type("form").send("name=todo&done=false");

      expect(response.body.body).toBeUndefined();
    });

    it("should return 413 for a body that exceeds the size limit", async () => {
      const response = await request(server)
        .post("/api/express-methods")
        .send({ payload: "x".repeat(200 * 1024) });

      expect(response.status).toBe(413);
    });

    it("should accept a body below the size limit", async () => {
      const response = await request(server)
        .post("/api/express-methods")
        .send({ payload: "x".repeat(50 * 1024) });

      expect(response.status).toBe(201);
    });

    it("should pass query parameters to the handler", async () => {
      const response = await request(server).get("/api/express-methods/query?limit=5&sort=asc");

      expect(response.body).toEqual({ query: { limit: "5", sort: "asc" } });
    });

    it("should support nested routes", async () => {
      const response = await request(server).get("/api/express-methods/nested/deep");

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ nested: true });
    });

    it("should call registered param handlers", async () => {
      const response = await request(server).get("/api/express-methods/items/42");

      expect(response.body).toEqual({ itemId: "item-42" });
    });

    it("should not serve the api routes without the /api prefix (the test setup has called listen())", async () => {
      const response = await request(server).get("/health");

      expect(response.status).toBe(404);
    });

    it("should return 404 for an unknown route outside of the api", async () => {
      const response = await request(server).get("/this-route-does-not-exist");

      expect(response.status).toBe(404);
      expect(response.body.message).toBe("Route /this-route-does-not-exist not found.");
    });

    it("should return 404 for an unknown api route when authenticated", async () => {
      const user = await generateUser();

      const response = await request(server).get("/api/this-route-does-not-exist").set(await createAuthHeader(user));

      expect(response.status).toBe(404);
    });

    it("should return 401 for an unknown api route without a token", async () => {
      const response = await request(server).get("/api/this-route-does-not-exist");

      expect(response.status).toBe(401);
    });

    it("should return 400 with the parser message for a malformed JSON body", async () => {
      const response = await request(server)
        .post("/api/express-methods")
        .set("Content-Type", "application/json")
        .send("{ not valid json");

      expect(response.status).toBe(400);
      expect(response.body.message).toContain("JSON");
    });
  });

  // ---------------------------------------------------------------------------
  // Global error handler
  // ---------------------------------------------------------------------------
  describe("global error handler", () => {
    it("should hide the message of an unexpected error and name the error id", async () => {
      const response = await request(server).get("/api/express-test/throw");

      expect(response.status).toBe(500);
      expect(response.body.message).toBe(`Internal Server Error (Error ID: ${response.headers["x-error-id"]})`);
      expect(response.text).not.toContain("sync failure");
    });

    it("should hide the message of a rejected async handler", async () => {
      const response = await request(server).get("/api/express-test/throw-async");

      expect(response.status).toBe(500);
      expect(response.text).not.toContain("async failure");
    });

    it("should use the status of the error but not expose its message", async () => {
      const response = await request(server).get("/api/express-test/throw-with-status");

      expect(response.status).toBe(403);
      // every 403 gets the same generic text, whatever produced it
      expect(response.body.message).toBe("Insufficient Permissions!");
      expect(response.headers["x-error-id"]).toBeUndefined();
    });

    it("should also support the statusCode property", async () => {
      const response = await request(server).get("/api/express-test/throw-with-status-code");

      expect(response.status).toBe(429);
      expect(response.body.message).toBe("Too Many Requests");
    });

    it("should fall back to 500 when the error carries no error status", async () => {
      const response = await request(server).get("/api/express-test/throw-invalid-status");

      expect(response.status).toBe(500);
      expect(response.text).not.toContain("weird status");
    });

    it("should handle thrown values that are not an Error", async () => {
      const response = await request(server).get("/api/express-test/throw-string");

      expect(response.status).toBe(500);
      expect(response.text).not.toContain("plain string failure");
    });

    it("should expose the message of errors that flag themselves with expose", async () => {
      const response = await request(server).get("/api/express-test/throw-exposed");

      expect(response.status).toBe(422);
      expect(response.body.message).toBe("visible for the client");
    });

    it("should expose the message of an HttpError with its status", async () => {
      const cases = [
        ["throw-http-error-conflict", 409, "already taken"],
        ["throw-http-error-unauthorized", 401, "who are you"],
        ["throw-http-error-not-found", 404, "no such thing"],
        ["throw-http-error-bad-request", 400, "that is wrong"],
      ] as const;

      for (const [route, status, message] of cases) {
        const response = await request(server).get(`/api/express-test/${route}`);

        expect(response.status).toBe(status);
        expect(response.headers["content-type"]).toMatch(/^application\/json/);
        expect(response.body).toEqual({ status: "error", message });
        expect(response.headers["x-error-id"]).toBeUndefined();
      }
    });

    it("should hide the message of a 403 HttpError behind a generic text", async () => {
      const response = await request(server).get("/api/express-test/throw-http-error");

      expect(response.status).toBe(403);
      expect(response.body.message).toBe("Insufficient Permissions!");
    });

    it("should map a unique violation to 409 without leaking the query", async () => {
      const response = await request(server).get("/api/express-test/throw-unique-violation");

      expect(response.status).toBe(409);
      expect(response.body.message).toBe("Resource already exists");
      expect(response.text).not.toContain("secret@mail.com");
    });

    it("should map a check violation to 409 without leaking the query", async () => {
      const response = await request(server).get("/api/express-test/throw-check-violation");

      expect(response.status).toBe(409);
      expect(response.body.message).toBe("Conflict with the current state, please try again");
      expect(response.text).not.toContain("secret@mail.com");
    });

    it("should treat any other check violation as an internal error, a bug the client cannot fix by retrying", async () => {
      const response = await request(server).get("/api/express-test/throw-other-check-violation");

      expect(response.status).toBe(500);
      expect(response.headers["x-error-id"]).toMatch(UUID_REGEX);
    });

    it("should answer a deadlock that is left after the retry with 503, so the client tries again", async () => {
      const response = await request(server).get("/api/express-test/throw-deadlock");

      expect(response.status).toBe(503);
      expect(response.body.message).toBe("The database is busy, please try again");
      expect(response.headers["x-error-id"]).toMatch(UUID_REGEX);
    });

    it("should map a foreign key violation to 400 without leaking the query", async () => {
      const response = await request(server).get("/api/express-test/throw-foreign-key-violation");

      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Referenced resource does not exist");
    });

    it("should add a unique error id header for 5xx errors", async () => {
      const first = await request(server).get("/api/express-test/throw");
      const second = await request(server).get("/api/express-test/throw");

      expect(first.headers["x-error-id"]).toMatch(UUID_REGEX);
      expect(second.headers["x-error-id"]).toMatch(UUID_REGEX);
      expect(first.headers["x-error-id"]).not.toBe(second.headers["x-error-id"]);
    });

    it("should not add an error id header for 4xx errors", async () => {
      const response = await request(server).get("/api/express-test/throw-http-error");

      expect(response.headers["x-error-id"]).toBeUndefined();
    });

    it("should log the error id and the real message of 5xx errors", async () => {
      const spy = vi.spyOn(logger, "error");

      const response = await request(server).get("/api/express-test/throw");

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ errorId: response.headers["x-error-id"], status: 500 }),
        expect.stringContaining("sync failure"),
      );
    });

    it("should return a parser message for a malformed JSON body", async () => {
      const response = await request(server)
        .post("/api/express-methods")
        .set("Content-Type", "application/json")
        .send("{ not valid json");

      expect(response.status).toBe(400);
      expect(response.body.message).toContain("JSON");
    });

    it("should not expose the stack trace by default", async () => {
      const response = await request(server).get("/api/express-test/throw");

      expect(response.text).not.toContain("at ");
    });

    describe("with EXPOSE_ERROR_DETAILS enabled", () => {
      beforeEach(() => {
        vi.spyOn(env, "EXPOSE_ERROR_DETAILS", "get").mockReturnValue(true);
      });

      it("should send message and stack trace of an unexpected error", async () => {
        const response = await request(server).get("/api/express-test/throw");

        expect(response.status).toBe(500);
        expect(response.body.message).toContain("sync failure");
        expect(response.body.message).toContain("at ");
        expect(response.headers["x-error-id"]).toMatch(UUID_REGEX);
      });

      it("should show the real message of a database error but keep its status", async () => {
        const response = await request(server).get("/api/express-test/throw-unique-violation");

        expect(response.status).toBe(409);
        expect(response.body.message).toContain("Failed query");
      });

      it("should not send the values of a failed query, only the query with its placeholders", async () => {
        const response = await request(server).get("/api/express-test/throw-failed-query");

        expect(response.status).toBe(500);
        expect(response.body.message).toContain('select * from "authentications"');
        expect(response.body.message).toContain("params: [REDACTED]");
        expect(response.body.message).toContain("at ");
        expect(response.text).not.toContain("secretPasswordHash");
        expect(response.text).not.toContain("jane@example.com");
      });

      it("should keep the message of an HttpError without a stack trace", async () => {
        const response = await request(server).get("/api/express-test/throw-http-error");

        expect(response.status).toBe(403);
        expect(response.body.message).toBe("not allowed here");
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Response helpers
  // ---------------------------------------------------------------------------
  describe("response helpers", () => {
    it("respondError should return the message when requested", async () => {
      const response = await request(server).get("/api/express-test/respond-error");

      expect(response.status).toBe(500);
      expect(response.body.message).toBe("something broke");
    });

    it("respondError should hide the message by default and send only the text of the status", async () => {
      const response = await request(server).get("/api/express-test/respond-error-hidden");

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ status: "error", message: "Internal Server Error" });
    });

    it("respondError should use a custom status code", async () => {
      const response = await request(server).get("/api/express-test/respond-error-custom");

      expect(response.status).toBe(418);
      expect(response.body.message).toBe("teapot");
    });

    it("respondAuthorizationRequired should return 401", async () => {
      const response = await request(server).get("/api/express-test/respond-401");

      expect(response.status).toBe(401);
    });

    it("respondAuthorizationInsufficient should return 403", async () => {
      const response = await request(server).get("/api/express-test/respond-403");

      expect(response.status).toBe(403);
    });

    describe("respondAuthorizationInsufficient and the reason of the denial", () => {
      it("should send only a generic text, so the client does not learn which permission is missing", async () => {
        const response = await request(server).get("/api/express-test/respond-403-detailed");

        expect(response.status).toBe(403);
        expect(response.body.message).toBe("Insufficient Permissions!");
      });

      it("should log the real reason, so it can still be looked up", async () => {
        const spy = vi.spyOn(logger, "warn");

        await request(server).get("/api/express-test/respond-403-detailed");

        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "Missing permissions: secret:permission", path: "/api/express-test/respond-403-detailed" }),
          "Access denied",
        );
      });

      it("should send the real reason with EXPOSE_ERROR_DETAILS enabled", async () => {
        vi.spyOn(env, "EXPOSE_ERROR_DETAILS", "get").mockReturnValue(true);

        const response = await request(server).get("/api/express-test/respond-403-detailed");

        expect(response.status).toBe(403);
        expect(response.body.message).toBe("Missing permissions: secret:permission");
      });
    });

    it("respondServiceUnavailable should return 503 with the message", async () => {
      const response = await request(server).get("/api/express-test/respond-service-unavailable");

      expect(response.status).toBe(503);
      expect(response.body.message).toBe("maintenance");
    });

    it("respondBadRequest should return 400 with the default and a custom message", async () => {
      const defaultResponse = await request(server).get("/api/express-test/respond-bad-request");
      const customResponse = await request(server).get("/api/express-test/respond-bad-request-custom");

      expect(defaultResponse.status).toBe(400);
      expect(defaultResponse.body.message).toBe("Bad request");
      expect(customResponse.status).toBe(400);
      expect(customResponse.body.message).toBe("check your input");
    });

    it("respondConflict should return 409 with the default and a custom message", async () => {
      const defaultResponse = await request(server).get("/api/express-test/respond-conflict");
      const customResponse = await request(server).get("/api/express-test/respond-conflict-custom");

      expect(defaultResponse.status).toBe(409);
      expect(defaultResponse.body.message).toBe("Conflict");
      expect(customResponse.status).toBe(409);
      expect(customResponse.body.message).toBe("already exists");
    });

    it("respondTooManyRequests should return 429", async () => {
      const response = await request(server).get("/api/express-test/respond-too-many-requests");

      expect(response.status).toBe(429);
      expect(response.body.message).toBe("Too many requests");
    });

    it("respondInternalServerError should return 500 with the default message", async () => {
      const response = await request(server).get("/api/express-test/respond-internal-server-error");

      expect(response.status).toBe(500);
      expect(response.body.message).toBe("Internal Server Error");
    });

    it("respondOkNoContent should return 204 without a body", async () => {
      const response = await request(server).get("/api/express-test/respond-no-content");

      expect(response.status).toBe(204);
      expect(response.text).toBe("");
    });

    it("respondNotFound should return 404 with the default message", async () => {
      const response = await request(server).get("/api/express-test/respond-not-found");

      expect(response.status).toBe(404);
      expect(response.body.message).toBe("Not found.");
    });

    it("respondNotFound should return 404 with a custom message", async () => {
      const response = await request(server).get("/api/express-test/respond-not-found-custom");

      expect(response.status).toBe(404);
      expect(response.body.message).toBe("no todo here");
    });
  });

  // ---------------------------------------------------------------------------
  // Middleware
  // ---------------------------------------------------------------------------
  describe("middleware", () => {
    it("should add a unique X-Request-ID header to every response", async () => {
      const first = await request(server).get("/api/version");
      const second = await request(server).get("/api/version");

      expect(first.headers["x-request-id"]).toMatch(UUID_REGEX);
      expect(second.headers["x-request-id"]).toMatch(UUID_REGEX);
      expect(first.headers["x-request-id"]).not.toBe(second.headers["x-request-id"]);
    });

    it("should log the request line with the id of its X-Request-ID header", async () => {
      // pino-http writes through a child logger, so the shared destination stream is watched
      const stream = (logger as unknown as Record<symbol, { write: (line: string) => void }>)[pino.symbols.streamSym];
      const write = vi.spyOn(stream, "write");

      const response = await request(server).get("/api/version");

      const requestId = response.headers["x-request-id"];
      await vi.waitFor(() => {
        const lines = write.mock.calls.map(([line]) => JSON.parse(String(line)));
        expect(lines).toContainEqual(expect.objectContaining({ reqId: requestId, msg: "GET /api/version 200" }));
      });
    });

    it("should log a missing route with the request id and the path without the query", async () => {
      const warn = vi.spyOn(logger, "warn");

      // outside of /api: there the authentication answers first
      const response = await request(server).get("/does-not-exist?secret=1");

      expect(response.status).toBe(404);
      expect(warn).toHaveBeenCalledWith(
        { reqId: response.headers["x-request-id"], method: "GET", path: "/does-not-exist" },
        "Route not found",
      );
    });

    it("should log an error of a route inside the api router with the request id and the full path", async () => {
      const warn = vi.spyOn(logger, "warn");

      const response = await request(server).get("/api/express-test/throw-with-status");

      expect(response.status).toBe(403);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          reqId: response.headers["x-request-id"],
          method: "GET",
          path: "/api/express-test/throw-with-status",
          status: 403,
        }),
        expect.any(String),
      );
    });

    it("should set security headers via helmet", async () => {
      const response = await request(server).get("/api/version");

      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["x-powered-by"]).toBeUndefined();
    });

    it("should answer CORS preflight requests", async () => {
      const response = await request(server)
        .options("/api/version")
        .set("Origin", "http://localhost:5173")
        .set("Access-Control-Request-Method", "POST");

      expect(response.status).toBe(204);
      expect(response.headers["access-control-allow-methods"]).toContain("POST");
      expect(response.headers["access-control-allow-credentials"]).toBe("true");
    });

    it("should expose the rate limit headers on API routes", async () => {
      const response = await request(server).get("/api/version");

      expect(response.headers["ratelimit-limit"] ?? response.headers["ratelimit"]).toBeDefined();
    });
  });
});
