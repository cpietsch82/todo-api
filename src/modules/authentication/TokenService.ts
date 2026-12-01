import { BaseModule } from "../core/BaseModule";
import { JWTPayload, jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import crypto from "node:crypto";
import env from "../../../env";
import UserService from "../users/UserService";
import { buildJwtClaims, type Permission } from "../authorization/permissions";
import AuthorizationService from "../authorization/AuthorizationService";
import { db } from "@/db";
import { and, desc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { refreshTokens } from "./schema/authentication.schema";

// Access tokens are only accepted when they were issued by this api for this api, signed with HS256.
export const JWT_ISSUER = "todo-api";
export const JWT_AUDIENCE = "todo-api";
const JWT_ALGORITHM = "HS256";

// structure of the claims of our access tokens, so a token with a wrong structure is rejected instead of cast
const jwtPayloadSchema = z
  .object({
    sub: z.string(),
    id: z.uuid(),
    email: z.string(),
    username: z.string(),
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
  })
  .refine((claims) => claims.sub === claims.id, { message: "sub does not match id" });

export interface JwtPayload extends JWTPayload {
  id: string;
  email: string;
  username: string;
  roles: string[];
  permissions: Permission[];
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  /** when the refresh token expires, e.g. for the lifetime of a cookie that carries it */
  refreshTokenExpiresAt: Date;
}

/** The login a rotated refresh token belongs to. */
export interface RefreshTokenFamily {
  familyId: string;
  familyCreatedAt: Date;
}

// A rotated token that is presented again within this time is treated as a parallel request of the same client
// (e.g. two tabs), not as theft.
export const REFRESH_TOKEN_REUSE_GRACE_MS = 10_000;

class TokenService extends BaseModule {
  protected userService: UserService;
  protected authorizationService: AuthorizationService;

  constructor() {
    super("auth.token.service", "Business Logic for Token Management");

    this.userService = this.dependsOn(UserService);
    this.authorizationService = this.dependsOn(AuthorizationService);
  }

  // ---------------------------------------------------------------------------
  // Refresh tokens are persisted in the refresh_tokens table (only as sha256 hash)
  // ---------------------------------------------------------------------------
  private hashToken(token: string): string {
    return crypto.createHash("sha256").update(token).digest("hex");
  }

  async generateAccessToken(payload: JwtPayload): Promise<string> {
    const secret = env.ACCESS_TOKEN_SECRET;
    const secretKey = crypto.createSecretKey(secret, "utf-8");

    return new SignJWT(payload)
      .setProtectedHeader({ alg: JWT_ALGORITHM })
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setSubject(payload.id)
      .setIssuedAt()
      .setExpirationTime(env.ACCESS_TOKEN_TTL)
      .sign(secretKey);
  }

  /** The moment a login (token family) ends, however often its token was rotated. */
  private familyEnd(familyCreatedAt: Date): Date {
    return new Date(familyCreatedAt.getTime() + env.REFRESH_TOKEN_FAMILY_MAX_AGE_MS);
  }

  /** Ends a login: removes every token of the family, the used ones included. */
  private async revokeFamily(familyId: string): Promise<void> {
    await db.delete(refreshTokens).where(eq(refreshTokens.familyId, familyId));
  }

  /**
   * Creates a new refresh token. Tokens which are created by a rotation pass the family of the rotated token,
   * a login starts a new family. A token never outlives its family.
   * Only the newest REFRESH_TOKEN_MAX_PER_USER unused tokens of a user are kept.
   */
  async generateRefreshToken(id: string, family?: RefreshTokenFamily): Promise<string> {
    return (await this.issueRefreshToken(id, family)).token;
  }

  /** creates a refresh token as described at generateRefreshToken and tells when it expires */
  private async issueRefreshToken(id: string, family?: RefreshTokenFamily): Promise<{ token: string; expiresAt: Date }> {
    // Cryptographically random opaque token (not a JWT) – harder to forge,
    // easier to revoke without sharing secrets.
    const token = crypto.randomBytes(64).toString("hex");
    const now = new Date();
    const familyEnd = this.familyEnd(family?.familyCreatedAt ?? now);
    const expiresAt = new Date(Math.min(now.getTime() + env.REFRESH_TOKEN_TTL_MS, familyEnd.getTime()));

    await db.transaction(async (tx) => {
      await tx.insert(refreshTokens).values({
        userId: id,
        familyId: family?.familyId,
        // a login starts now, so the family starts with the same moment its end was calculated from
        familyCreatedAt: family?.familyCreatedAt ?? now,
        tokenHash: this.hashToken(token),
        expiresAt,
      });

      const surplus = await tx
        .select({ refreshTokenId: refreshTokens.refreshTokenId })
        .from(refreshTokens)
        .where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.usedAt)))
        .orderBy(desc(refreshTokens.seq))
        .offset(env.REFRESH_TOKEN_MAX_PER_USER);

      if (surplus.length > 0) {
        await tx.delete(refreshTokens).where(
          inArray(
            refreshTokens.refreshTokenId,
            surplus.map((row) => row.refreshTokenId),
          ),
        );
      }
    });

    return { token, expiresAt };
  }

  async generateTokenPair(payload: JwtPayload, family?: RefreshTokenFamily): Promise<TokenPair> {
    const accessToken = await this.generateAccessToken(payload);
    const { token: refreshToken, expiresAt: refreshTokenExpiresAt } = await this.issueRefreshToken(payload.id, family);

    return { accessToken, refreshToken, refreshTokenExpiresAt };
  }

  // ---------------------------------------------------------------------------
  // Token validation
  // ---------------------------------------------------------------------------

  async verifyAccessToken(token: string): Promise<JwtPayload> {
    const secretKey = crypto.createSecretKey(env.ACCESS_TOKEN_SECRET, "utf-8");
    const { payload } = await jwtVerify(token, secretKey, {
      algorithms: [JWT_ALGORITHM],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      requiredClaims: ["sub", "iat", "exp"],
    });
    jwtPayloadSchema.parse(payload);

    return payload as JwtPayload;
  }

  async rotateRefreshToken(incomingToken: string): Promise<{ tokenPair: TokenPair; id: string }> {
    const tokenHash = this.hashToken(incomingToken);

    // Mark the token as used (rotation – prevents replay attacks). Claim and read happen in one statement,
    // so a token can never be redeemed twice, even concurrently.
    const [claimed] = await db
      .update(refreshTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.usedAt)))
      .returning();

    if (!claimed) {
      await this.handleUnclaimedToken(tokenHash);
    }

    // the login is over, however valid the token itself still is (e.g. the maximum age was lowered)
    if (this.familyEnd(claimed.familyCreatedAt) < new Date()) {
      await this.revokeFamily(claimed.familyId);
      throw new Error("REFRESH_TOKEN_EXPIRED");
    }

    if (claimed.expiresAt < new Date()) {
      await db.delete(refreshTokens).where(eq(refreshTokens.refreshTokenId, claimed.refreshTokenId));
      throw new Error("REFRESH_TOKEN_EXPIRED");
    }

    const user = await this.userService.getUserById(claimed.userId);
    if (!user) throw new Error("UNKNOWN_USER");
    const authorization = await this.authorizationService.getAuthorizationForUser(claimed.userId);
    const tokenPair = await this.generateTokenPair(buildJwtClaims(user, authorization), {
      familyId: claimed.familyId,
      familyCreatedAt: claimed.familyCreatedAt,
    });

    return { tokenPair, id: claimed.userId };
  }

  /**
   * Decides why a token could not be claimed: it is unknown, its login is over, it expired unused,
   * or it was already used. A token that is used again after the grace period was most likely stolen, so its whole
   * family is revoked – as long as the login lives, whatever the expiry of the rotated token itself.
   * Always throws.
   */
  private async handleUnclaimedToken(tokenHash: string): Promise<never> {
    const [stored] = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, tokenHash)).limit(1);

    if (!stored) throw new Error("REFRESH_TOKEN_INVALID");
    if (this.familyEnd(stored.familyCreatedAt) < new Date()) {
      await this.revokeFamily(stored.familyId);
      throw new Error("REFRESH_TOKEN_EXPIRED");
    }
    if (!stored.usedAt && stored.expiresAt < new Date()) throw new Error("REFRESH_TOKEN_EXPIRED");

    const usedAgoMs = stored.usedAt ? Date.now() - stored.usedAt.getTime() : Infinity;
    if (usedAgoMs <= REFRESH_TOKEN_REUSE_GRACE_MS) throw new Error("REFRESH_TOKEN_INVALID");

    await this.revokeFamily(stored.familyId);
    this.logger.warn(
      { userId: stored.userId, familyId: stored.familyId },
      "Reuse of a rotated refresh token detected, all tokens of this login were revoked",
    );
    throw new Error("REFRESH_TOKEN_REUSED");
  }

  // ---------------------------------------------------------------------------
  // Revocation
  // ---------------------------------------------------------------------------

  /**
   * Logout: ends the whole login of the given token, not only the token. Otherwise a thief could log out with a
   * stolen, already rotated token and so remove the evidence that reveals the theft, while keeping the new token.
   * A logout with a token that was rotated before the grace period is reported like a reuse.
   */
  async revokeRefreshToken(token: string): Promise<void> {
    const [stored] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, this.hashToken(token)))
      .limit(1);
    if (!stored) return;

    await this.revokeFamily(stored.familyId);

    if (stored.usedAt && Date.now() - stored.usedAt.getTime() > REFRESH_TOKEN_REUSE_GRACE_MS) {
      this.logger.warn(
        { userId: stored.userId, familyId: stored.familyId },
        "Logout with a rotated refresh token, all tokens of this login were revoked",
      );
    }
  }

  async revokeAllRefreshTokensForUser(id: string): Promise<void> {
    await db.delete(refreshTokens).where(eq(refreshTokens.userId, id));
  }

  /**
   * Removes unused tokens that expired and every token of a login after its maximum age, e.g. to be called by a
   * cleanup job. Used (rotated) tokens are kept as long as their login lives, so their reuse is always detected.
   * @returns the number of removed tokens
   */
  async deleteExpiredRefreshTokens(): Promise<number> {
    const now = Date.now();
    const removed = await db
      .delete(refreshTokens)
      .where(
        or(
          and(isNull(refreshTokens.usedAt), lt(refreshTokens.expiresAt, new Date(now))),
          lt(refreshTokens.familyCreatedAt, new Date(now - env.REFRESH_TOKEN_FAMILY_MAX_AGE_MS)),
        ),
      )
      .returning({ refreshTokenId: refreshTokens.refreshTokenId });

    return removed.length;
  }
}

export default TokenService;
