import { resolveModule } from "@/modules/core/resolveModule";
import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { AuthenticationAPI } from "@/modules/authentication/AuthenticationAPI";
import { getTestServer } from "@tests/integration.setup";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { refreshTokens } from "@/modules/authentication/schema/authentication.schema";
import { REFRESH_TOKEN_REUSE_GRACE_MS } from "@/modules/authentication/AuthenticationTokenService";

const VALID_REGISTER_PAYLOAD = {
  email: "john.doe@example.com",
  username: "johndoe",
  password: "securePassword123",
  firstName: "John",
  lastName: "Doe",
};

describe("AuthAPI", () => {
  let server: Server;

  beforeAll(async () => {
    resolveModule(AuthenticationAPI);
    server = getTestServer();
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/register
  // ---------------------------------------------------------------------------
  describe("POST /api/auth/register", () => {
    it("should register a new user and return accessToken + refreshToken", async () => {
      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        message: "User created",
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
        user: {
          userId: expect.any(String),
          email: VALID_REGISTER_PAYLOAD.email,
          firstName: VALID_REGISTER_PAYLOAD.firstName,
          lastName: VALID_REGISTER_PAYLOAD.lastName,
        },
      });
      // password must never be returned
      expect(response.body.user.password).toBeUndefined();
    });

    it("should return 400 when email is missing", async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { email: _email, ...payload } = VALID_REGISTER_PAYLOAD;

      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(payload);

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 for an invalid email format", async () => {
      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send({ ...VALID_REGISTER_PAYLOAD, email: "not-a-valid-email" });

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 when password is missing", async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { password: _password, ...payload } = VALID_REGISTER_PAYLOAD;

      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(payload);

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 when password is too short (< 8 chars)", async () => {
      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send({ ...VALID_REGISTER_PAYLOAD, password: "short" });

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 when username is missing", async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { username: _username, ...payload } = VALID_REGISTER_PAYLOAD;

      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(payload);

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 409 with a generic message and no sql when the email is already registered", async () => {
      await request(server).post("/api/auth/register").send(VALID_REGISTER_PAYLOAD);

      const response = await request(server).post("/api/auth/register").send(VALID_REGISTER_PAYLOAD);

      expect(response.status).toBe(409);
      expect(response.body.message).toBe("Email or username already in use");
      expect(response.text).not.toContain(VALID_REGISTER_PAYLOAD.email);
    });

    it("should return the same 409 when only the username is already taken", async () => {
      await request(server).post("/api/auth/register").send(VALID_REGISTER_PAYLOAD);

      const response = await request(server)
        .post("/api/auth/register")
        .send({ ...VALID_REGISTER_PAYLOAD, email: "other@example.com" });

      expect(response.status).toBe(409);
      expect(response.body.message).toBe("Email or username already in use");
    });

    it("should return 409 or 500 when registering with a duplicate email", async () => {
      // first registration succeeds
      await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      // second registration with same email must fail
      const response = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      expect(response.status).toBeGreaterThanOrEqual(400);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/login
  // ---------------------------------------------------------------------------
  describe("POST /api/auth/login", () => {
    it("should return accessToken and refreshToken for valid credentials", async () => {
      // register first so the user exists
      await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ email: VALID_REGISTER_PAYLOAD.email, password: VALID_REGISTER_PAYLOAD.password });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
      });
    });

    it("should return 400 when email is missing", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ password: VALID_REGISTER_PAYLOAD.password });

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 for an invalid email format", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ email: "not-an-email", password: VALID_REGISTER_PAYLOAD.password });

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 when password is missing", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ email: VALID_REGISTER_PAYLOAD.email });

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return 400 when password is too short (< 8 chars)", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ email: VALID_REGISTER_PAYLOAD.email, password: "short" });

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
    });

    it("should return an error for a non-existent email", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ email: "ghost@example.com", password: "somePassword123" });

      expect(response.status).toBe(401);
      expect(response.body.message).toBe("Invalid credentials");
    });

    it("should return an error for a wrong password", async () => {
      await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const response = await request(server)
        .post("/api/auth/login")
        .set("Content-Type", "application/json")
        .send({ email: VALID_REGISTER_PAYLOAD.email, password: "wrongPassword123" });

      expect(response.status).toBe(401);
      expect(response.body.message).toBe("Invalid credentials");
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/refresh
  // ---------------------------------------------------------------------------
  describe("POST /api/auth/refresh", () => {
    it("should return a new token pair for a valid refreshToken", async () => {
      const registerResponse = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const { refreshToken } = registerResponse.body;

      const response = await request(server)
        .post("/api/auth/refresh")
        .set("Content-Type", "application/json")
        .send({ refreshToken });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
      });
      // rotated token must differ from the original
      expect(response.body.refreshToken).not.toBe(refreshToken);
    });

    it("should invalidate the old refreshToken after rotation (replay attack prevention)", async () => {
      const registerResponse = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const { refreshToken } = registerResponse.body;

      // first  should succeeduse 
      await request(server)
        .post("/api/auth/refresh")
        .set("Content-Type", "application/json")
        .send({ refreshToken });

      // second use of the same  must be rejectedtoken 
      const replayResponse = await request(server)
        .post("/api/auth/refresh")
        .set("Content-Type", "application/json")
        .send({ refreshToken });

      expect(replayResponse.status).toBe(401);
      expect(replayResponse.body.message).toBe("Invalid refresh token");
    });

    it("should revoke the whole login when a rotated refreshToken is used again later", async () => {
      const registerResponse = await request(server).post("/api/auth/register").send(VALID_REGISTER_PAYLOAD);
      const original = registerResponse.body.refreshToken;

      const refreshed = await request(server).post("/api/auth/refresh").send({ refreshToken: original });
      expect(refreshed.status).toBe(200);

      // pretend the original token was rotated a while ago, so the reuse is no parallel request anymore
      await db
        .update(refreshTokens)
        .set({ usedAt: new Date(Date.now() - 60_000) })
        .where(eq(refreshTokens.tokenHash, crypto.createHash("sha256").update(original).digest("hex")));

      const reused = await request(server).post("/api/auth/refresh").send({ refreshToken: original });
      const newOneAfterwards = await request(server)
        .post("/api/auth/refresh")
        .send({ refreshToken: refreshed.body.refreshToken });

      // the client only learns that the token is invalid, not that a theft was suspected
      expect(reused.status).toBe(401);
      expect(reused.body.message).toBe("Invalid refresh token");
      expect(newOneAfterwards.status).toBe(401);
      expect(newOneAfterwards.body.message).toBe("Invalid refresh token");
    });

    it("should return 400 when refreshToken is missing from the body", async () => {
      const response = await request(server)
        .post("/api/auth/refresh")
        .set("Content-Type", "application/json")
        .send({});

      expect(response.status).toBe(400);
    });

    it("should return 401 for an invalid (unknown) refreshToken", async () => {
      const response = await request(server)
        .post("/api/auth/refresh")
        .set("Content-Type", "application/json")
        .send({ refreshToken: "this-is-not-a-valid-refresh-token" });

      expect(response.status).toBe(401);
      expect(response.body.message).toBe("Invalid refresh token");
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/auth/logout
  // ---------------------------------------------------------------------------
  describe("POST /api/auth/logout", () => {
    it("should logout successfully with a valid accessToken and refreshToken", async () => {
      const registerResponse = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const { accessToken, refreshToken } = registerResponse.body;

      const response = await request(server)
        .post("/api/auth/logout")
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Content-Type", "application/json")
        .send({ refreshToken });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ message: "Logged out successfully" });
    });

    it("should revoke the refreshToken so it cannot be used after logout", async () => {
      const registerResponse = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const { accessToken, refreshToken } = registerResponse.body;

      await request(server)
        .post("/api/auth/logout")
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Content-Type", "application/json")
        .send({ refreshToken });

      // trying to refresh with the now-revoked token must fail
      const refreshResponse = await request(server)
        .post("/api/auth/refresh")
        .set("Content-Type", "application/json")
        .send({ refreshToken });

      expect(refreshResponse.status).toBe(401);
    });

    it("should logout without an accessToken and revoke the refreshToken", async () => {
      const registerResponse = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const { refreshToken } = registerResponse.body;

      const response = await request(server)
        .post("/api/auth/logout")
        .set("Content-Type", "application/json")
        .send({ refreshToken });
      const refreshResponse = await request(server).post("/api/auth/refresh").send({ refreshToken });

      expect(response.status).toBe(200);
      expect(refreshResponse.status).toBe(401);
    });

    it("should logout even when the sent accessToken is expired or invalid", async () => {
      const registerResponse = await request(server).post("/api/auth/register").send(VALID_REGISTER_PAYLOAD);
      const { refreshToken } = registerResponse.body;

      const response = await request(server)
        .post("/api/auth/logout")
        .set("Authorization", "Bearer expired-or-broken")
        .send({ refreshToken });

      expect(response.status).toBe(200);
      expect((await request(server).post("/api/auth/refresh").send({ refreshToken })).status).toBe(401);
    });

    it("should not fail for an unknown refreshToken", async () => {
      const response = await request(server).post("/api/auth/logout").send({ refreshToken: "unknown-token" });

      expect(response.status).toBe(200);
    });

    it("should end the session of a thief who logs out with the rotated token", async () => {
      const registerResponse = await request(server).post("/api/auth/register").send(VALID_REGISTER_PAYLOAD);
      const stolen = registerResponse.body.refreshToken;
      // the thief rotates the stolen token and keeps the new one
      const thiefResponse = await request(server).post("/api/auth/refresh").send({ refreshToken: stolen });
      const thiefToken = thiefResponse.body.refreshToken;
      await db
        .update(refreshTokens)
        .set({ usedAt: new Date(Date.now() - REFRESH_TOKEN_REUSE_GRACE_MS - 1000) })
        .where(eq(refreshTokens.tokenHash, crypto.createHash("sha256").update(stolen).digest("hex")));

      // logging out with the rotated token used to remove only its row, the evidence of the theft
      const logoutResponse = await request(server).post("/api/auth/logout").send({ refreshToken: stolen });

      expect(logoutResponse.status).toBe(200);
      expect((await request(server).post("/api/auth/refresh").send({ refreshToken: thiefToken })).status).toBe(401);
    });

    it("should return 400 when refreshToken is missing from the body", async () => {
      const registerResponse = await request(server)
        .post("/api/auth/register")
        .set("Content-Type", "application/json")
        .send(VALID_REGISTER_PAYLOAD);

      const { accessToken } = registerResponse.body;

      const response = await request(server)
        .post("/api/auth/logout")
        .set("Authorization", `Bearer ${accessToken}`)
        .set("Content-Type", "application/json")
        .send({});

      expect(response.status).toBe(400);
    });
  });
});
