import type { Request, Response } from "express";
import { APIModule } from "../core/APIModule";
import { AuthenticationService } from "./AuthenticationService";
import { TypedRequestBody } from "../express/Express";
import { validateBody } from "@/middleware/validate";
import { RegisterBody, registerSchema, loginSchema, LoginBody, refreshSchema, RefreshBody } from "./schema/authentication.schema";
import TokenService, { TokenPair } from "./TokenService";
import { setRefreshTokenCookie, wantsCookieTransport } from "./refreshTokenCookie";
import {
  createLoginAccountRateLimiter,
  createLoginRateLimiter,
  createRegisterRateLimiter,
  createTokenRateLimiter,
} from "@/middleware/rateLimit";

export class AuthenticationAPI extends APIModule {
  protected authenticationService: AuthenticationService;
  protected tokenService: TokenService;

  constructor() {
    super("authentication.api", "API Module for user authentication operations", "/auth", true);

    this.authenticationService = this.dependsOn(AuthenticationService);
    this.tokenService = this.dependsOn(TokenService);
  }

  protected initializeRoutes(): void {
    this.router.post("/register", createRegisterRateLimiter(), validateBody(registerSchema), this.register.bind(this));
    // the limit per account comes after the validation, because it counts by the normalized e-mail
    this.router.post(
      "/login",
      createLoginRateLimiter(),
      validateBody(loginSchema),
      createLoginAccountRateLimiter(),
      this.login.bind(this),
    );
    this.router.post("/refresh", createTokenRateLimiter(), validateBody(refreshSchema), this.refresh.bind(this));
    // logout needs no access token: the refresh token itself proves that the client may revoke it,
    // so a client with an expired access token can still end its session on the server
    this.router.post("/logout", createTokenRateLimiter(), validateBody(refreshSchema), this.logout.bind(this));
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
    const { refreshToken } = req.body;

    const tokenPair = await this.authenticationService.rotateRefreshToken(refreshToken);
    this.sendTokens(req, res, 200, tokenPair);
  }

  /**
   * Logout
   */
  private async logout(req: TypedRequestBody<RefreshBody>, res: Response) {
    const { refreshToken } = req.body;
    if (refreshToken) await this.authenticationService.revokeRefreshToken(refreshToken);
    res.json({ message: "Logged out successfully" });
  }
}

export default AuthenticationAPI;
