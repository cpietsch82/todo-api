import type { Request, Response } from "express";
import { refreshSchema } from "./schema/authentication.schema";

/**
 * The refresh token as HttpOnly cookie. A client asks for it with the header X-Auth-Transport: cookie, every other
 * client keeps getting and sending the token in the body, so the api and the frontend can be deployed separately.
 *
 * The cookie is only sent to the authentication routes (Path), never by requests started from other sites
 * (SameSite=Strict) and cannot be read by JavaScript (HttpOnly). It is Secure when the request came in over https,
 * so it also works without https in a local network.
 */
export const REFRESH_TOKEN_COOKIE = "refresh_token";
export const REFRESH_TOKEN_COOKIE_PATH = "/api/auth";
export const AUTH_TRANSPORT_HEADER = "X-Auth-Transport";

/** whether the client wants the refresh token as cookie */
export function wantsCookieTransport(req: Request): boolean {
  return req.get(AUTH_TRANSPORT_HEADER)?.trim().toLowerCase() === "cookie";
}

/** sets the refresh token as cookie that lives exactly as long as the token */
export function setRefreshTokenCookie(req: Request, res: Response, token: string, expiresAt: Date): void {
  res.cookie(REFRESH_TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    path: REFRESH_TOKEN_COOKIE_PATH,
    secure: req.secure,
    maxAge: Math.max(0, expiresAt.getTime() - Date.now()),
  });
}

/**
 * The refresh token of the cookie. Anything that is no plain token (e.g. a value that cookie-parser turned into an
 * object, or one longer than any token) counts as no token.
 */
export function readRefreshTokenCookie(req: Request): string | undefined {
  const value: unknown = req.cookies?.[REFRESH_TOKEN_COOKIE];
  const parsed = refreshSchema.shape.refreshToken.safeParse(value);
  return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
}

/** removes the cookie, the attributes have to be the same as when it was set */
export function clearRefreshTokenCookie(req: Request, res: Response): void {
  res.clearCookie(REFRESH_TOKEN_COOKIE, {
    httpOnly: true,
    sameSite: "strict",
    path: REFRESH_TOKEN_COOKIE_PATH,
    secure: req.secure,
  });
}
