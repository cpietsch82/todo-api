import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { configureTrustProxy } from "@/modules/express/ExpressService";
import { createRateLimiter } from "@/middleware/rateLimit";
import { listenOnLoopback } from "@tests/supertest.loopback";

// every server a test starts, closed after the test
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** small app with the response helper the limiter uses and a login like route, started on the IPv4 loopback */
async function createApp(options: Parameters<typeof createRateLimiter>[0], trustedProxies = 0): Promise<Server> {
  const app = express();
  configureTrustProxy(app, trustedProxies);
  app.use(express.json());
  app.use((_req, res, next) => {
    res.respondTooManyRequests = (message = "Too many requests") => res.status(429).send(message);
    next();
  });
  app.post("/login", createRateLimiter(options), (req, res) => {
    if (req.body.fail) return res.status(401).send("nope");
    res.send("ok");
  });
  app.get("/ip", (req, res) => {
    res.send(req.ip);
  });

  const server = await listenOnLoopback(app);
  servers.push(server);
  return server;
}

describe("test server of the rate limit tests", () => {
  it("should already listen on the IPv4 loopback, where supertest sends its requests", async () => {
    const server = await createApp({ windowMs: 60_000, limit: 3 });

    expect(server.listening).toBe(true);
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});

describe("createRateLimiter", () => {
  let app: Server;

  beforeEach(async () => {
    app = await createApp({ windowMs: 60_000, limit: 3, skipSuccessfulRequests: true, message: "slow down" });
  });

  it("should allow requests up to the limit and answer with 429 afterwards", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await request(app).post("/login").send({ fail: true })).status).toBe(401);
    }

    const limited = await request(app).post("/login").send({ fail: true });

    expect(limited.status).toBe(429);
    expect(limited.text).toBe("slow down");
  });

  it("should not count successful requests when skipSuccessfulRequests is set", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await request(app).post("/login").send({})).status).toBe(200);
    }

    expect((await request(app).post("/login").send({ fail: true })).status).toBe(401);
  });

  it("should block even a correct login once the failed attempts are used up", async () => {
    for (let i = 0; i < 3; i++) await request(app).post("/login").send({ fail: true });

    const response = await request(app).post("/login").send({});

    expect(response.status).toBe(429);
  });

  it("should count every request when skipSuccessfulRequests is not set", async () => {
    const countingApp = await createApp({ windowMs: 60_000, limit: 2 });

    await request(countingApp).post("/login").send({});
    await request(countingApp).post("/login").send({});

    expect((await request(countingApp).post("/login").send({})).status).toBe(429);
  });

  it("should expose the rate limit headers", async () => {
    const response = await request(app).post("/login").send({});

    expect(response.headers["ratelimit-limit"] ?? response.headers["ratelimit"]).toBeDefined();
  });

  describe("client ip behind a proxy", () => {
    it("should ignore X-Forwarded-For when no proxy is trusted", async () => {
      const response = await request(await createApp({ windowMs: 60_000, limit: 3 }, 0))
        .get("/ip")
        .set("X-Forwarded-For", "203.0.113.7");

      expect(response.text).not.toContain("203.0.113.7");
    });

    it("should use X-Forwarded-For when one proxy is trusted", async () => {
      const response = await request(await createApp({ windowMs: 60_000, limit: 3 }, 1))
        .get("/ip")
        .set("X-Forwarded-For", "203.0.113.7");

      expect(response.text).toBe("203.0.113.7");
    });

    it("should count each client behind a trusted proxy separately", async () => {
      const proxied = await createApp({ windowMs: 60_000, limit: 1, skipSuccessfulRequests: true }, 1);

      await request(proxied).post("/login").set("X-Forwarded-For", "203.0.113.1").send({ fail: true });
      const sameClient = await request(proxied).post("/login").set("X-Forwarded-For", "203.0.113.1").send({ fail: true });
      const otherClient = await request(proxied).post("/login").set("X-Forwarded-For", "203.0.113.2").send({ fail: true });

      expect(sameClient.status).toBe(429);
      expect(otherClient.status).toBe(401);
    });

    it("should count by the given key instead of the IP, so changing the IP does not help", async () => {
      const perAccount = await createApp(
        { windowMs: 60_000, limit: 1, skipSuccessfulRequests: true, keyGenerator: (req) => String(req.body.account) },
        1,
      );

      await request(perAccount).post("/login").set("X-Forwarded-For", "203.0.113.1").send({ account: "a", fail: true });
      const sameAccountOtherIp = await request(perAccount)
        .post("/login")
        .set("X-Forwarded-For", "203.0.113.2")
        .send({ account: "a", fail: true });
      const otherAccountSameIp = await request(perAccount)
        .post("/login")
        .set("X-Forwarded-For", "203.0.113.1")
        .send({ account: "b", fail: true });

      expect(sameAccountOtherIp.status).toBe(429);
      expect(otherAccountSameIp.status).toBe(401);
    });

    it("should not trust a forged header when no proxy is trusted", async () => {
      const direct = await createApp({ windowMs: 60_000, limit: 1, skipSuccessfulRequests: true }, 0);

      await request(direct).post("/login").set("X-Forwarded-For", "203.0.113.1").send({ fail: true });
      const forged = await request(direct).post("/login").set("X-Forwarded-For", "203.0.113.2").send({ fail: true });

      expect(forged.status).toBe(429);
    });
  });
});
