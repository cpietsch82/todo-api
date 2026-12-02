import express from "express";
import type { NextFunction, Request, Response, Express, Router, RequestHandler } from "express";
import { BaseModule } from "@/modules/core/BaseModule";
import env from "../../../env";
import http, { STATUS_CODES } from "http";
import helmet from "helmet";
import cors from "cors";
import { createApiRateLimiter } from "@/middleware/rateLimit";
import compression from "compression";
import { randomUUID } from "crypto";
import { httpLogger } from "@/middleware/httpLogger";
import { createAuthMiddleware } from "@/middleware/authenticateToken";
import { additionalRequestDetailsForTesting } from "@/middleware/additionalRequestDetailsForTesting";
import { globalErrorHandler } from "@/middleware/globalErrorHandler";
import AuthenticationTokenService from "@/modules/authentication/AuthenticationTokenService";
import { requireAuthentication } from "@/middleware/permissions";
// import https from "https";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { VersionService } from "./VersionService";
import { INSUFFICIENT_PERMISSIONS_MESSAGE } from "@/utils/HttpError";
import { errorResponseBody } from "@/utils/errorResponse";

// Extend Express's Response type to include custom response methods
declare global {
  namespace Express {
    interface Response {
      respondError: (message: string, status?: number, returnMessage?: boolean) => Response;
      respondAuthorizationRequired: (message?: string, returnMessage?: boolean) => Response;
      respondAuthorizationInsufficient: (message?: string, returnMessage?: boolean) => Response;
      respondBadRequest: (message?: string, returnMessage?: boolean) => Response;
      respondConflict: (message?: string, returnMessage?: boolean) => Response;
      respondTooManyRequests: (message?: string, returnMessage?: boolean) => Response;
      respondInternalServerError: (message?: string, returnMessage?: boolean) => Response;
      respondMissingParameter: (param: string, status?: number, returnMessage?: boolean) => Response;
      respondMissingBody: (status?: number, returnMessage?: boolean) => Response;
      respondInvalidParameter: (
        param: string,
        explanation?: string,
        status?: number,
        returnMessage?: boolean,
      ) => Response;
      respondServiceUnavailable: (message: string, status?: number, returnMessage?: boolean) => Response;
      respondOkNoContent: () => Response;
      respondNotFound: (message?: string) => Response;
    }
  }
}

// maximum size of a request body, bigger bodies are answered with 413
export const BODY_LIMIT = "100kb";

/**
 * Tells express how many reverse proxies are in front of the API, so `req.ip` (and with it the rate limit)
 * uses the client IP from X-Forwarded-For. Never use `true` here: then the header can be forged by any client.
 */
/**
 * The origins of ALLOWED_ORIGINS (comma separated, spaces and empty entries ignored). Without any, no foreign origin
 * may call the api from a browser; the own frontend uses the same origin and needs none. A wildcard is not supported:
 * the api allows credentials (the refresh token cookie), which browsers never combine with "*".
 */
export function parseAllowedOrigins(value: string): string[] {
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export function configureTrustProxy(app: Express, trustedProxies: number): void {
  app.set("trust proxy", trustedProxies > 0 ? trustedProxies : false);
}

export type HTTPMethod = "get" | "post" | "put" | "delete" | "patch" | "options" | "head" | "all";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AsyncRequestHandler = (req: Request, res: Response, next: NextFunction) => Promise<any> | any;
export type RouteHandler = RequestHandler | AsyncRequestHandler | Array<RequestHandler | AsyncRequestHandler>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ParamHandler = (req: Request, res: Response, next: NextFunction, name: string) => Promise<any> | any;
// export type UnhandledRequestError = (err: Error, req: Request, res: Response, next: NextFunction) => Promise<any> | any;

export interface SubRouter {
  route: (...paths: string[]) => SubRouter;
  use: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  all: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  get: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  post: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  put: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  delete: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  patch: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  options: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  head: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => void;
  param: (name: string, handler: ParamHandler) => void;
  toString: () => string;
}

// Base Types
export type TypedRequestBody<TBody> = Omit<Request, "body"> & {
  body: TBody;
};

export type TypedRequestParams<TParams> = Omit<Request, "params"> & {
  params: TParams;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TypedRequest<TParams = any, TBody = any, TQuery = any> = Omit<Request, "params" | "body" | "query"> & {
  params: TParams;
  body: TBody;
  query: TQuery;
};

// // ✅ Authenticated Request (with User)
// export interface AuthenticatedRequest extends Request {
//   user: JwtPayload; // User is not optional (because it's authenticated)
// }

// // ✅ Authenticated + Typed Body
// export type AuthenticatedRequestBody<TBody> = Omit<AuthenticatedRequest, "body"> & {
//   body: TBody;
// };

// // ✅ Authenticated + Typed Params
// export type AuthenticatedRequestParams<TParams> = Omit<AuthenticatedRequest, "params"> & {
//   params: TParams;
// };

// // ✅ Authenticated + Typed Body + Params + Query (complete)
// export type AuthenticatedTypedRequest<TParams = any, TBody = any, TQuery = any> = Omit<
//   AuthenticatedRequest,
//   "params" | "body" | "query"
// > & {
//   params: TParams;
//   body: TBody;
//   query: TQuery;
//   user: JwtPayload;
// };

export class ExpressAPI extends BaseModule {
  private readonly app: Express;

  private readonly router: Router;
  private readonly preAuthRouter: Router;
  private server: http.Server | null = null;
  private readonly authenticationTokenService: AuthenticationTokenService;
  private readonly versionService: VersionService;

  static makeRequestLabel(req: Request) {
    return `${req.method ?? "request"} on ${req.originalUrl}`;
  }

  constructor() {
    super("express.api", "Module for Express API Configuration");

    this.app = express();
    this.app.use(this.addResponseHandler.bind(this));

    this.router = express.Router();
    this.preAuthRouter = express.Router();

    this.authenticationTokenService = this.dependsOn(AuthenticationTokenService);
    this.versionService = this.dependsOn(VersionService);

    this.setupMiddleware();
  }

  private setupMiddleware(): void {
    configureTrustProxy(this.app, env.TRUST_PROXY);

    // The order matters: everything that rejects or throttles a request has to come before the body is parsed,
    // so rejected requests cannot make the server parse big bodies.
    // security headers
    this.app.use(helmet());
    // CORS - cross origin resource sharing
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    this.app.use(
      cors({
        origin: allowedOrigins.length > 0 ? allowedOrigins : false,
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
        // X-Auth-Transport: the client asks for the refresh token as cookie, see refreshTokenCookie.ts
        allowedHeaders: ["Content-Type", "Authorization", "X-Auth-Transport"],
      }),
    );
    // request ID for tracing
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).id = randomUUID();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      res.setHeader("X-Request-ID", (req as any).id);
      next();
    });
    // request logging (before the rate limit, so rejected requests are logged as well)
    this.app.use(httpLogger);
    // rate limiting
    this.app.use("/api/", createApiRateLimiter());
    // response compression, a server-sent event stream must not be buffered by it
    this.app.use(
      compression({
        filter: (req, res) =>
          !String(res.getHeader("Content-Type") ?? "").startsWith("text/event-stream") && compression.filter(req, res),
      }),
    );
    // body parsing, only json is accepted
    this.app.use(express.json({ limit: BODY_LIMIT }));

    const authenticate = createAuthMiddleware(this.authenticationTokenService);
    this.router.use(authenticate);
    this.router.use(this.preAuthRouter);
    this.router.use(requireAuthentication());
    // errors of the authentication and of the public routes (auth, health, version); the routes of the modules are
    // added to the router later, their errors go on to the error handler of the app below
    this.router.use(globalErrorHandler("Unhandled error in a public route or the authentication"));
    this.router.use(additionalRequestDetailsForTesting);

    // use api sub route per default
    this.app.use("/api", this.router);

    // api version check
    this.preAuthRouter.get("/version", async (_req: Request, res: Response) => {
      const versionInfo = this.versionService.getVersionInfo()

      res.json(versionInfo)
    })

    // api health check
    this.preAuthRouter.get("/health", async (_req: Request, res: Response) => {
      try {
        await db.execute(sql`SELECT 1`);
        res.json({
          status: "OK",
          db: "connected",
          timestamp: new Date().toISOString(),
          uptime: process.uptime(),
        });
      } catch (error) {
        // under err, so the serializer of the logger removes the values of a failed query
        this.logger.error({ err: error }, "Health check: database unreachable");
        res.status(503).json({
          status: "degraded",
          db: "unreachable",
          timestamp: new Date().toISOString(),
          uptime: process.uptime(),
        });
      }
    });

    // 404 Handler
    this.app.use((req: Request, res: Response) => {
      this.logger.warn({ path: req.path, method: req.method }, "Route not found");
      res.respondNotFound(`Route ${req.path} not found.`);
    });

    this.app.use(globalErrorHandler("Unhandled error"));
  }

  // for later https availability
  /**
   * @returns an option object to configure the server's TLSSecureContext or so from {@link #credentials}
   */
  // buildSecureContextOptions() {
  //   this.console.info("loaded certificate is valid until", this.credentials.certificateChain[0].validity.notAfter);
  //   return {
  //     key: pki.privateKeyToPem(this.credentials.privateKey),
  //     cert: this.credentials.certificateChain.map((cert) => pki.certificateToPem(cert)).join(""),
  //   };
  // }

  /**
   * Added predefined response handlers to the response object from express
   */
  private addResponseHandler(req: Request, res: Response, next: NextFunction) {
    res.respondError = (message: string, status = 500, returnMessage = false) =>
      this.respondError(req, res, message, status, returnMessage);
    res.respondAuthorizationRequired = (message = "Authorization required!", returnMessage = false) =>
      res.respondError(message, 401, returnMessage);
    // the reason of a 403 (e.g. which permission is missing) would reveal the permission model to the client, so it
    // is only logged; the developer flag EXPOSE_ERROR_DETAILS (not possible in production) sends it as well
    res.respondAuthorizationInsufficient = (message = INSUFFICIENT_PERMISSIONS_MESSAGE, returnMessage = false) => {
      if (env.EXPOSE_ERROR_DETAILS) return res.respondError(message, 403, returnMessage);

      if (message !== INSUFFICIENT_PERMISSIONS_MESSAGE) {
        this.logger.warn(
          { reason: message, userId: req.user?.id, path: req.baseUrl + req.path, method: req.method },
          "Access denied",
        );
      }
      return res.respondError(INSUFFICIENT_PERMISSIONS_MESSAGE, 403, returnMessage);
    };
    // the messages of the following helpers are always written by us, so they are sent by default
    res.respondBadRequest = (message = "Bad request", returnMessage = true) =>
      res.respondError(message, 400, returnMessage);
    res.respondConflict = (message = "Conflict", returnMessage = true) => res.respondError(message, 409, returnMessage);
    res.respondTooManyRequests = (message = "Too many requests", returnMessage = true) =>
      res.respondError(message, 429, returnMessage);
    res.respondInternalServerError = (message = "Internal Server Error", returnMessage = true) =>
      res.respondError(message, 500, returnMessage);
    res.respondMissingParameter = (param, status = 400, returnMessage = true) =>
      res.respondError(`missing parameter ${param}`, status, returnMessage);
    res.respondMissingBody = (status = 400, returnMessage = true) =>
      res.respondError("missing body", status, returnMessage);
    res.respondInvalidParameter = (param, explanation = undefined, status = 400, returnMessage = true) => {
      let message = `parameter ${param} has invalid value`;
      if (explanation) message += `: ${explanation}`;
      return res.respondError(message, status, returnMessage);
    };
    res.respondServiceUnavailable = (message, status = 503, returnMessage = true) =>
      res.respondError(message, status, returnMessage);
    res.respondOkNoContent = () => res.status(204).end();
    res.respondNotFound = (message = "Not found.") => res.respondError(message, 404, true);
    // res.betterRespondNotFound = (message = "Not found.") => res.status(410).send(message)
    return next();
  }

  private respondError(_req: Request, res: Response, message: string, status = 500, returnMessage = false) {
    if (typeof message !== "string" || typeof status !== "number")
      throw new Error(
        "don't mix up your parameters please (this is otherwise reported as an express deprecation warning, which is hard to locate the origin)!",
      );
    // every error is answered as JSON (ErrorResponseBody); without returnMessage the message stays internal and only
    // the general text of the status is sent
    const publicMessage = returnMessage ? message : (STATUS_CODES[status] ?? "Error");
    return res.status(status).json(errorResponseBody(publicMessage));
  }

  // helper method for typesafe apply calls
  private applyHandlers(method: HTTPMethod, router: Router, handlers: RequestHandler[]): void {
    const routerMethod = router[method] as (...args: RequestHandler[]) => Router;
    routerMethod.apply(router, handlers);
  }

  // because typescript is sometimes to strict and cannot calculate how many paths exists during compile time
  // so the only solution here is to use the apply function to avoid typescript parsing
  private useWithPaths(parentRouter: Router, paths: string[], router: Router): void {
    const args = [...paths, router];
    (parentRouter.use as (...args: unknown[]) => Router).apply(parentRouter, args);
  }

  preAuthRoute(...paths: string[]): SubRouter {
    return this.route(this.preAuthRouter, ...paths);
  }

  route(parentRouter: Router | string, ...paths: string[]): SubRouter {
    let actualParentRouter: Router;
    let actualPaths: string[];

    if (typeof parentRouter === "string") {
      // case 1: api.route("/todos")
      actualPaths = [parentRouter, ...paths];
      actualParentRouter = this.router;
    } else {
      // case 2: api.route(existingRouter, "/subtask")
      actualParentRouter = parentRouter;
      actualPaths = paths;
    }

    const router = express.Router();
    this.useWithPaths(actualParentRouter, actualPaths, router);

    const subRouterRouter = express.Router();
    router.use(subRouterRouter);

    // helper for HTTP methods with optional path
    const createMethodHandler = (method: HTTPMethod) => {
      return (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => {
        this.applyHandlers(method, router, [pathOrHandler, ...handlers] as RequestHandler[]);
      };
    };

    return {
      route: (...routePaths: string[]) => this.route(subRouterRouter, ...routePaths),

      use: (pathOrHandler: string | RouteHandler, ...handlers: RouteHandler[]) => {
        router.use(...([pathOrHandler, ...handlers] as Parameters<typeof router.use>));
      },

      all: createMethodHandler("all"),
      get: createMethodHandler("get"),
      post: createMethodHandler("post"),
      put: createMethodHandler("put"),
      delete: createMethodHandler("delete"),
      patch: createMethodHandler("patch"),
      options: createMethodHandler("options"),
      head: createMethodHandler("head"),

      param: (name: string, handler: ParamHandler) => {
        router.param(name, handler);
      },

      toString: () => String(actualParentRouter) + actualPaths[0],
    };
  }

  listen(port: number = env.PORT, callback?: () => void): http.Server {
    // the router is already mounted under /api (setupMiddleware); mounting it here again would serve every route
    // without the prefix (and without the api rate limit) as soon as the 404 handler moved behind it
    this.server = http.createServer(this.app);

    this.server.listen(port, () => {
      this.logger.info(`🚀 Server is running on http://localhost:${port}`);
      if (callback) callback();
    });

    return this.server;
  }

  async close(): Promise<void> {
    if (!this.server) throw new Error("Server was not started yet");

    return new Promise((resolve, reject) => {
      this.server!.close((err) => {
        if (err) {
          this.logger.error({ err }, "Error while closing server");
          reject(err);
        } else {
          this.logger.info("Server has been shut down");
          resolve();
        }
      });
    });
  }

  getServer(): http.Server | null {
    return this.server;
  }

  getApp(): Express {
    return this.app;
  }

  getRouter(): Router {
    return this.router;
  }
}

export default ExpressAPI;
