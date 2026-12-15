import type { NextFunction, Request, Response } from "express";
import { APIModule } from "@/modules/core/APIModule";
import { AdminService } from "./AdminService";
import { DeploymentService } from "./DeploymentService";
import { APIVersionService } from "@/modules/express/APIVersionService";
import { requireAnyFreshPermission, requireFreshPermissions } from "@/middleware/permissions";
import { createDockerOperationRateLimiter } from "@/middleware/rateLimit";
import { validateBody, validateParams, validateQuery } from "@/middleware/validate";
import { DOCKER_PERMISSIONS, type DockerPermission } from "@/modules/authorization/permissions";
import { typedHandler } from "@/utils/typedHandler";
import { HttpError } from "@/utils/HttpError";
import { TypedRequest, TypedRequestBody, TypedRequestParams } from "@/modules/express/ExpressService";
import {
  AdminUserByIdParams,
  adminUserByIdSchema,
  UserRolesBody,
  userRolesSchema,
  type ContainerLogsQuery,
  containerLogsQuerySchema,
  ContainerServiceParams,
  containerServiceSchema,
  DeploymentByIdParams,
  deploymentByIdSchema,
  DeploymentRestartBody,
  deploymentRestartSchema,
  DeploymentTagBody,
  deploymentTagSchema,
  type ListDeploymentsQuery,
  listDeploymentsQuerySchema,
} from "./schema/admin.schema";
import { ContainerService } from "./ContainerService";
import type { Deployment, DeploymentAction, ManagedService } from "./schema/deployment.schema";

// the permission that every operation requires, pull/deploy/restart apply to the services api and frontend alike
const OPERATION_PERMISSIONS: Record<DeploymentAction, DockerPermission> = {
  pull: "admin:docker:pull",
  deploy: "admin:docker:deploy",
  restart: "admin:docker:restart",
};

/**
 * A deployment as the api returns it, built from an explicit list of fields, so a new column is not returned by
 * accident. The list leaves the output out, it can be up to 20.000 characters per entry.
 */
function toResponse(deployment: Deployment, { withOutput }: { withOutput: boolean }) {
  const response = {
    deploymentId: deployment.deploymentId,
    action: deployment.action,
    service: deployment.service,
    status: deployment.status,
    targetTag: deployment.targetTag,
    previousTag: deployment.previousTag,
    requestedBy: deployment.requestedBy,
    error: deployment.error,
    createdAt: deployment.createdAt,
    startedAt: deployment.startedAt,
    finishedAt: deployment.finishedAt,
  };

  return withOutput ? { ...response, output: deployment.output } : response;
}

/** a restart has an optional body, without one the validation sees an empty object (= the api) */
function defaultEmptyBody(req: Request, _res: Response, next: NextFunction) {
  req.body ??= {};
  next();
}

export class AdminAPI extends APIModule {
  private readonly adminService: AdminService;
  private readonly deploymentService: DeploymentService;
  private readonly containerService: ContainerService;
  private readonly apiVersionService: APIVersionService;

  constructor() {
    super("admin.api", "API Module for administrative tasks", "/admin");

    this.adminService = this.dependsOn(AdminService);
    this.deploymentService = this.dependsOn(DeploymentService);
    this.containerService = this.dependsOn(ContainerService);
    this.apiVersionService = this.dependsOn(APIVersionService);
  }

  protected initializeRoutes(): void {
    // The admin area is only open for admins and deployers, checked against the database on every request.
    // This is only the outer gate: every route additionally requires its own permission with requireFreshPermissions
    // (admin:all does not cover the docker permissions).
    this.router.use(requireAnyFreshPermission("admin:all", ...DOCKER_PERMISSIONS));

    // ---- users and their roles (admins only) -----------------------------------
    // profile fields (names, e-mail) are changed with PATCH /api/users/:userId, which admins may use for every user
    this.router.get("/users", requireFreshPermissions("admin:all"), this.listUsers.bind(this));
    this.router.get("/roles", requireFreshPermissions("admin:all"), this.listRoles.bind(this));
    this.router.put(
      "/users/:userId/roles",
      validateParams(adminUserByIdSchema),
      requireFreshPermissions("admin:all"),
      validateBody(userRolesSchema),
      typedHandler(this.setUserRoles.bind(this)),
    );

    // ---- reading -------------------------------------------------------------
    this.router.get("/version", requireFreshPermissions("admin:docker:status"), this.getVersion.bind(this));
    this.router.get(
      "/deployments",
      validateQuery(listDeploymentsQuerySchema),
      requireFreshPermissions("admin:docker:status"),
      this.listDeployments.bind(this),
    );
    this.router.get(
      "/deployments/:deploymentId",
      validateParams(deploymentByIdSchema),
      requireFreshPermissions("admin:docker:status"),
      typedHandler(this.getDeployment.bind(this)),
    );

    // ---- containers, reported by the updater --------------------------------------
    this.router.get("/containers", requireFreshPermissions("admin:docker:status"), this.getContainers.bind(this));
    this.router.get(
      "/containers/:service/logs",
      validateParams(containerServiceSchema),
      validateQuery(containerLogsQuerySchema),
      requireFreshPermissions("admin:docker:logs"),
      typedHandler(this.getContainerLogs.bind(this)),
    );

    // ---- operations, executed later by the updater ------------------------------
    // the rate limit comes first, so rejected requests do not even reach the validation and the database
    this.router.post(
      "/deployments/pull",
      createDockerOperationRateLimiter(),
      requireFreshPermissions(OPERATION_PERMISSIONS.pull),
      validateBody(deploymentTagSchema),
      typedHandler(this.requestPull.bind(this)),
    );
    this.router.post(
      "/deployments/deploy",
      createDockerOperationRateLimiter(),
      requireFreshPermissions(OPERATION_PERMISSIONS.deploy),
      validateBody(deploymentTagSchema),
      typedHandler(this.requestDeploy.bind(this)),
    );
    this.router.post(
      "/deployments/restart",
      createDockerOperationRateLimiter(),
      requireFreshPermissions(OPERATION_PERMISSIONS.restart),
      defaultEmptyBody,
      validateBody(deploymentRestartSchema),
      typedHandler(this.requestRestart.bind(this)),
    );
  }

  private async listUsers(_req: Request, res: Response) {
    res.json(await this.adminService.listUsers());
  }

  private async listRoles(_req: Request, res: Response) {
    res.json(await this.adminService.listRoles());
  }

  /** Replaces the roles of a user and answers with the user, its new roles and permissions. */
  private async setUserRoles(req: TypedRequest<AdminUserByIdParams, UserRolesBody>, res: Response) {
    const user = await this.adminService.setUserRoles({
      userId: req.params.userId,
      roles: req.body.roles,
      actorId: req.user!.id,
    });
    res.json(user);
  }

  /**
   * Version of the running api. The version the updater has deployed comes with the deployments.
   */
  private async getVersion(_req: Request, res: Response) {
    res.json(this.apiVersionService.getVersionInfo());
  }

  private async listDeployments(_req: Request, res: Response) {
    const { limit } = res.locals.query as ListDeploymentsQuery;

    const deployments = await this.deploymentService.listDeployments(limit);
    res.json(deployments.map((deployment) => toResponse(deployment, { withOutput: false })));
  }

  private async getDeployment(req: TypedRequestParams<DeploymentByIdParams>, res: Response) {
    const deployment = await this.deploymentService.getDeployment(req.params.deploymentId);
    if (!deployment) throw HttpError.notFound();

    res.json(toResponse(deployment, { withOutput: true }));
  }

  /**
   * Status of all containers of the compose project, as the updater saw it at updatedAt.
   * stale = true means the updater did not report for a while, so the status may be outdated (is it running?).
   */
  private async getContainers(_req: Request, res: Response) {
    const { updatedAt, stale, containers } = await this.containerService.getStatus();

    res.json({
      updatedAt: updatedAt ?? null,
      stale,
      containers: containers.map((container) => ({
        service: container.service,
        containerName: container.containerName,
        image: container.image,
        state: container.state,
        health: container.health,
        statusText: container.statusText,
        exitCode: container.exitCode,
      })),
    });
  }

  /**
   * The last lines of the log of one service. The updater reads them on request, the api waits for its answer.
   * 503 when the updater does not run, 404 for a service that is not part of the compose project,
   * 504 when the updater did not answer in time.
   */
  private async getContainerLogs(req: TypedRequestParams<ContainerServiceParams>, res: Response) {
    const { tail } = res.locals.query as ContainerLogsQuery;
    const { service } = req.params;
    const { stale } = await this.containerService.getStatus();
    if (stale) throw HttpError.serviceUnavailable("The updater does not report the containers, is it running?");
    if (!(await this.containerService.isKnownService(service))) {
      throw HttpError.notFound(`There is no container of the service ${service}`);
    }

    const request = await this.containerService.requestLogs({
      service,
      tail,
      requestedBy: req.user!.id,
    });
    try {
      const answer = await this.containerService.waitForLogs(request.logRequestId);
      if (!answer) throw HttpError.gatewayTimeout("The updater did not answer in time");
      if (answer.status === "failed") throw HttpError.badGateway(answer.error ?? "Reading the logs failed");

      res.json({ service, tail, logs: answer.output ?? "", readAt: answer.finishedAt });
    } finally {
      // the logs are only shown once and not kept in the database
      await this.containerService.deleteLogRequest(request.logRequestId);
    }
  }

  private async requestPull(req: TypedRequestBody<DeploymentTagBody>, res: Response) {
    await this.queue(req, res, "pull", req.body.service, req.body.tag);
  }

  private async requestDeploy(req: TypedRequestBody<DeploymentTagBody>, res: Response) {
    await this.queue(req, res, "deploy", req.body.service, req.body.tag);
  }

  private async requestRestart(req: TypedRequestBody<DeploymentRestartBody>, res: Response) {
    await this.queue(req, res, "restart", req.body.service, undefined);
  }

  /**
   * Queues the operation and answers 202: it is accepted but not executed yet, its status can be followed
   * under the url of the Location header. 409 while another operation is queued or running (from the service).
   */
  private async queue(
    req: Pick<Request, "user">,
    res: Response,
    action: DeploymentAction,
    service: ManagedService,
    targetTag: string | undefined,
  ) {
    const deployment = await this.deploymentService.requestDeployment({
      action,
      service,
      targetTag,
      requestedBy: req.user!.id,
    });

    res
      .status(202)
      .location(`/api/admin/deployments/${deployment.deploymentId}`)
      .json(toResponse(deployment, { withOutput: false }));
  }
}

export default AdminAPI;
