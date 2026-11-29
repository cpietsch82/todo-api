import { resolveModule } from "@modules/core/resolveModule";
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { AuthorizationService } from "@modules/authorization/AuthorizationService";
import { roles, userRoles } from "@modules/authorization/schema/authorization.schema";
import { DOCKER_PERMISSIONS, ROLE_PERMISSIONS } from "@modules/authorization/permissions";
import { NON_EXISTENT_UUID, generateUser } from "@tests/test.helpers";
// registers the database cleanup hooks (users are removed after each test)
import "@tests/integration.setup";
import type { User } from "@/db/schema";

describe("AuthorizationService", () => {
  const service = resolveModule(AuthorizationService);
  let testUser: User;

  const getAssignedRoleNames = async (userId: string) => {
    const rows = await db
      .select({ name: roles.name })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.roleId))
      .where(eq(userRoles.userId, userId));

    return rows.map((row) => row.name);
  };

  beforeEach(async () => {
    testUser = await generateUser();
  });

  // ---------------------------------------------------------------------------
  // assignRoleToUser
  // ---------------------------------------------------------------------------
  describe("assignRoleToUser", () => {
    it("should assign an existing role to a user", async () => {
      await service.assignRoleToUser(testUser.userId, "admin");

      expect(await getAssignedRoleNames(testUser.userId)).toContain("admin");
    });

    it("should not create a duplicate when the role is assigned twice", async () => {
      await service.assignRoleToUser(testUser.userId, "user");
      await service.assignRoleToUser(testUser.userId, "user");

      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["user"]);
    });

    it("should throw ROLE_NOT_FOUND for an unknown role", async () => {
      await expect(service.assignRoleToUser(testUser.userId, "does-not-exist")).rejects.toThrow(
        "ROLE_NOT_FOUND:does-not-exist",
      );
    });

    it("should fail for a non-existent user", async () => {
      await expect(service.assignRoleToUser(NON_EXISTENT_UUID, "user")).rejects.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // ensureDefaultRoleAssignment
  // ---------------------------------------------------------------------------
  describe("ensureDefaultRoleAssignment", () => {
    it("should assign the default user role when the user has no role", async () => {
      await service.ensureDefaultRoleAssignment(testUser.userId);

      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["user"]);
    });

    it("should keep an existing role and not add the default role", async () => {
      await service.assignRoleToUser(testUser.userId, "admin");

      await service.ensureDefaultRoleAssignment(testUser.userId);

      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["admin"]);
    });
  });

  // ---------------------------------------------------------------------------
  // getAuthorizationForUser
  // ---------------------------------------------------------------------------
  describe("getAuthorizationForUser", () => {
    it("should resolve the default user role and its permissions", async () => {
      const result = await service.getAuthorizationForUser(testUser.userId);

      expect(result.roles).toEqual(["user"]);
      expect(result.permissions).toHaveLength(ROLE_PERMISSIONS.user.length);
      expect(result.permissions).toEqual(expect.arrayContaining([...ROLE_PERMISSIONS.user]));
      expect(result.permissions).not.toContain("admin:all");
    });

    it("should resolve the admin role including admin:all", async () => {
      await service.assignRoleToUser(testUser.userId, "admin");

      const result = await service.getAuthorizationForUser(testUser.userId);

      expect(result.roles).toEqual(["admin"]);
      expect(result.permissions).toContain("admin:all");
      expect(result.permissions).toHaveLength(ROLE_PERMISSIONS.admin.length);
    });

    it("should resolve users:list only for the admin role", async () => {
      const normalUser = await service.getAuthorizationForUser(testUser.userId);
      await service.assignRoleToUser(testUser.userId, "admin");
      const admin = await service.getAuthorizationForUser(testUser.userId);

      expect(normalUser.permissions).not.toContain("users:list");
      expect(admin.permissions).toContain("users:list");
    });

    it("should merge multiple roles without duplicate permissions", async () => {
      await service.assignRoleToUser(testUser.userId, "user");
      await service.assignRoleToUser(testUser.userId, "admin");

      const result = await service.getAuthorizationForUser(testUser.userId);

      expect(result.roles).toHaveLength(2);
      expect(result.roles).toEqual(expect.arrayContaining(["user", "admin"]));
      expect(result.permissions).toHaveLength(new Set(result.permissions).size);
      expect(result.permissions).toHaveLength(ROLE_PERMISSIONS.admin.length);
    });

    it("should persist the default role assignment for a user without roles", async () => {
      await service.getAuthorizationForUser(testUser.userId);

      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["user"]);
    });

    it("should fail for a non-existent user", async () => {
      await expect(service.getAuthorizationForUser(NON_EXISTENT_UUID)).rejects.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // getStoredAuthorization
  // ---------------------------------------------------------------------------
  describe("getStoredAuthorization", () => {
    it("should return undefined for a user that does not exist", async () => {
      expect(await service.getStoredAuthorization(NON_EXISTENT_UUID)).toBeUndefined();
    });

    it("should return no roles for a user without a role and not assign the default role", async () => {
      const result = await service.getStoredAuthorization(testUser.userId);

      expect(result).toEqual({ roles: [], permissions: [] });
      expect(await getAssignedRoleNames(testUser.userId)).toEqual([]);
    });

    it("should resolve the docker permissions of the role deployer from the database", async () => {
      await service.assignRoleToUser(testUser.userId, "deployer");

      const result = await service.getStoredAuthorization(testUser.userId);

      expect(result?.roles).toEqual(["deployer"]);
      expect(result?.permissions).toHaveLength(DOCKER_PERMISSIONS.length);
      expect(result?.permissions).toEqual(expect.arrayContaining([...DOCKER_PERMISSIONS]));
    });

    it("should not give the docker permissions to the role admin in the database", async () => {
      await service.assignRoleToUser(testUser.userId, "admin");

      const result = await service.getStoredAuthorization(testUser.userId);

      expect(result?.permissions).toContain("admin:all");
      for (const permission of DOCKER_PERMISSIONS) expect(result?.permissions).not.toContain(permission);
    });

    it("should match the role definitions of the code", async () => {
      for (const role of ["user", "admin", "deployer"] as const) {
        const user = await generateUser();
        await service.assignRoleToUser(user.userId, role);

        const result = await service.getStoredAuthorization(user.userId);

        expect([...(result?.permissions ?? [])].sort()).toEqual([...ROLE_PERMISSIONS[role]].sort());
      }
    });

    it("should reflect a revoked role immediately", async () => {
      await service.assignRoleToUser(testUser.userId, "deployer");
      await db.delete(userRoles).where(eq(userRoles.userId, testUser.userId));

      expect(await service.getStoredAuthorization(testUser.userId)).toEqual({ roles: [], permissions: [] });
    });
  });

  // ---------------------------------------------------------------------------
  // readAuthorizations
  // ---------------------------------------------------------------------------
  describe("readAuthorizations", () => {
    it("should read roles and permissions of several users at once", async () => {
      const other = await generateUser();
      await service.assignRoleToUser(testUser.userId, "user");
      await service.assignRoleToUser(testUser.userId, "admin");
      await service.assignRoleToUser(other.userId, "deployer");

      const result = await service.readAuthorizations([testUser.userId, other.userId]);

      expect(result.get(testUser.userId)?.roles.sort()).toEqual(["admin", "user"]);
      expect(result.get(testUser.userId)?.permissions.sort()).toEqual(
        [...new Set([...ROLE_PERMISSIONS.user, ...ROLE_PERMISSIONS.admin])].sort(),
      );
      expect(result.get(other.userId)).toEqual({ roles: ["deployer"], permissions: expect.arrayContaining([...DOCKER_PERMISSIONS]) });
    });

    it("should return empty lists for a user without a role and not assign the default role", async () => {
      const result = await service.readAuthorizations([testUser.userId]);

      expect(result.get(testUser.userId)).toEqual({ roles: [], permissions: [] });
      expect(await getAssignedRoleNames(testUser.userId)).toEqual([]);
    });

    it("should return an empty map for no users", async () => {
      expect((await service.readAuthorizations([])).size).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // listRoles
  // ---------------------------------------------------------------------------
  describe("listRoles", () => {
    it("should list the roles with the permissions of the code, ordered by name", async () => {
      const result = await service.listRoles();
      const names = result.map((role) => role.name);

      expect(names).toEqual([...names].sort());
      for (const role of ["user", "admin", "deployer"] as const) {
        expect(result.find((entry) => entry.name === role)?.permissions).toEqual([...ROLE_PERMISSIONS[role]].sort());
      }
    });
  });

  // ---------------------------------------------------------------------------
  // replaceUserRoles (the http status codes are tested in AdminAPI.users.test.ts)
  // ---------------------------------------------------------------------------
  describe("replaceUserRoles", () => {
    let admin: User;

    beforeEach(async () => {
      admin = await generateUser();
      await service.assignRoleToUser(admin.userId, "admin");
      await service.assignRoleToUser(testUser.userId, "user");
    });

    it("should replace all roles of the user", async () => {
      await service.replaceUserRoles({ userId: testUser.userId, roles: ["admin", "admin"], actorId: admin.userId });

      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["admin"]);
    });

    it.each([
      ["no role", [], 400],
      ["an unknown role", ["user", "superuser"], 400],
      ["the role deployer granted by an admin who is no deployer", ["user", "deployer"], 403],
    ])("should reject %s and change nothing", async (_name, roleNames, status) => {
      await expect(
        service.replaceUserRoles({ userId: testUser.userId, roles: roleNames, actorId: admin.userId }),
      ).rejects.toMatchObject({ status });
      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["user"]);
    });

    it("should answer 404 for an unknown user", async () => {
      await expect(
        service.replaceUserRoles({ userId: NON_EXISTENT_UUID, roles: ["user"], actorId: admin.userId }),
      ).rejects.toMatchObject({ status: 404 });
    });

    it("should not let an admin remove their own role admin", async () => {
      await expect(
        service.replaceUserRoles({ userId: admin.userId, roles: ["user"], actorId: admin.userId }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await getAssignedRoleNames(admin.userId)).toEqual(["admin"]);
    });

    it("should keep the role admin of the last admin", async () => {
      // the actor is no admin, so only the rule of the last admin can stop it (the api gate would reject earlier)
      const deployer = await generateUser();
      await service.assignRoleToUser(deployer.userId, "deployer");

      await expect(
        service.replaceUserRoles({ userId: admin.userId, roles: ["user"], actorId: deployer.userId }),
      ).rejects.toMatchObject({ status: 409, message: "The last admin cannot lose the role admin" });
    });

    it("should let a deployer grant and revoke the role deployer", async () => {
      await service.assignRoleToUser(admin.userId, "deployer");

      await service.replaceUserRoles({ userId: testUser.userId, roles: ["user", "deployer"], actorId: admin.userId });
      expect((await getAssignedRoleNames(testUser.userId)).sort()).toEqual(["deployer", "user"]);

      await service.replaceUserRoles({ userId: testUser.userId, roles: ["user"], actorId: admin.userId });
      expect(await getAssignedRoleNames(testUser.userId)).toEqual(["user"]);
    });
  });
});
