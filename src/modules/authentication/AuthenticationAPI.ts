import type { NextFunction, Request, Response } from "express";
import cookieParser from "cookie-parser";
import { APIModule } from "../core/APIModule";
import { AuthenticationService } from "./AuthenticationService";
import { TypedRequestBody } from "../express/Express";
import { validateBody } from "@/middleware/validate";
import { typedHandler } from "@/utils/typedHandler";
import {
  RegisterBody,
  registerSchema,
  loginSchema,
  LoginBody,
  refreshSchema,
  RefreshBody,
  cookieModeRefreshSchema,
} from "./schema/authentication.schema";
import AuthenticationTokenService, { TokenPair } from "./AuthenticationTokenService";
import {
  clearRefreshTokenCookie,
  readRefreshTokenCookie,
  setRefreshTokenCookie,
  wantsCookieTransport,
} from "./refreshTokenCookie";
import { HttpError } from "@/utils/HttpError";
import {
  createLoginAccountRateLimiter,
  createLoginRateLimiter,
  createRegisterRateLimiter,
  createTokenRateLimiter,
} from "@/middleware/rateLimit";

/**
 * The body has to contain the refresh token, unless the client sends it as cookie. Then it may also send no body at
 * all, which leaves req.body undefined.
 */
function validateRefreshBody(req: Request, res: Response, next: NextFunction) {
  if (!wantsCookieTransport(req)) return validateBody(refreshSchema)(req, res, next);

  req.body ??= {};
  return validateBody(cookieModeRefreshSchema)(req, res, next);
}

/** the refresh token of the body, in cookie mode the one of the cookie when the body has none */
function incomingRefreshToken(req: TypedRequestBody<RefreshBody>): string | undefined {
  if (req.body.refreshToken) return req.body.refreshToken;
  return wantsCookieTransport(req) ? readRefreshTokenCookie(req) : undefined;
}

export class AuthenticationAPI extends APIModule {
  private readonly authenticationService: AuthenticationService;
  private readonly authenticationTokenService: AuthenticationTokenService;

  constructor() {
    super("authentication.api", "API Module for user authentication operations", "/auth", true);

    this.authenticationService = this.dependsOn(AuthenticationService);
    this.authenticationTokenService = this.dependsOn(AuthenticationTokenService);
  }

  protected initializeRoutes(): void {
    // only the authentication routes read cookies (the refresh token), no secret: the token itself is random
    this.router.use(cookieParser());
    this.router.post(
      "/register",
      createRegisterRateLimiter(),
      validateBody(registerSchema),
      typedHandler(this.register.bind(this)),
    );
    // the limit per account comes after the validation, because it counts by the normalized e-mail
    this.router.post(
      "/login",
      createLoginRateLimiter(),
      validateBody(loginSchema),
      createLoginAccountRateLimiter(),
      typedHandler(this.login.bind(this)),
    );
    this.router.post("/refresh", createTokenRateLimiter(), validateRefreshBody, typedHandler(this.refresh.bind(this)));
    // logout needs no access token: the refresh token itself proves that the client may revoke it,
    // so a client with an expired access token can still end its session on the server
    this.router.post("/logout", createTokenRateLimiter(), validateRefreshBody, typedHandler(this.logout.bind(this)));
  }

  private async checkMe(req: TypedRequestBody<{ user: object }>, res: Response) {
    res.json({ user: req.user });
  }

  /**
   * Answers with the new tokens. A client that asked for the cookie gets the refresh token only as cookie,
   * every other client gets it in the body as before.
   */
  private sendTokens(req: Request, res: Response, status: number, tokenPair: TokenPair, extra: object = {}) {
    const { accessToken, refreshToken, refreshTokenExpiresAt } = tokenPair;

    if (wantsCookieTransport(req)) {
      setRefreshTokenCookie(req, res, refreshToken, refreshTokenExpiresAt);
      res.status(status).json({ ...extra, accessToken });
      return;
    }

    res.status(status).json({ ...extra, accessToken, refreshToken });
  }

  /**
   * Register a new user and returns a jwt token for authentication
   */
  private async register(req: TypedRequestBody<RegisterBody>, res: Response) {
    const { email, username, password, firstName, lastName } = req.body;
    const { user, tokenPair } = await this.authenticationService.register(email, username, password, firstName, lastName);

    this.sendTokens(req, res, 201, tokenPair, { message: "User created", user });
  }

  /**
   * Login with an existing user.
   */
  private async login(req: TypedRequestBody<LoginBody>, res: Response) {
    const { email, password } = req.body;

    const tokenPair = await this.authenticationService.login(email, password);

    this.sendTokens(req, res, 201, tokenPair);
  }

  /**
   * Refresh token
   */
  private async refresh(req: TypedRequestBody<RefreshBody>, res: Response) {
    const refreshToken = incomingRefreshToken(req);
    // in cookie mode a missing cookie only means: not logged in
    if (!refreshToken) throw HttpError.unauthorized("Invalid refresh token");

    const tokenPair = await this.authenticationService.rotateRefreshToken(refreshToken);
    this.sendTokens(req, res, 200, tokenPair);
  }

  /**
   * Logout
   */
  private async logout(req: TypedRequestBody<RefreshBody>, res: Response) {
    const refreshToken = incomingRefreshToken(req);
    if (refreshToken) await this.authenticationService.revokeRefreshToken(refreshToken);
    if (wantsCookieTransport(req)) clearRefreshTokenCookie(req, res);
    res.json({ message: "Logged out successfully" });
  }
}

export default AuthenticationAPI;
