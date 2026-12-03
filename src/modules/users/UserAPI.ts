import type { Request, Response } from "express";
import { APIModule } from "@/modules/core/APIModule";
import { UserService } from "./UserService";
import { UpdateUserBody, updateUserSchema, UserByIdParams, userByIdSchema } from "./schema/user.schema";
import { TypedRequest, TypedRequestParams } from "@/modules/express/ExpressService";
import { typedHandler } from "@/utils/typedHandler";
import { validateBody, validateParams } from "@/middleware/validate";
import { requirePermissions, requireUserOwnership } from "@/middleware/permissions";
import { HttpError } from "@/utils/HttpError";

export class UserAPI extends APIModule {
  private readonly userService: UserService;

  constructor() {
    super("user.api", "API Module for User management", "/users");

    this.userService = this.dependsOn(UserService);
  }

  protected initializeRoutes(): void {
    const requireCurrentUser = requireUserOwnership(this.userService);

    this.router.get("/", requirePermissions("users:list"), this.getAllUsers.bind(this));
    this.router.get(
      "/:userId",
      validateParams(userByIdSchema),
      requirePermissions("users:read"),
      requireCurrentUser,
      typedHandler(this.getUserById.bind(this)),
    );
    this.router.patch(
      "/:userId",
      validateParams(userByIdSchema),
      requirePermissions("users:update"),
      requireCurrentUser,
      validateBody(updateUserSchema),
      typedHandler(this.updateUser.bind(this)),
    );
    this.router.delete(
      "/:userId",
      validateParams(userByIdSchema),
      requirePermissions("users:delete"),
      requireCurrentUser,
      typedHandler(this.deleteUser.bind(this)),
    );
  }

  private async getAllUsers(_req: Request, res: Response) {
    const users = await this.userService.getAllUsers();

    res.json(users);
  }

  private async getUserById(req: TypedRequestParams<UserByIdParams>, res: Response) {
    const { userId } = req.params;

    const user = await this.userService.getUserById(userId);
    if (!user) throw HttpError.notFound();

    res.json(user);
  }

  private async updateUser(req: TypedRequest<UserByIdParams, UpdateUserBody>, res: Response) {
    const { updates } = req.body;
    const { userId } = req.params;

    const existingUser = await this.userService.getUserById(userId);
    if (!existingUser) throw HttpError.notFound();

    const result = await this.userService.updateUser(userId, updates);
    // deleted by a concurrent request after the check above
    if (!result) throw HttpError.notFound();

    res.json(result);
  }

  private async deleteUser(req: TypedRequestParams<UserByIdParams>, res: Response) {
    const { userId } = req.params;

    const existingUser = await this.userService.getUserById(userId);
    if (!existingUser) throw HttpError.notFound();

    const result = await this.userService.deleteUser(userId);
    // deleted by a concurrent request after the check above
    if (!result) throw HttpError.notFound();

    res.json(result);
  }
}

export default UserAPI;
