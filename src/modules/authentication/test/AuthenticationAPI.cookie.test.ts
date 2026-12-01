import { resolveModule } from "@modules/core/resolveModule";
import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import env from "../../../../env";
import { AuthenticationAPI } from "../AuthenticationAPI";
import { refreshTokens } from "../schema/authentication.schema";
import { configureTrustProxy } from "@modules/express/Express";
import { getTestApp, getTestServer } from "@tests/integration.setup";

const COOKIE_MODE = { "X-Auth-Transport": "cookie" };

const REGISTER_PAYLOAD = {
  email: "jane.doe@example.com",
  username: "janedoe",
  password: "securePassword123",
  firstName: "Jane",
  lastName: "Doe",
};

const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** the Set-Cookie line of the refresh token cookie, if the response has one */
function refreshCookieLine(response: request.Response): string | undefined {
  const lines = response.headers["set-cookie"] as unknown as string[] | undefined;
  return lines?.find((line) => line.startsWith("refresh_token="));
}

function tokenOf(line: string): string {
  return line.split(";")[0].slice("refresh_token=".length);
}

function maxAgeOf(line: string): number {
  return Number(/Max-Age=(\d+)/.exec(line)?.[1]);
}

describe("AuthAPI refresh token cookie", () => {
  let server: Server;

  beforeAll(async () => {
    resolveModule(AuthenticationAPI);
    server = getTestServer();
  });

  const register = (headers: Record<string, string> = {}) =>
    request(server).post("/api/auth/register").set(headers).send(REGISTER_PAYLOAD);

  const login = (headers: Record<string, string> = {}) =>
    request(server)
      .post("/api/auth/login")
      .set(headers)
      .send({ email: REGISTER_PAYLOAD.email, password: REGISTER_PAYLOAD.password });

  /** checks the attributes of the cookie and returns its token */
  function expectRefreshCookie(response: request.Response): string {
    const line = refreshCookieLine(response);
    expect(line).toBeDefined();
    expect(line).toContain("HttpOnly");
    expect(line).toContain("SameSite=Strict");
    expect(line).toContain("Path=/api/auth");
    expect(line).not.toContain("Secure");

    const ttlSeconds = env.REFRESH_TOKEN_TTL_MS / 1000;
    expect(maxAgeOf(line!)).toBeGreaterThan(ttlSeconds - 5);
    expect(maxAgeOf(line!)).toBeLessThanOrEqual(ttlSeconds);

    return tokenOf(line!);
  }

  describe("giving out the refresh token", () => {
    it("login with the header sets an HttpOnly cookie and leaves the token out of the body", async () => {
      await register();

      const response = await login(COOKIE_MODE);

      expect(response.status).toBe(201);
      expect(response.body.accessToken).toEqual(expect.any(String));
      expect(response.body.refreshToken).toBeUndefined();
      const token = expectRefreshCookie(response);

      // it is the real refresh token of the login
      const refreshed = await request(server).post("/api/auth/refresh").send({ refreshToken: token });
      expect(refreshed.status).toBe(200);
    });

    it("register with the header sets the cookie and leaves the token out of the body", async () => {
      const response = await register(COOKIE_MODE);

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        message: "User created",
        accessToken: expect.any(String),
        user: { email: REGISTER_PAYLOAD.email },
      });
      expect(response.body.refreshToken).toBeUndefined();
      expectRefreshCookie(response);
    });

    it("refresh with the header sets the new token as cookie", async () => {
      const { refreshToken } = (await register()).body;

      const response = await request(server).post("/api/auth/refresh").set(COOKIE_MODE).send({ refreshToken });

      expect(response.status).toBe(200);
      expect(response.body.accessToken).toEqual(expect.any(String));
      expect(response.body.refreshToken).toBeUndefined();
      expect(expectRefreshCookie(response)).not.toBe(refreshToken);
    });

    it("accepts the header value in any casing", async () => {
      await register();

      const response = await login({ "X-Auth-Transport": "Cookie" });

      expect(refreshCookieLine(response)).toBeDefined();
      expect(response.body.refreshToken).toBeUndefined();
    });

    it("changes nothing without the header", async () => {
      const registered = await register();
      expect(registered.headers["set-cookie"]).toBeUndefined();

      const loggedIn = await login();
      expect(loggedIn.headers["set-cookie"]).toBeUndefined();
      expect(Object.keys(loggedIn.body).sort()).toEqual(["accessToken", "refreshToken"]);

      const refreshed = await request(server)
        .post("/api/auth/refresh")
        .send({ refreshToken: loggedIn.body.refreshToken });
      expect(refreshed.headers["set-cookie"]).toBeUndefined();
      expect(Object.keys(refreshed.body).sort()).toEqual(["accessToken", "refreshToken"]);
    });

    it("marks the cookie as Secure behind a trusted proxy that speaks https", async () => {
      await register();
      configureTrustProxy(getTestApp(), 1);
      try {
        const response = await login({ ...COOKIE_MODE, "X-Forwarded-Proto": "https" });

        expect(refreshCookieLine(response)).toContain("Secure");
      } finally {
        configureTrustProxy(getTestApp(), env.TRUST_PROXY);
      }
    });

    it("lets the cookie end with the login, however often it is rotated", async () => {
      const { refreshToken } = (await register()).body;
      const [stored] = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hash(refreshToken)));
      const oneHour = 60 * 60 * 1000;
      await db
        .update(refreshTokens)
        .set({ familyCreatedAt: new Date(Date.now() - env.REFRESH_TOKEN_FAMILY_MAX_AGE_MS + oneHour) })
        .where(eq(refreshTokens.familyId, stored.familyId));

      const response = await request(server).post("/api/auth/refresh").set(COOKIE_MODE).send({ refreshToken });

      expect(response.status).toBe(200);
      expect(maxAgeOf(refreshCookieLine(response)!)).toBeLessThanOrEqual(oneHour / 1000);
    });
  });
});
