import { resolveModule } from "@/modules/core/resolveModule";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "@/db";
import { deployments } from "@/modules/admin/schema/deployment.schema";
import DeploymentService from "@/modules/admin/DeploymentService";
import { DockerCompose } from "@/modules/updater/DockerCompose";
import { DeployEnvFile } from "@/modules/updater/DeployEnvFile";
import { GatewayTargets } from "@/modules/updater/GatewayTargets";
import { Updater, type UpdaterConfig } from "@/modules/updater/Updater";
import type { MigrationLedger } from "@/modules/updater/MigrationLedger";
import { generateUser } from "@tests/test.helpers";
import type { User } from "@/db/schema";
import { FakeDocker } from "./FakeDocker";
// registers the database cleanup hooks (deployments and users are removed after each test)
import "@tests/integration.setup";

const CONFIG: UpdaterConfig = {
  pollIntervalMs: 10,
  healthTimeoutMs: 300,
  healthCheckIntervalMs: 10,
  noHealthcheckGraceMs: 0,
  drainMs: 0,
};

describe("Updater", () => {
  const deploymentService = resolveModule(DeploymentService);
  let testUser: User;
  let projectDir: string;
  let deployEnv: DeployEnvFile;
  let targets: GatewayTargets;
  let docker: FakeDocker;
  let ledger: MigrationLedger;
  let updater: Updater;

  /** queues an operation like the admin api does and lets the updater execute it */
  async function run(action: "pull" | "deploy" | "restart", targetTag?: string, service: "api" | "frontend" = "api") {
    await deploymentService.requestDeployment({ action, service, targetTag, requestedBy: testUser.userId });
    return updater.processNext();
  }

  beforeEach(async () => {
    testUser = await generateUser();
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-api-updater-"));
    fs.writeFileSync(path.join(projectDir, "deploy.env"), "API_IMAGE_TAG=0.0.1\nFRONTEND_IMAGE_TAG=0.1.0\nUPDATER_IMAGE_TAG=0.0.4\n");
    deployEnv = new DeployEnvFile(path.join(projectDir, "deploy.env"));
    targets = new GatewayTargets(path.join(projectDir, "gateway", "targets"));
    docker = new FakeDocker("0.0.1", "0.1.0");
    docker.targetsDir = targets.directory;
    ledger = { countApplied: async () => docker.appliedMigrations };
    updater = new Updater(
      deploymentService,
      new DockerCompose(docker, { projectDir, commandTimeoutMs: 1000 }),
      deployEnv,
      targets,
      CONFIG,
      ledger,
    );
  });

  afterEach(async () => {
    await updater.stop();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("should do nothing when nothing is queued", async () => {
    expect(await updater.processNext()).toBeUndefined();
    expect(docker.calls).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // pull
  // ---------------------------------------------------------------------------
  describe("pull", () => {
    it("should pull the image without touching the running container or deploy.env", async () => {
      const result = await run("pull", "0.0.3");

      expect(result).toMatchObject({ status: "succeeded", error: null });
      expect(docker.composeCommands()).toEqual(["pull api"]);
      expect(docker.calls[0].apiTag).toBe("0.0.3");
      expect(docker.calls[0].frontendTag).toBeUndefined();
      expect(docker.runningTag).toBe("0.0.1");
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
      expect(result?.output).toContain("pulled api 0.0.3");
    });

    it("should fail with the reason when the image does not exist", async () => {
      docker.missingTags.add("9.9.9");

      const result = await run("pull", "9.9.9");

      expect(result?.status).toBe("failed");
      // short and readable: the command without the long project paths, then the reason
      expect(result?.error).toBe("docker compose pull api failed with exit code 1: manifest for todo-api:9.9.9 not found");
      // the full command line is still in the output
      expect(result?.output).toContain("--env-file");
    });
  });

  describe("pull of the frontend", () => {
    it("should pull the image with the frontend tag variable only", async () => {
      const result = await run("pull", "0.1.1", "frontend");

      expect(result).toMatchObject({ status: "succeeded", service: "frontend" });
      expect(docker.composeCommands()).toEqual(["pull frontend"]);
      expect(docker.calls[0]).toMatchObject({ apiTag: undefined, frontendTag: "0.1.1" });
      expect(await deployEnv.readTag("frontend")).toBe("0.1.0");
    });
  });

  // ---------------------------------------------------------------------------
  // deploy
  // ---------------------------------------------------------------------------
  describe("deploy", () => {
    const UP = "up -d --no-deps --no-recreate --scale api=2 api";

    it("should start the new container next to the old one, wait for it, then stop and remove the old one", async () => {
      const [oldContainer] = docker.containersOf("api");

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "succeeded", previousTag: "0.0.1", service: "api", error: null });
      expect(docker.composeCommands()).toEqual(["pull api", UP]);
      expect(docker.containerCommands()).toEqual([`stop -t 30 ${oldContainer.id}`, `rm ${oldContainer.id}`]);
      // exactly one container is left, the new one
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.3"]);
      expect(await deployEnv.readTag("api")).toBe("0.0.3");
      expect(result?.output).toContain("Health of the api container");
      expect(result?.output).toContain("healthy");
    });

    it("should not stop the old container before the new one is healthy", async () => {
      // the order of the calls is the proof: the new container is inspected before docker stop runs
      await run("deploy", "0.0.3");

      const names = docker.calls.map((call) => (call.args[0] === "compose" ? call.args[call.args.indexOf("--env-file") + 2] : call.args[0]));
      expect(names.indexOf("inspect")).toBeGreaterThan(names.indexOf("up"));
      expect(names.indexOf("stop")).toBeGreaterThan(names.lastIndexOf("inspect"));
    });

    it("should keep the other lines of deploy.env, especially the version of the updater and of the frontend", async () => {
      await run("deploy", "0.0.3");

      expect(fs.readFileSync(deployEnv.path, "utf8")).toBe("API_IMAGE_TAG=0.0.3\nFRONTEND_IMAGE_TAG=0.1.0\nUPDATER_IMAGE_TAG=0.0.4\n");
    });

    it("should not touch the running api when the pull fails", async () => {
      docker.missingTags.add("9.9.9");

      const result = await run("deploy", "9.9.9");

      expect(result).toMatchObject({ status: "failed", previousTag: "0.0.1" });
      expect(docker.composeCommands()).toEqual(["pull api"]);
      expect(docker.runningTag).toBe("0.0.1");
      expect(docker.containerCommands()).toEqual([]);
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
    });

    it("should remove only the new container when it becomes unhealthy, the old one is never touched", async () => {
      docker.unhealthyTags.add("0.0.3");
      const [oldContainer] = docker.containersOf("api");

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "rolled_back", previousTag: "0.0.1" });
      expect(result?.error).toBe("0.0.3 could not be started: the new container did not become healthy: the container is unhealthy");
      expect(docker.composeCommands()).toEqual(["pull api", UP]);
      expect(docker.calls.filter((call) => call.args.includes("up")).map((call) => call.apiTag)).toEqual(["0.0.3"]);
      const stoppedIds = docker.containerCommands().map((command) => command.split(" ").pop());
      expect(stoppedIds).toHaveLength(2);
      expect(stoppedIds).not.toContain(oldContainer.id);
      expect(docker.containersOf("api")).toEqual([oldContainer]);
      expect(docker.runningTag).toBe("0.0.1");
      // deploy.env was never changed
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
      expect(result?.output).toContain("keeps serving");
    });

    it("should leave a tag written by hand in deploy.env alone when the deploy fails", async () => {
      fs.writeFileSync(deployEnv.path, 'API_IMAGE_TAG="v0.2.1"\nUPDATER_IMAGE_TAG=0.0.4\n');
      docker.unhealthyTags.add("0.0.3");

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "rolled_back", previousTag: "v0.2.1" });
      expect(fs.readFileSync(deployEnv.path, "utf8")).toBe('API_IMAGE_TAG="v0.2.1"\nUPDATER_IMAGE_TAG=0.0.4\n');
    });

    it("should keep the output and the previous version when writing deploy.env breaks off with an error", async () => {
      vi.spyOn(deployEnv, "writeTag").mockRejectedValue(new Error("no space left on device"));

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "failed", previousTag: "0.0.1" });
      expect(result?.error).toContain("no space left on device");
      expect(result?.output).toContain("Health of the api container");
    });

    it("should finish the operation when the previous tag is too long to be stored", async () => {
      const longTag = "a".repeat(80);
      fs.writeFileSync(deployEnv.path, `API_IMAGE_TAG=${longTag}\n`);

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "succeeded", previousTag: null });
      expect(result?.output).toContain(longTag);
    });

    it("should still report a rollback after the new version applied migrations, but say loudly that they stay", async () => {
      docker.migrationsByTag.set("0.0.3", 2);
      docker.unhealthyTags.add("0.0.3");

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "rolled_back", previousTag: "0.0.1" });
      expect(docker.runningTag).toBe("0.0.1");
      expect(result?.error).toBe(
        "0.0.3 could not be started: the new container did not become healthy: the container is unhealthy. " +
          "Warning: 0.0.3 applied 2 database migrations that stay, 0.0.1 now runs on the newer schema and may reject or " +
          "mishandle some requests. Deploy a fixed version.",
      );
      expect(result?.output).toContain("0.0.3 applied 2 database migrations");
    });

    it("should say so when it cannot check the migrations after the failure", async () => {
      docker.unhealthyTags.add("0.0.3");
      let reads = 0;
      ledger.countApplied = async () => {
        if (++reads > 1) throw new Error("database gone");
        return docker.appliedMigrations;
      };

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("rolled_back");
      expect(docker.runningTag).toBe("0.0.1");
      expect(result?.error).toContain("could not check whether 0.0.3 applied database migrations");
    });

    it("should not touch the running api when it cannot read the migrations before the switch", async () => {
      ledger.countApplied = async () => {
        throw new Error("database gone");
      };

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "failed", previousTag: "0.0.1" });
      expect(docker.composeCommands()).toEqual(["pull api"]);
      expect(docker.runningTag).toBe("0.0.1");
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
    });

    it("should remove the new container when it stops right after the start", async () => {
      docker.crashingTags.add("0.0.3");

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("the container stopped");
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
    });

    it("should remove a container that was created although docker compose up failed, and keep the old one", async () => {
      const start = docker.run.bind(docker);
      vi.spyOn(docker, "run").mockImplementation(async (command, args, options) => {
        const result = await start(command, args, options);
        // compose created the container, but reports a failure
        return args.includes("up") ? { ...result, exitCode: 1, stderr: "container exited immediately" } : result;
      });

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "rolled_back" });
      expect(result?.error).toContain("container exited immediately");
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
      vi.restoreAllMocks();
    });

    it("should roll back when docker compose up fails without creating a container", async () => {
      docker.failingUpTags.add("0.0.3");

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "rolled_back", previousTag: "0.0.1" });
      expect(result?.error).toContain("failed to start api 0.0.3");
      expect(docker.containerCommands()).toEqual([]);
      expect(docker.runningTag).toBe("0.0.1");
    });

    it("should fail when the old container is not running any more after a failed rollout", async () => {
      docker.unhealthyTags.add("0.0.3");
      const [oldContainer] = docker.containersOf("api");
      const start = docker.run.bind(docker);
      vi.spyOn(docker, "run").mockImplementation(async (command, args, options) => {
        // the old container dies while the new one is tested
        if (args.includes("up")) oldContainer.stopped = true;
        return start(command, args, options);
      });

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("failed");
      expect(result?.error).toContain("No api container is running");
      vi.restoreAllMocks();
    });

    it("should start the service when none is running and not try to stop anything", async () => {
      docker.serviceContainers = [];

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("succeeded");
      expect(docker.composeCommands()).toEqual(["pull api", "up -d --no-deps api"]);
      expect(docker.containerCommands()).toEqual([]);
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.3"]);
    });

    it("should fail when the new version is unhealthy and nothing ran before", async () => {
      docker.serviceContainers = [];
      docker.unhealthyTags.add("0.0.3");

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("failed");
      expect(result?.error).toContain("No api container is running");
      expect(docker.containersOf("api")).toEqual([]);
    });

    it("should refuse to roll out when there are already two containers and change nothing", async () => {
      const surplus = docker.addContainer("api", "0.0.2");

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("failed");
      expect(result?.error).toContain("There are already 2 containers of the service api");
      expect(result?.error).toContain(surplus.id.slice(0, 12));
      expect(docker.composeCommands()).toEqual([]);
      expect(docker.containerCommands()).toEqual([]);
      expect(docker.containersOf("api")).toHaveLength(2);
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
    });

    it("should still write deploy.env but fail loudly when the old container cannot be stopped", async () => {
      docker.failStop = true;

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("failed");
      const [oldContainer] = docker.containersOf("api");
      expect(result?.error).toContain("The new api version runs and serves all requests");
      expect(result?.error).toContain(`the old container ${oldContainer.id.slice(0, 12)} could not be stopped: stop and remove it by hand`);
      expect(docker.containersOf("api")).toHaveLength(2);
      // the gateway already points to the new container, the old one serves nothing
      expect(await targets.readContainerName("api")).toBe(docker.containersOf("api")[1].name);
      expect(await deployEnv.readTag("api")).toBe("0.0.3");
    });

    it("should count an image without a healthcheck as healthy once it runs", async () => {
      docker.withoutHealthcheck.add("0.0.3");

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("succeeded");
      expect(result?.output).toContain("the image has no healthcheck");
    });

    it("should give up waiting after the health timeout and remove the new container", async () => {
      // stays "starting" forever
      const state = { Status: "running", Health: { Status: "starting" } };
      vi.spyOn(DockerCompose.prototype, "getContainerState").mockResolvedValue(state);

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("not healthy within 0s (last state: running, starting)");
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
      vi.restoreAllMocks();
    });

    it("should refuse a tag that was written to the database without the service", async () => {
      await db.insert(deployments).values({ action: "deploy", targetTag: "latest; docker rm -f todo-database" });

      const result = await updater.processNext();

      expect(result?.status).toBe("failed");
      expect(result?.error).toContain("Invalid tag");
      expect(docker.calls).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // deploy of the frontend
  // ---------------------------------------------------------------------------
  describe("deploy of the frontend", () => {
    it("should roll the frontend out the same way and write FRONTEND_IMAGE_TAG", async () => {
      const [oldContainer] = docker.containersOf("frontend");

      const result = await run("deploy", "0.1.1", "frontend");

      expect(result).toMatchObject({ status: "succeeded", service: "frontend", previousTag: "0.1.0" });
      expect(docker.composeCommands()).toEqual(["pull frontend", "up -d --no-deps --no-recreate --scale frontend=2 frontend"]);
      expect(docker.calls.filter((call) => call.args.includes("up")).map((call) => [call.apiTag, call.frontendTag])).toEqual([
        [undefined, "0.1.1"],
      ]);
      expect(docker.containerCommands()).toEqual([`stop -t 30 ${oldContainer.id}`, `rm ${oldContainer.id}`]);
      expect(docker.containersOf("frontend").map((container) => container.tag)).toEqual(["0.1.1"]);
      expect(fs.readFileSync(deployEnv.path, "utf8")).toBe("API_IMAGE_TAG=0.0.1\nFRONTEND_IMAGE_TAG=0.1.1\nUPDATER_IMAGE_TAG=0.0.4\n");
      // the api was not touched
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
    });

    it("should not read the migrations, the frontend has none", async () => {
      ledger.countApplied = async () => {
        throw new Error("must not be called");
      };
      docker.unhealthyTags.add("0.1.1");

      const result = await run("deploy", "0.1.1", "frontend");

      expect(result).toMatchObject({ status: "rolled_back", previousTag: "0.1.0" });
      expect(result?.error).not.toContain("migration");
      expect(await deployEnv.readTag("frontend")).toBe("0.1.0");
      expect(docker.containersOf("frontend").map((container) => container.tag)).toEqual(["0.1.0"]);
    });

    it("should add the frontend line to deploy.env when it was missing", async () => {
      fs.writeFileSync(deployEnv.path, "API_IMAGE_TAG=0.0.1\n");
      docker.serviceContainers = docker.serviceContainers.filter((container) => container.service === "api");

      const result = await run("deploy", "0.1.1", "frontend");

      expect(result).toMatchObject({ status: "succeeded", previousTag: null });
      expect(fs.readFileSync(deployEnv.path, "utf8")).toBe("API_IMAGE_TAG=0.0.1\nFRONTEND_IMAGE_TAG=0.1.1\n");
    });
  });

  // ---------------------------------------------------------------------------
  // restart
  // ---------------------------------------------------------------------------
  describe("restart", () => {
    it("should start a new api container with the version of deploy.env, then stop the old one", async () => {
      const [oldContainer] = docker.containersOf("api");

      const result = await run("restart");

      expect(result).toMatchObject({ status: "succeeded", service: "api" });
      expect(docker.composeCommands()).toEqual(["up -d --no-deps --no-recreate --scale api=2 api"]);
      // no tag of its own: compose reads deploy.env
      expect(docker.calls.find((call) => call.args.includes("up"))?.apiTag).toBeUndefined();
      expect(docker.containerCommands()).toEqual([`stop -t 30 ${oldContainer.id}`, `rm ${oldContainer.id}`]);
      expect(docker.containersOf("api")).toHaveLength(1);
      expect(docker.containersOf("api")[0].id).not.toBe(oldContainer.id);
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
    });

    it("should restart the frontend", async () => {
      const result = await run("restart", undefined, "frontend");

      expect(result).toMatchObject({ status: "succeeded", service: "frontend" });
      expect(docker.composeCommands()).toEqual(["up -d --no-deps --no-recreate --scale frontend=2 frontend"]);
      expect(docker.containersOf("frontend")).toHaveLength(1);
    });

    it("should keep the old container and remove the new one when it is unhealthy", async () => {
      docker.unhealthyTags.add("0.0.1");
      const [oldContainer] = docker.containersOf("api");

      const result = await run("restart");

      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("the new container did not become healthy: the container is unhealthy");
      // only the new one was removed, the old one never got a stop
      expect(docker.containersOf("api")).toEqual([oldContainer]);
      expect(docker.containerCommands().join(" ")).not.toContain(`stop -t 30 ${oldContainer.id}`);
    });

    it("should fail when the restart command fails", async () => {
      docker.failingUpTags.add("0.0.1");

      const result = await run("restart");

      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("failed to start api 0.0.1");
    });

    it("should fail when deploy.env has no tag for the service", async () => {
      fs.writeFileSync(deployEnv.path, "UPDATER_IMAGE_TAG=0.0.4\n");

      const result = await run("restart");

      // compose itself reports the missing variable
      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("API_IMAGE_TAG is not set");
    });
  });

  // ---------------------------------------------------------------------------
  // switching the gateway
  // ---------------------------------------------------------------------------
  describe("gateway switch", () => {
    const newest = (service: string) => docker.containersOf(service).at(-1)!;

    it("should switch the gateway between the health check and the stop of the old container", async () => {
      const [oldContainer] = docker.containersOf("api");
      await targets.write("api", oldContainer.name);

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("succeeded");
      // check the gateway, pull, start, test the config, reload, only then stop and remove the old container
      expect(docker.timeline()).toEqual(["nginx -t", "pull", "up", "nginx -t", "nginx -s reload", "stop", "rm"]);
      // the gateway saw the file with the NEW container when it was reloaded, not before
      expect(docker.reloads).toEqual([{ api: expect.stringContaining(`server ${newest("api").name}:3000 resolve max_fails=0;`), frontend: undefined }]);
      expect(await targets.readContainerName("api")).toBe(newest("api").name);
      expect(newest("api").name).not.toBe(oldContainer.name);
      expect(result?.output).toContain(`Switching the gateway to the api container ${newest("api").name}`);
    });

    it("should switch the frontend with the port of the frontend", async () => {
      await run("restart", undefined, "frontend");

      expect(await targets.read("frontend")).toContain(`server ${newest("frontend").name}:8080 resolve max_fails=0;`);
      expect(await targets.read("api")).toBeUndefined();
    });

    it("should keep the old container as the target until the new one is healthy", async () => {
      const [oldContainer] = docker.containersOf("api");
      await targets.write("api", oldContainer.name);
      const targetAtCall: { command: string; target: string | undefined }[] = [];
      const start = docker.run.bind(docker);
      vi.spyOn(docker, "run").mockImplementation(async (command, args, options) => {
        targetAtCall.push({ command: args.join(" "), target: await targets.readContainerName("api") });
        return start(command, args, options);
      });

      await run("deploy", "0.0.3");

      // every command up to the health checks (and the check of the gateway before) still sees the old container
      const switchIndex = targetAtCall.findIndex((call) => call.command.includes("nginx -t") && call.target !== oldContainer.name);
      expect(switchIndex).toBeGreaterThan(0);
      expect(targetAtCall.slice(0, switchIndex).every((call) => call.target === oldContainer.name)).toBe(true);
      expect(targetAtCall.slice(0, switchIndex).some((call) => call.command.startsWith("inspect"))).toBe(true);
      vi.restoreAllMocks();
    });

    it("should wait for the drain time before it stops the old container", async () => {
      const drain = new Updater(deploymentService, new DockerCompose(docker, { projectDir, commandTimeoutMs: 1000 }), deployEnv, targets, { ...CONFIG, drainMs: 120 }, ledger);

      await deploymentService.requestDeployment({ action: "restart", service: "api", requestedBy: testUser.userId });
      const started = Date.now();
      const result = await drain.processNext();

      expect(result?.status).toBe("succeeded");
      expect(Date.now() - started).toBeGreaterThanOrEqual(110);
      expect(result?.output).toContain("Waiting 120ms for the requests of the old api container to finish");
    });

    it("should not switch the gateway when the new container is unhealthy", async () => {
      docker.unhealthyTags.add("0.0.3");
      const [oldContainer] = docker.containersOf("api");
      await targets.write("api", oldContainer.name);
      const before = await targets.read("api");

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("rolled_back");
      // only the check of the gateway before the start, no reload and no change of the file
      expect(docker.gatewayCommands()).toEqual(["nginx -t"]);
      expect(await targets.read("api")).toBe(before);
    });

    it("should restore the file, remove the new container and leave the old one alone when the reload fails", async () => {
      docker.failGatewayReload = true;
      const [oldContainer] = docker.containersOf("api");
      await targets.write("api", oldContainer.name);
      const before = await targets.read("api");

      const result = await run("deploy", "0.0.3");

      expect(result).toMatchObject({ status: "rolled_back", previousTag: "0.0.1" });
      expect(result?.error).toContain("The gateway could not be switched to the new api container");
      expect(result?.error).toContain("invalid PID number");
      expect(await targets.read("api")).toBe(before);
      expect(docker.containersOf("api")).toEqual([oldContainer]);
      // the old container was never stopped, the new one was
      const stopped = docker.containerCommands().map((command) => command.split(" ").pop());
      expect(stopped).not.toContain(oldContainer.id);
      expect(stopped).toHaveLength(2);
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
      // the gateway was told to read the restored file again (the reload fails here too, it is best effort)
      expect(docker.gatewayCommands().filter((command) => command === "nginx -s reload")).toHaveLength(2);
    });

    it("should remove the file again when there was none and the config test fails", async () => {
      docker.failGatewayTest = true;
      // the first test (before the start) must pass: only fail from the second one on
      let tests = 0;
      const start = docker.run.bind(docker);
      vi.spyOn(docker, "run").mockImplementation(async (command, args, options) => {
        if (args.includes("exec") && !args.includes("reload")) docker.failGatewayTest = ++tests > 1;
        return start(command, args, options);
      });

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("test failed");
      expect(await targets.read("api")).toBeUndefined();
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
      expect(docker.reloads).toEqual([]);
      vi.restoreAllMocks();
    });

    it("should fail before it starts anything when the gateway is not running", async () => {
      docker.gatewayRunning = false;

      for (const action of ["deploy", "restart"] as const) {
        const result = await run(action, action === "deploy" ? "0.0.3" : undefined);

        expect(result?.status).toBe("failed");
        expect(result?.error).toContain("The gateway is not running or its configuration is invalid");
        expect(result?.error).toContain('service "gateway" is not running');
        expect(result?.error).toContain("nothing was changed");
      }
      // the gateway is checked first: not even the image is pulled
      expect(docker.composeCommands()).toEqual([]);
      expect(docker.containerCommands()).toEqual([]);
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
      expect(await deployEnv.readTag("api")).toBe("0.0.1");
      expect(await targets.read("api")).toBeUndefined();
    });

    it("should not stop the old container when the new one is healthy but the file cannot be written", async () => {
      vi.spyOn(targets, "write").mockRejectedValue(new Error("read-only file system"));

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("rolled_back");
      expect(result?.error).toContain("read-only file system");
      expect(docker.containersOf("api").map((container) => container.tag)).toEqual(["0.0.1"]);
      vi.restoreAllMocks();
    });

    it("should switch to the new container when the service was not running", async () => {
      docker.serviceContainers = [];

      const result = await run("restart");

      expect(result?.status).toBe("succeeded");
      expect(await targets.readContainerName("api")).toBe(newest("api").name);
      expect(docker.containerCommands()).toEqual([]);
    });

    it("should refuse a container name that is not a plain name", async () => {
      await expect(targets.write("api", "x; deny all")).rejects.toThrow("invalid container name");
      expect(await targets.read("api")).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // reconciling the targets at the start
  // ---------------------------------------------------------------------------
  describe("reconcileGateway", () => {
    it("should point each service to its only running container and reload once", async () => {
      await updater.reconcileGateway();

      expect(await targets.readContainerName("api")).toBe(docker.containersOf("api")[0].name);
      expect(await targets.readContainerName("frontend")).toBe(docker.containersOf("frontend")[0].name);
      expect(docker.gatewayCommands()).toEqual(["nginx -t", "nginx -s reload"]);
      expect(docker.containerCommands()).toEqual([]);
    });

    it("should do nothing when the files already match", async () => {
      await updater.reconcileGateway();
      docker.calls = [];

      await updater.reconcileGateway();

      expect(docker.gatewayCommands()).toEqual([]);
    });

    it("should correct a stale target, e.g. after a manual recreate", async () => {
      await targets.write("api", "todo-api-api-9");

      await updater.reconcileGateway();

      expect(await targets.readContainerName("api")).toBe(docker.containersOf("api")[0].name);
    });

    it("should remove the target of a service without a running container", async () => {
      await targets.write("api", docker.containersOf("api")[0].name);
      docker.containersOf("api")[0].stopped = true;

      await updater.reconcileGateway();

      expect(await targets.read("api")).toBeUndefined();
      expect(docker.gatewayCommands()).toContain("nginx -s reload");
    });

    it("should read a target file of the older format and rewrite it with max_fails=0", async () => {
      const name = docker.containersOf("api")[0].name;
      fs.mkdirSync(path.join(projectDir, "gateway", "targets"), { recursive: true });
      fs.writeFileSync(path.join(projectDir, "gateway", "targets", "api.conf"), `server ${name}:3000 resolve;\n`);
      expect(await targets.readContainerName("api")).toBe(name);

      await updater.reconcileGateway();

      expect(await targets.read("api")).toContain(`server ${name}:3000 resolve max_fails=0;`);
      expect(docker.gatewayCommands()).toContain("nginx -s reload");
    });

    it("should leave the target as it is when several containers run, and never stop one", async () => {
      docker.addContainer("api", "0.0.2");
      await targets.write("api", docker.containersOf("api")[0].name);
      const before = await targets.read("api");

      await updater.reconcileGateway();

      expect(await targets.read("api")).toBe(before);
      expect(docker.containerCommands()).toEqual([]);
    });

    it("should keep the files and not fail when the gateway is not running", async () => {
      docker.gatewayRunning = false;

      await expect(updater.reconcileGateway()).resolves.toBeUndefined();

      expect(await targets.readContainerName("api")).toBe(docker.containersOf("api")[0].name);
    });

    it("should run at the end of prepare, after the interrupted operations were recovered", async () => {
      await updater.prepare({ attempts: 1, delayMs: 1 });

      expect(await targets.readContainerName("api")).toBe(docker.containersOf("api")[0].name);
    });

    it("should not stop the start of the updater when docker cannot be asked", async () => {
      vi.spyOn(DockerCompose.prototype, "listContainerIds").mockRejectedValue(new Error("docker is not reachable"));

      await expect(updater.reconcileGateway()).resolves.toBeUndefined();
      vi.restoreAllMocks();
    });
  });

  // ---------------------------------------------------------------------------
  // robustness
  // ---------------------------------------------------------------------------
  describe("robustness", () => {
    it("should finish the operation as failed when something unexpected breaks", async () => {
      vi.spyOn(deployEnv, "writeTag").mockRejectedValue(new Error("disk full"));

      const result = await run("deploy", "0.0.3");

      expect(result?.status).toBe("failed");
      expect(result?.error).toBeTruthy();
      vi.restoreAllMocks();
      // the next operation is not blocked
      await expect(deploymentService.requestDeployment({ action: "restart", requestedBy: testUser.userId })).resolves.toBeDefined();
    });

    it("should mark operations that were interrupted by a stop of the updater as failed", async () => {
      await deploymentService.requestDeployment({ action: "restart", requestedBy: testUser.userId });
      const interrupted = await deploymentService.claimNextDeployment();

      expect(await updater.recoverInterruptedOperations()).toBe(1);

      const stored = await deploymentService.getDeployment(interrupted!.deploymentId);
      expect(stored?.status).toBe("failed");
      expect(stored?.error).toContain("The updater was stopped");
      expect(stored?.error).not.toContain("containers of the service");
      expect(await deploymentService.getActiveDeployment()).toBeUndefined();
    });

    it("should name two containers of a service in the error of the interrupted operation and leave both running", async () => {
      // the updater was stopped in the middle of a rollout of the frontend
      const second = docker.addContainer("frontend", "0.1.1");
      await deploymentService.requestDeployment({ action: "deploy", service: "frontend", targetTag: "0.1.1", requestedBy: testUser.userId });
      const interrupted = await deploymentService.claimNextDeployment();

      expect(await updater.recoverInterruptedOperations()).toBe(1);

      const stored = await deploymentService.getDeployment(interrupted!.deploymentId);
      expect(stored?.status).toBe("failed");
      expect(stored?.error).toContain("The updater was stopped");
      expect(stored?.error).toContain("There are 2 containers of the service frontend");
      expect(stored?.error).toContain(second.id.slice(0, 12));
      expect(docker.containersOf("frontend")).toHaveLength(2);
      expect(docker.containerCommands()).toEqual([]);
    });

    it("should still recover when docker cannot be asked", async () => {
      vi.spyOn(DockerCompose.prototype, "listContainerIds").mockRejectedValue(new Error("docker is not reachable"));
      await deploymentService.requestDeployment({ action: "restart", requestedBy: testUser.userId });
      await deploymentService.claimNextDeployment();

      expect(await updater.recoverInterruptedOperations()).toBe(1);
      vi.restoreAllMocks();
    });

    it("should wait at the start until the table deployments exists", async () => {
      // e.g. the first start of the stack: the api has not run the migrations yet
      const recover = vi
        .spyOn(deploymentService, "failInterruptedDeployments")
        .mockRejectedValueOnce(new Error('relation "deployments" does not exist'))
        .mockRejectedValueOnce(new Error('relation "deployments" does not exist'))
        .mockResolvedValue(0);

      await updater.prepare({ attempts: 5, delayMs: 1 });

      expect(recover).toHaveBeenCalledTimes(3);
      vi.restoreAllMocks();
    });

    it("should give up after the last attempt", async () => {
      vi.spyOn(deploymentService, "failInterruptedDeployments").mockRejectedValue(new Error("database gone"));

      await expect(updater.prepare({ attempts: 3, delayMs: 1 })).rejects.toThrow("database gone");
      vi.restoreAllMocks();
    });

    it("should not touch queued operations when recovering", async () => {
      await deploymentService.requestDeployment({ action: "restart", requestedBy: testUser.userId });

      expect(await updater.recoverInterruptedOperations()).toBe(0);
      expect((await deploymentService.getActiveDeployment())?.status).toBe("queued");
    });

    it("should pick up queued operations by itself after start() and stop cleanly", async () => {
      updater.start();
      const queued = await deploymentService.requestDeployment({ action: "pull", targetTag: "0.0.3", requestedBy: testUser.userId });

      await vi.waitFor(async () => expect((await deploymentService.getDeployment(queued.deploymentId))?.status).toBe("succeeded"), {
        timeout: 3000,
      });
      await updater.stop();

      // nothing is processed after the stop
      const afterStop = await deploymentService.requestDeployment({ action: "restart", requestedBy: testUser.userId });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await deploymentService.getDeployment(afterStop.deploymentId))?.status).toBe("queued");
    });
  });
});
