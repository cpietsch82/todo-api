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
import { refreshTokens, type RefreshTokenRecord } from "./schema/authentication.schema";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | DbTransaction;

/** why a refresh token cannot be rotated; the revocation that goes with it is already done in the transaction */
interface RotationRejection {
  reason: "REFRESH_TOKEN_INVALID" | "REFRESH_TOKEN_EXPIRED" | "REFRESH_TOKEN_REUSED";
  /** set for a reuse after the grace period: the login that was revoked because of it */
  revoked?: { userId: string; familyId: string };
}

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
  private async revokeFamily(familyId: string, executor: Executor = db): Promise<void> {
    await executor.delete(refreshTokens).where(eq(refreshTokens.familyId, familyId));
  }

  /**
   * Creates a new refresh token. Tokens which are created by a rotation pass the family of the rotated token,
   * a login starts a new family. A token never outlives its family.
   * Only the newest REFRESH_TOKEN_MAX_PER_USER unused tokens of a user are kept.
   */
  async generateRefreshToken(id: string, family?: RefreshTokenFamily): Promise<string> {
    return (await this.issueRefreshToken(id, family)).token;
  }

  /**
   * creates a refresh token as described at generateRefreshToken and tells when it expires
   * @param tx the running transaction (the rotation), otherwise an own one is used
   */
  private async issueRefreshToken(
    id: string,
    family?: RefreshTokenFamily,
    tx?: DbTransaction,
  ): Promise<{ token: string; expiresAt: Date }> {
    // Cryptographically random opaque token (not a JWT) – harder to forge,
    // easier to revoke without sharing secrets.
    const token = crypto.randomBytes(64).toString("hex");
    const now = new Date();
    const familyEnd = this.familyEnd(family?.familyCreatedAt ?? now);
    const expiresAt = new Date(Math.min(now.getTime() + env.REFRESH_TOKEN_TTL_MS, familyEnd.getTime()));

    const store = async (tx: DbTransaction) => {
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
    };
    await (tx ? store(tx) : db.transaction(store));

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

  /**
   * Exchanges a refresh token for a new pair (rotation). The new token belongs to the same login (family).
   *
   * Marking the old token and creating the new one happen in one transaction: when anything fails in between (the
   * database, a restart), nothing changed and the client can simply try again with its token. Otherwise the token
   * would be used up without a successor, and the next try would look like the reuse of a stolen token.
   * Everything that can fail without writing (user, roles, signing the access token) is done before.
   * @throws Error REFRESH_TOKEN_INVALID, REFRESH_TOKEN_EXPIRED, REFRESH_TOKEN_REUSED or UNKNOWN_USER
   */
  async rotateRefreshToken(incomingToken: string): Promise<{ tokenPair: TokenPair; id: string }> {
    const tokenHash = this.hashToken(incomingToken);

    const [owner] = await db
      .select({ userId: refreshTokens.userId })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!owner) throw new Error("REFRESH_TOKEN_INVALID");
    const user = await this.userService.getUserById(owner.userId);
    if (!user) throw new Error("UNKNOWN_USER");
    const authorization = await this.authorizationService.getAuthorizationForUser(owner.userId);
    const accessToken = await this.generateAccessToken(buildJwtClaims(user, authorization));

    type Outcome = { rejection: RotationRejection } | { successor: { token: string; expiresAt: Date } };
    const outcome = await db.transaction(async (tx): Promise<Outcome> => {
      // concurrent rotations of the same token wait here, the second one then sees it used (within the grace period)
      const [stored] = await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, tokenHash)).for("update");
      if (!stored) return { rejection: { reason: "REFRESH_TOKEN_INVALID" } };

      const rejection = await this.rejectRotation(stored, tx);
      if (rejection) return { rejection };

      await tx.update(refreshTokens).set({ usedAt: new Date() }).where(eq(refreshTokens.refreshTokenId, stored.refreshTokenId));
      const successor = await this.issueRefreshToken(
        stored.userId,
        { familyId: stored.familyId, familyCreatedAt: stored.familyCreatedAt },
        tx,
      );
      return { successor };
    });

    if ("rejection" in outcome) {
      const { reason, revoked } = outcome.rejection;
      if (revoked) this.logger.warn(revoked, "Reuse of a rotated refresh token detected, all tokens of this login were revoked");
      throw new Error(reason);
    }

    const { token: refreshToken, expiresAt: refreshTokenExpiresAt } = outcome.successor;
    return { tokenPair: { accessToken, refreshToken, refreshTokenExpiresAt }, id: owner.userId };
  }

  /**
   * Decides under the lock of the token whether it may be rotated: not when its login is over, when it expired
   * unused, or when it was already used. A token that is used again after the grace period was most likely stolen,
   * so its whole family is revoked – as long as the login lives, whatever the expiry of the rotated token itself.
   * The revocations are part of the transaction and stay, the caller throws only after the commit.
   * @returns undefined when the token may be rotated
   */
  private async rejectRotation(stored: RefreshTokenRecord, tx: DbTransaction): Promise<RotationRejection | undefined> {
    // the login is over, however valid the token itself still is (e.g. the maximum age was lowered)
    if (this.familyEnd(stored.familyCreatedAt) < new Date()) {
      await this.revokeFamily(stored.familyId, tx);
      return { reason: "REFRESH_TOKEN_EXPIRED" };
    }

    if (stored.usedAt) {
      if (Date.now() - stored.usedAt.getTime() <= REFRESH_TOKEN_REUSE_GRACE_MS) return { reason: "REFRESH_TOKEN_INVALID" };

      await this.revokeFamily(stored.familyId, tx);
      return { reason: "REFRESH_TOKEN_REUSED", revoked: { userId: stored.userId, familyId: stored.familyId } };
    }

    if (stored.expiresAt < new Date()) {
      await tx.delete(refreshTokens).where(eq(refreshTokens.refreshTokenId, stored.refreshTokenId));
      return { reason: "REFRESH_TOKEN_EXPIRED" };
    }

    return undefined;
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
