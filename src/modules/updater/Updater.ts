import { logger } from "@/utils/logger";
import { DeploymentService, RELEASE_TAG_PATTERN, type DeploymentResult } from "@/modules/admin/DeploymentService";
import { TAG_MAX_LENGTH, type Deployment, type ManagedService } from "@/modules/admin/schema/deployment.schema";
import { DockerCompose, MANAGED_SERVICES, describeStep, isSuccess, type CommandStep } from "./DockerCompose";
import type { DeployEnvFile } from "./DeployEnvFile";
import type { GatewayTargets } from "./GatewayTargets";
import type { MigrationLedger } from "./MigrationLedger";

export interface UpdaterConfig {
  pollIntervalMs: number;
  /** how long a started container may take to become healthy */
  healthTimeoutMs: number;
  /** pause between two health checks of the container */
  healthCheckIntervalMs: number;
  /** an image without a healthcheck counts as healthy when it runs this long */
  noHealthcheckGraceMs: number;
  /** after the gateway was switched to the new container the old one gets this long to finish its requests */
  drainMs: number;
}

interface ListedContainers {
  running: string[];
  existing: string[];
}

interface HealthResult {
  healthy: boolean;
  detail: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** collects the output of all commands of one operation, it is stored with the operation */
class Transcript {
  private readonly parts: string[] = [];

  add(step: CommandStep): CommandStep {
    const { exitCode, stdout, stderr, timedOut } = step.result;
    const status = timedOut ? "timed out" : `exit code ${exitCode}`;
    this.parts.push(`$ ${step.command}\n${stdout}${stderr}(${status})`);
    return step;
  }

  note(text: string) {
    this.parts.push(text);
  }

  toString() {
    return this.parts.join("\n\n");
  }
}

/** the result of starting a second container next to the running one and switching the gateway to it */
type Rollout =
  | { ok: true; oldIds: string[]; newIds: string[] }
  | {
      ok: false;
      reason: string;
      /** false when nothing was started or removed (the rollout was refused before) */
      changed: boolean;
    };

const shortId = (id: string) => id.slice(0, 12);

/**
 * Executes the queued docker operations one after another. Runs in its own container, the only one with access to
 * docker. The api only queues the operations (see DeploymentService) and never talks to docker itself.
 */
export class Updater {
  private running = false;
  private current: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly deploymentService: DeploymentService,
    private readonly compose: DockerCompose,
    private readonly deployEnv: DeployEnvFile,
    private readonly targets: GatewayTargets,
    private readonly config: UpdaterConfig,
    private readonly migrations: MigrationLedger,
  ) {}

  /**
   * Prepares the start: waits until the table deployments exists and marks interrupted operations as failed.
   * The migrations are run by the api container when it starts, so on the first start of the stack (or after an
   * update with a new migration) the table can be missing for a moment. Waiting for the api to be healthy instead
   * would block the updater for good while a broken api version runs, which is exactly when a rollback is needed.
   */
  async prepare({ attempts, delayMs }: { attempts: number; delayMs: number }): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.recoverInterruptedOperations();
        await this.reconcileGateway();
        return;
      } catch (error) {
        if (attempt >= attempts) throw error;
        logger.warn(
          { attempt, attempts, reason: error instanceof Error ? error.message.split("\n")[0] : String(error) },
          `The table deployments is not available yet (the api runs the migrations), retrying in ${delayMs}ms`,
        );
        await sleep(delayMs);
      }
    }
  }

  /**
   * Marks operations that were interrupted by a stop or crash of the updater as failed. When the updater was stopped
   * in the middle of a rollout, there can be two containers of the service. Nothing is removed automatically (which
   * of them is the right one is not known), the operation's error names them instead.
   */
  async recoverInterruptedOperations(): Promise<number> {
    const notes = new Map<ManagedService, string>();
    for (const service of MANAGED_SERVICES) {
      try {
        const ids = await this.compose.listContainerIds(service, { all: true });
        if (ids.length > 1) {
          notes.set(
            service,
            `There are ${ids.length} containers of the service ${service} (${ids.map(shortId).join(", ")}), both were left running. ` +
              "Check which one is current and stop and remove the other one by hand (docker stop, docker rm)",
          );
        }
      } catch (error) {
        logger.warn({ err: error, service }, "Could not count the containers of a service while recovering");
      }
    }

    const count = await this.deploymentService.failInterruptedDeployments(notes);
    if (count > 0) logger.warn({ count, services: [...notes.keys()] }, "Marked interrupted docker operations as failed");
    return count;
  }

  /**
   * Makes the target files of the gateway match what runs, e.g. after a manual "docker compose up" or the first start
   * with this version. Only the files and a reload of the gateway are changed, never a container.
   * - exactly one running container: the service points to it
   * - none: the file is removed, the gateway uses the service name (which finds a container as soon as one starts)
   * - several (an interrupted rollout): which one is current is not known, the file stays as it is and the gateway
   *   keeps serving what it served (or, without a usable target, all of them through the service name)
   * An error is only logged: the gateway works without the files (fallback), so the updater still starts.
   */
  async reconcileGateway(): Promise<void> {
    let changed = false;
    for (const service of MANAGED_SERVICES) {
      try {
        const running = await this.compose.listContainerIds(service, { all: false });
        const current = await this.targets.read(service);

        if (running.length === 1) {
          const name = await this.compose.getContainerName(running[0]);
          // a file in the format of an earlier version (no max_fails=0) is rewritten, too
          if (await this.targets.isCurrent(service, name)) continue;
          await this.targets.write(service, name);
          changed = true;
          logger.info({ service, container: name }, "The gateway target was set to the running container");
        } else if (running.length === 0) {
          if (current === undefined) continue;
          await this.targets.restore(service, undefined);
          changed = true;
          logger.warn({ service }, "No container of the service runs, the gateway target was removed (the gateway uses the service name)");
        } else {
          logger.warn(
            { service, containers: running.map(shortId) },
            "Several containers of the service run, the gateway target was left as it is",
          );
        }
      } catch (error) {
        logger.error({ err: error, service }, "Could not update the gateway target of a service");
      }
    }
    if (!changed) return;

    const test = await this.compose.testGateway();
    const reload = isSuccess(test) ? await this.compose.reloadGateway() : undefined;
    if (!reload || !isSuccess(reload)) {
      // the files stay: the gateway reads them when it starts or reloads the next time
      logger.warn(
        { reason: describeStep(reload ?? test) },
        "The gateway was not reloaded after the targets changed (not running?), it reads them the next time it starts",
      );
    }
  }

  /** looks for queued operations in the configured interval until stop() is called */
  start(): void {
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      this.current = this.processNext()
        .then(() => undefined)
        .catch((error: unknown) => logger.error({ err: error }, "Processing a docker operation failed"));
      await this.current;
      this.current = undefined;
      if (this.running) this.timer = setTimeout(tick, this.config.pollIntervalMs);
    };
    void tick();
  }

  /** stops looking for operations and waits for the one that is running, an operation is never cut off */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.current;
  }

  /**
   * Claims and executes one queued operation.
   * @returns the finished operation, or undefined when nothing was queued
   */
  async processNext(): Promise<Deployment | undefined> {
    const deployment = await this.deploymentService.claimNextDeployment();
    if (!deployment) return undefined;

    logger.info(
      {
        deploymentId: deployment.deploymentId,
        action: deployment.action,
        service: deployment.service,
        targetTag: deployment.targetTag,
      },
      "Docker operation started",
    );

    let result: DeploymentResult;
    try {
      result = await this.execute(deployment);
    } catch (error) {
      // an unexpected error (e.g. deploy.env not writable) must still finish the operation, or it blocks all others
      result = { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }

    return this.deploymentService.finishDeployment(deployment.deploymentId, result);
  }

  private async execute(deployment: Deployment): Promise<DeploymentResult> {
    // checked again here, the database row could have been written without the service
    if (!MANAGED_SERVICES.includes(deployment.service)) {
      return { status: "failed", error: `Invalid service ${JSON.stringify(deployment.service)}` };
    }
    if (deployment.action !== "restart" && !RELEASE_TAG_PATTERN.test(deployment.targetTag ?? "")) {
      return { status: "failed", error: `Invalid tag ${JSON.stringify(deployment.targetTag)}` };
    }

    switch (deployment.action) {
      case "pull":
        return this.pull(deployment.service, deployment.targetTag!);
      case "deploy":
        return this.deploy(deployment.service, deployment.targetTag!);
      case "restart":
        return this.restart(deployment.service);
    }
  }

  private async pull(service: ManagedService, tag: string): Promise<DeploymentResult> {
    const transcript = new Transcript();
    const pull = transcript.add(await this.compose.pull(service, tag));

    return isSuccess(pull)
      ? { status: "succeeded", output: transcript.toString() }
      : { status: "failed", output: transcript.toString(), error: describeStep(pull) };
  }

  /**
   * Restarts the service without a gap: a new container with the current version of deploy.env starts next to the
   * running one, and the running one is only stopped when the new one is healthy.
   */
  private async restart(service: ManagedService): Promise<DeploymentResult> {
    const transcript = new Transcript();
    try {
      const rollout = await this.rollout(service, transcript);
      if (!rollout.ok) return this.failedRollout(service, rollout, transcript, `The new ${service} container could not be started`);

      const retired = await this.retire(service, rollout.oldIds, transcript);
      return retired
        ? { status: "failed", output: transcript.toString(), error: retired }
        : { status: "succeeded", output: transcript.toString() };
    } catch (error) {
      return { status: "failed", output: transcript.toString(), error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Switches the service to the tag without a gap: the new version starts as a second container, the running one keeps
   * serving until the new one is healthy and is stopped then (see rollout). When the new version does not start or does
   * not become healthy, only the new container is removed (rolled_back). The previous tag is stored with the operation.
   * An unexpected error (e.g. deploy.env not writable) still returns the output of the commands run so far.
   */
  private async deploy(service: ManagedService, tag: string): Promise<DeploymentResult> {
    const transcript = new Transcript();
    const readTag = await this.deployEnv.readTag(service);
    // a tag written by hand can be longer than the column, then it is only part of the output
    const previousTag = readTag !== undefined && readTag.length <= TAG_MAX_LENGTH ? readTag : undefined;
    if (readTag !== previousTag) transcript.note(`The previous version ${readTag} is too long to be stored with the operation`);

    try {
      return await this.switchTo(service, tag, readTag, previousTag, transcript);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "failed", previousTag, output: transcript.toString(), error: message };
    }
  }

  private async switchTo(
    service: ManagedService,
    tag: string,
    readTag: string | undefined,
    previousTag: string | undefined,
    transcript: Transcript,
  ): Promise<DeploymentResult> {
    // the gateway first: without a usable one nothing is pulled or started
    const gatewayProblem = await this.checkGateway(transcript);
    if (gatewayProblem) return { status: "failed", previousTag, output: transcript.toString(), error: gatewayProblem };

    // then the containers: more than one of the service is refused before anything is pulled
    const listed = await this.listContainers(service);
    const surplus = this.surplusProblem(service, listed.existing);
    if (surplus) return { status: "failed", previousTag, output: transcript.toString(), error: surplus };

    // then pull: a missing image or a login problem stops the deploy before the running container is touched
    const pull = transcript.add(await this.compose.pull(service, tag));
    if (!isSuccess(pull)) {
      return { status: "failed", previousTag, output: transcript.toString(), error: describeStep(pull) };
    }

    // the new api container runs the migrations in its entrypoint; a rollback cannot undo them (see migrationWarning)
    const migrationsBefore = service === "api" ? await this.migrations.countApplied() : undefined;

    const rollout = await this.rollout(service, transcript, tag, { listed, gatewayChecked: true });
    if (!rollout.ok) {
      const warning =
        rollout.changed && migrationsBefore !== undefined
          ? await this.migrationWarning(tag, readTag ?? "the previous version", migrationsBefore)
          : undefined;
      if (warning) {
        transcript.note(warning);
        logger.warn({ tag, previousTag: readTag }, warning);
      }
      const result = await this.failedRollout(service, rollout, transcript, `${tag} could not be started`);
      return { ...result, previousTag, error: warning ? `${result.error}. ${warning}` : result.error };
    }

    // the old container leaves after the new one is healthy; deploy.env follows even when stopping it failed, because
    // the new version is the one that runs now (a later "docker compose up" must not go back to the old one)
    const retired = await this.retire(service, rollout.oldIds, transcript);
    await this.deployEnv.writeTag(service, tag);
    return retired
      ? { status: "failed", previousTag, output: transcript.toString(), error: retired }
      : { status: "succeeded", previousTag, output: transcript.toString() };
  }

  /**
   * Starts a new container of the service next to the running one and waits until it is healthy:
   * 0. the gateway has to be running (nothing is started otherwise; a deploy checks this and the surplus containers before the pull), 1. remember the running container(s), 2. docker
   * compose up with --scale <service>=2 --no-recreate, which only adds a container (the version of the tag, or of
   * deploy.env without one), 3. the new container is the one that was not there before, 4. wait until THAT container
   * is healthy, 5. switch the gateway to it (see switchGateway). The old container is not touched here (see retire).
   * A new container that does not start, does not become healthy or cannot be switched to is stopped and removed again.
   * When the service is not running at all there is nothing to keep serving, the container is simply (re)created.
   * More than one existing container (e.g. an interrupted rollout) is refused, nothing is changed then.
   */
  private async rollout(
    service: ManagedService,
    transcript: Transcript,
    tag?: string,
    // a deploy has listed the containers and checked the gateway before the pull already
    { listed, gatewayChecked = false }: { listed?: ListedContainers; gatewayChecked?: boolean } = {},
  ): Promise<Rollout> {
    const { running, existing } = listed ?? (await this.listContainers(service));
    const surplus = listed ? undefined : this.surplusProblem(service, existing);
    if (surplus) return { ok: false, changed: false, reason: surplus };

    // the switch needs a running gateway: found out before anything is started, so a missing gateway changes nothing
    // (a deploy has checked it before the pull already)
    const gatewayProblem = gatewayChecked ? undefined : await this.checkGateway(transcript);
    if (gatewayProblem) return { ok: false, changed: false, reason: gatewayProblem };

    const additional = running.length > 0;
    transcript.note(
      additional
        ? `Starting a second ${service} container next to ${shortId(running[0])}, which keeps serving`
        : `The service ${service} is not running, starting it`,
    );
    const up = transcript.add(await this.compose.up(service, { tag, additional }));

    // also a container that was created but did not start has to go again
    const after = await this.compose.listContainerIds(service, { all: true });
    const newIds = additional ? after.filter((id) => !existing.includes(id)) : after;

    if (!isSuccess(up) || newIds.length !== 1) {
      await this.discard(service, newIds, transcript);
      const reason = !isSuccess(up) ? describeStep(up) : `expected one new ${service} container, found ${newIds.length}`;
      return { ok: false, changed: true, reason };
    }

    const health = await this.waitForHealthy(service, newIds[0], transcript);
    if (!health.healthy) {
      await this.discard(service, newIds, transcript);
      return { ok: false, changed: true, reason: `the new container did not become healthy: ${health.detail}` };
    }

    const switched = await this.switchGateway(service, newIds[0], transcript);
    if (switched) {
      await this.discard(service, newIds, transcript);
      return { ok: false, changed: true, reason: switched };
    }

    return { ok: true, oldIds: running, newIds };
  }

  private async listContainers(service: ManagedService): Promise<ListedContainers> {
    return {
      running: await this.compose.listContainerIds(service, { all: false }),
      existing: await this.compose.listContainerIds(service, { all: true }),
    };
  }

  /** @returns the error text when there is more than one container of the service (e.g. an interrupted rollout) */
  private surplusProblem(service: ManagedService, existing: string[]): string | undefined {
    if (existing.length <= 1) return undefined;
    return (
      `There are already ${existing.length} containers of the service ${service} (${existing.map(shortId).join(", ")}), ` +
      "nothing was changed. Remove the surplus ones by hand"
    );
  }

  /** @returns the error text when the gateway is not running or its configuration is invalid, undefined when it is usable */
  private async checkGateway(transcript: Transcript): Promise<string | undefined> {
    const gateway = transcript.add(await this.compose.testGateway());
    if (isSuccess(gateway)) return undefined;
    return (
      `The gateway is not running or its configuration is invalid (${describeStep(gateway)}), nothing was changed. ` +
      "Start the gateway (docker compose up -d gateway) and try again"
    );
  }

  /**
   * Makes the gateway forward the service to the new container: writes its target file, tests the configuration and
   * reloads the gateway (graceful, requests that are running finish on the old workers). When the test or the reload
   * fails, the previous file is put back and the gateway reloaded again, so it stays on the old container.
   * @returns the error text, undefined when the gateway now uses the new container
   */
  private async switchGateway(service: ManagedService, containerId: string, transcript: Transcript): Promise<string | undefined> {
    let previous: string | undefined;
    let written = false;
    let failure: string;

    try {
      const name = await this.compose.getContainerName(containerId);
      previous = await this.targets.read(service);
      await this.targets.write(service, name);
      written = true;
      transcript.note(`Switching the gateway to the ${service} container ${name}`);

      const test = transcript.add(await this.compose.testGateway());
      if (isSuccess(test)) {
        const reload = transcript.add(await this.compose.reloadGateway());
        if (isSuccess(reload)) return undefined;
        failure = describeStep(reload);
      } else {
        failure = describeStep(test);
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    // back to the old target; the reload is best effort (the gateway may not have loaded the new file at all)
    if (written) {
      try {
        await this.targets.restore(service, previous);
        const test = transcript.add(await this.compose.testGateway());
        if (isSuccess(test)) transcript.add(await this.compose.reloadGateway());
      } catch (error) {
        logger.error({ err: error, service }, "Restoring the gateway target failed");
        failure += `. Restoring the previous gateway target failed (${error instanceof Error ? error.message : String(error)}), check gateway/targets/${service}.conf`;
      }
    }
    return `The gateway could not be switched to the new ${service} container: ${failure}`;
  }

  /** the result of a rollout that did not work: the old container is still running (rolled_back) or not (failed) */
  private async failedRollout(
    service: ManagedService,
    rollout: Extract<Rollout, { ok: false }>,
    transcript: Transcript,
    prefix: string,
  ): Promise<DeploymentResult & { error: string }> {
    const reason = rollout.reason.startsWith("There are") ? rollout.reason : `${prefix}: ${rollout.reason}`;
    if (!rollout.changed) return { status: "failed", output: transcript.toString(), error: rollout.reason };

    const stillRunning = await this.compose.listContainerIds(service, { all: false }).catch(() => []);
    if (stillRunning.length > 0) {
      transcript.note(`The previous ${service} container ${shortId(stillRunning[0])} was not touched and keeps serving`);
      return { status: "rolled_back", output: transcript.toString(), error: reason };
    }
    return { status: "failed", output: transcript.toString(), error: `${reason}. No ${service} container is running` };
  }

  /**
   * Gives the old container time to finish the requests it already has (the gateway sends it no new ones since the
   * switch), then stops (SIGTERM, the api shuts down gracefully) and removes it.
   * @returns the error text, undefined when it worked
   */
  private async retire(service: ManagedService, ids: string[], transcript: Transcript): Promise<string | undefined> {
    if (ids.length === 0) return undefined;

    transcript.note(`Waiting ${this.config.drainMs}ms for the requests of the old ${service} container to finish`);
    await sleep(this.config.drainMs);

    const old = ids.map(shortId).join(", ");
    const stop = transcript.add(await this.compose.stop(ids));
    if (!isSuccess(stop)) {
      return (
        `${describeStep(stop)}. The new ${service} version runs and serves all requests, but the old container ${old} ` +
        "could not be stopped: stop and remove it by hand (docker stop, docker rm)"
      );
    }
    const remove = transcript.add(await this.compose.remove(ids));
    return isSuccess(remove)
      ? undefined
      : `${describeStep(remove)}. The new ${service} version runs, the old container ${old} is stopped but still exists, remove it by hand (docker rm)`;
  }

  /** removes a container that was started for a rollout; an error here is only logged, the operation reports the reason */
  private async discard(service: ManagedService, ids: string[], transcript: Transcript): Promise<void> {
    if (ids.length === 0) return;
    transcript.note(`Removing the new ${service} container ${ids.map(shortId).join(", ")}`);
    for (const step of [() => this.compose.stop(ids), () => this.compose.remove(ids)]) {
      const result = transcript.add(await step());
      if (!isSuccess(result)) logger.error({ service, ids }, `Removing a new container failed: ${describeStep(result)}`);
    }
  }

  /**
   * The migrations the failed version applied stay (drizzle has no down migrations), so the previous version runs on
   * the newer schema after the rollback. It is rolled back anyway, the api should be reachable (decided 2026-12-01),
   * but the operation says so instead of reading like a clean rollback. A failed migration changes nothing: drizzle
   * applies all pending migrations in one transaction.
   * @returns the warning, undefined when no migration was applied
   */
  private async migrationWarning(tag: string, previousTag: string, before: number): Promise<string | undefined> {
    let applied: number;
    try {
      applied = (await this.migrations.countApplied()) - before;
    } catch (error) {
      logger.error({ err: error }, "Could not read the applied migrations after a failed deploy");
      return `Warning: could not check whether ${tag} applied database migrations; if it did, they stay and ${previousTag} runs on the newer schema`;
    }
    if (applied <= 0) return undefined;

    const migrations = applied === 1 ? "1 database migration that stays" : `${applied} database migrations that stay`;
    return (
      `Warning: ${tag} applied ${migrations}, ${previousTag} now runs on the newer schema and may reject or ` +
      "mishandle some requests. Deploy a fixed version."
    );
  }

  /**
   * Waits until the given container reports healthy. Fails early when the container stopped or reports unhealthy.
   * An image without a healthcheck counts as healthy once it has been running for noHealthcheckGraceMs.
   */
  private async waitForHealthy(service: ManagedService, containerId: string, transcript: Transcript): Promise<HealthResult> {
    const deadline = Date.now() + this.config.healthTimeoutMs;
    let lastState = "unknown";

    while (Date.now() < deadline) {
      const state = await this.compose.getContainerState(containerId);

      if (state) {
        lastState = state.Health ? `${state.Status}, ${state.Health.Status}` : state.Status;

        if (state.Status === "exited" || state.Status === "dead") {
          return this.healthResult(service, containerId, transcript, false, `the container stopped (${lastState})`);
        }
        if (state.Health?.Status === "healthy") return this.healthResult(service, containerId, transcript, true, "healthy");
        if (state.Health?.Status === "unhealthy") {
          return this.healthResult(service, containerId, transcript, false, "the container is unhealthy");
        }

        const runningSince = state.StartedAt ? Date.parse(state.StartedAt) : NaN;
        if (!state.Health && state.Status === "running" && Date.now() - runningSince >= this.config.noHealthcheckGraceMs) {
          return this.healthResult(service, containerId, transcript, true, "running (the image has no healthcheck)");
        }
      }

      await sleep(this.config.healthCheckIntervalMs);
    }

    return this.healthResult(
      service,
      containerId,
      transcript,
      false,
      `not healthy within ${Math.round(this.config.healthTimeoutMs / 1000)}s (last state: ${lastState})`,
    );
  }

  private healthResult(service: ManagedService, containerId: string, transcript: Transcript, healthy: boolean, detail: string): HealthResult {
    transcript.note(`Health of the ${service} container ${shortId(containerId)}: ${detail}`);
    return { healthy, detail };
  }
}
