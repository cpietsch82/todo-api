import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DockerCompose } from "@/modules/updater/DockerCompose";
import { DeployEnvFile } from "@/modules/updater/DeployEnvFile";
import { ProcessCommandRunner } from "@/modules/updater/CommandRunner";
import { FakeDocker } from "./FakeDocker";

describe("DockerCompose", () => {
  const projectDir = "/volume1/docker/todo-api";
  const compose = (docker: FakeDocker) => new DockerCompose(docker, { projectDir, commandTimeoutMs: 1000 });

  afterEach(() => {
    delete process.env.API_IMAGE_TAG;
    delete process.env.FRONTEND_IMAGE_TAG;
    delete process.env.UPDATER_IMAGE_TAG;
  });

  it("should always use the compose file and deploy.env of the project folder", async () => {
    const docker = new FakeDocker();

    await compose(docker).pull("api", "0.0.3");

    expect(docker.calls[0].args).toEqual([
      "compose",
      "--project-directory",
      projectDir,
      "-f",
      "/volume1/docker/todo-api/docker-compose.yml",
      "--env-file",
      "/volume1/docker/todo-api/deploy.env",
      "pull",
      "api",
    ]);
  });

  it("should only touch the services api and frontend", async () => {
    const docker = new FakeDocker("0.0.1", "0.1.0");
    const subject = compose(docker);

    await subject.pull("api", "0.0.3");
    await subject.up("api", { tag: "0.0.3", additional: true });
    await subject.pull("frontend", "0.1.1");
    await subject.up("frontend", { tag: "0.1.1", additional: false });

    expect(docker.composeCommands()).toEqual([
      "pull api",
      "up -d --no-deps --no-recreate --scale api=2 api",
      "pull frontend",
      "up -d --no-deps frontend",
    ]);
  });

  it("should run exactly nginx -t and nginx -s reload in the gateway", async () => {
    const docker = new FakeDocker();
    const subject = compose(docker);

    await subject.testGateway();
    await subject.reloadGateway();

    expect(docker.calls.map((call) => call.args.slice(call.args.indexOf("--env-file") + 2))).toEqual([
      ["exec", "-T", "gateway", "nginx", "-t"],
      ["exec", "-T", "gateway", "nginx", "-s", "reload"],
    ]);
  });

  it("should read the name of a container by its id and refuse anything that is not a name", async () => {
    const docker = new FakeDocker("0.0.1");
    const subject = compose(docker);
    const [container] = docker.containersOf("api");

    expect(await subject.getContainerName(container.id)).toBe(container.name);
    await expect(subject.getContainerName("x; rm -rf /")).rejects.toThrow("invalid container id");
    vi.spyOn(docker, "run").mockResolvedValue({ exitCode: 0, stdout: "/bad name;\n", stderr: "", timedOut: false });
    await expect(subject.getContainerName(container.id)).rejects.toThrow("invalid container name");
    vi.restoreAllMocks();
  });

  it.each(["postgres", "updater", "gateway", "api; rm -rf /"])("should refuse the service %j", async (service) => {
    const docker = new FakeDocker();
    const subject = compose(docker);
    const unknown = service as never;

    expect(() => subject.pull(unknown, "0.0.3")).toThrow("Refusing to change the service");
    expect(() => subject.up(unknown, { additional: true })).toThrow("Refusing to change the service");
    await expect(subject.listContainerIds(unknown, { all: false })).rejects.toThrow("Refusing to change the service");
    expect(docker.calls).toHaveLength(0);
  });

  it("should set only the tag variable of the service and remove all others from the environment", async () => {
    // e.g. an old tag line in .env.api, which the updater container gets as environment
    process.env.API_IMAGE_TAG = "0.0.1";
    process.env.FRONTEND_IMAGE_TAG = "0.1.0";
    process.env.UPDATER_IMAGE_TAG = "0.0.1";
    const docker = new FakeDocker("0.0.1", "0.1.0");

    await compose(docker).up("api", { additional: true });
    await compose(docker).up("api", { tag: "0.0.3", additional: true });
    await compose(docker).up("frontend", { tag: "0.1.1", additional: true });

    expect(docker.calls.map((call) => [call.apiTag, call.frontendTag])).toEqual([
      [undefined, undefined],
      ["0.0.3", undefined],
      [undefined, "0.1.1"],
    ]);
  });

  it.each(["latest", "0.0.3; docker rm -f todo-database", ""])("should refuse the tag %j", async (tag) => {
    const docker = new FakeDocker();

    await expect(compose(docker).up("api", { tag, additional: true })).rejects.toThrow("Refusing to use the invalid tag");
    await expect(compose(docker).pull("frontend", tag)).rejects.toThrow("Refusing to use the invalid tag");
    expect(docker.calls).toHaveLength(0);
  });

  it("should list the running containers of a service, or all of them", async () => {
    const docker = new FakeDocker("0.0.1");
    const [running] = docker.containersOf("api");
    const stopped = docker.addContainer("api", "0.0.2");
    stopped.stopped = true;

    expect(await compose(docker).listContainerIds("api", { all: false })).toEqual([running.id]);
    expect(await compose(docker).listContainerIds("api", { all: true })).toEqual([running.id, stopped.id]);
    expect(await compose(docker).listContainerIds("frontend", { all: true })).toEqual([]);
  });

  it("should stop with a timeout and remove only valid container ids", async () => {
    const docker = new FakeDocker("0.0.1");
    const [container] = docker.containersOf("api");

    await compose(docker).stop([container.id]);
    await compose(docker).remove([container.id]);

    expect(docker.containerCommands()).toEqual([`stop -t 30 ${container.id}`, `rm ${container.id}`]);
    expect(() => compose(docker).stop(["--all"])).toThrow("invalid container id");
    expect(() => compose(docker).remove(["abc; rm -rf /"])).toThrow("invalid container id");
  });

  it("should read the state of one container", async () => {
    const docker = new FakeDocker("0.0.1");
    const [container] = docker.containersOf("api");

    const state = await compose(docker).getContainerState(container.id);

    expect(state).toMatchObject({ Status: "running", Health: { Status: "healthy" } });
    expect(docker.calls[0].args.slice(0, 3)).toEqual(["inspect", "--format", "{{json .State}}"]);
  });

  it("should return no state when the container does not exist", async () => {
    expect(await compose(new FakeDocker()).getContainerState("0".repeat(64))).toBeUndefined();
  });
});

describe("DeployEnvFile", () => {
  let directory: string;
  const file = () => new DeployEnvFile(path.join(directory, "deploy.env"));

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("should read the api tag, also with quotes and spaces", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    fs.writeFileSync(path.join(directory, "deploy.env"), '# comment\nUPDATER_IMAGE_TAG=0.0.4\n API_IMAGE_TAG = "0.0.2"\n');

    expect(await file().readTag("api")).toBe("0.0.2");
  });

  it("should return undefined when the file or the line is missing", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));

    expect(await file().readTag("api")).toBeUndefined();
    fs.writeFileSync(path.join(directory, "deploy.env"), "UPDATER_IMAGE_TAG=0.0.4\n");
    expect(await file().readTag("api")).toBeUndefined();
  });

  it("should replace only the api line and keep comments and other variables", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    fs.writeFileSync(path.join(directory, "deploy.env"), "# versions\nAPI_IMAGE_TAG=0.0.1\nUPDATER_IMAGE_TAG=0.0.4\n");

    await file().writeTag("api", "0.0.3");

    expect(fs.readFileSync(path.join(directory, "deploy.env"), "utf8")).toBe(
      "# versions\nAPI_IMAGE_TAG=0.0.3\nUPDATER_IMAGE_TAG=0.0.4\n",
    );
    expect(fs.existsSync(path.join(directory, "deploy.env.tmp"))).toBe(false);
  });

  it("should add the api line when it is missing", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    fs.writeFileSync(path.join(directory, "deploy.env"), "UPDATER_IMAGE_TAG=0.0.4\n");

    await file().writeTag("api", "0.0.3");

    expect(fs.readFileSync(path.join(directory, "deploy.env"), "utf8")).toBe("UPDATER_IMAGE_TAG=0.0.4\nAPI_IMAGE_TAG=0.0.3\n");
  });

  it("should keep the mode of the file, the updater writes it as root", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    const envPath = path.join(directory, "deploy.env");
    fs.writeFileSync(envPath, "API_IMAGE_TAG=0.0.1\n");
    fs.chmodSync(envPath, 0o640);

    await file().writeTag("api", "0.0.3");

    expect(fs.statSync(envPath).mode & 0o777).toBe(0o640);
  });

  it("should give the file back to its owner instead of leaving it to root", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    const envPath = path.join(directory, "deploy.env");
    fs.writeFileSync(envPath, "API_IMAGE_TAG=0.0.1\n");
    const { uid, gid } = fs.statSync(envPath);
    const chown = vi.spyOn(fsPromises, "chown");

    try {
      await file().writeTag("api", "0.0.3");

      expect(chown).toHaveBeenCalledWith(`${envPath}.tmp`, uid, gid);
    } finally {
      chown.mockRestore();
    }
  });

  it("should still write the file when it may not change the owner (updater without root)", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    const envPath = path.join(directory, "deploy.env");
    fs.writeFileSync(envPath, "API_IMAGE_TAG=0.0.1\n");
    const chown = vi
      .spyOn(fsPromises, "chown")
      .mockRejectedValue(Object.assign(new Error("operation not permitted"), { code: "EPERM" }));

    try {
      await file().writeTag("api", "0.0.3");

      expect(fs.readFileSync(envPath, "utf8")).toBe("API_IMAGE_TAG=0.0.3\n");
    } finally {
      chown.mockRestore();
    }
  });

  it("should read and write the frontend tag without touching the api tag", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    const envPath = path.join(directory, "deploy.env");
    fs.writeFileSync(envPath, "API_IMAGE_TAG=0.0.1\nFRONTEND_IMAGE_TAG=0.1.0\nUPDATER_IMAGE_TAG=0.0.4\n");

    expect(await file().readTag("frontend")).toBe("0.1.0");
    await file().writeTag("frontend", "0.1.1");

    expect(fs.readFileSync(envPath, "utf8")).toBe("API_IMAGE_TAG=0.0.1\nFRONTEND_IMAGE_TAG=0.1.1\nUPDATER_IMAGE_TAG=0.0.4\n");
    expect(await file().readTag("api")).toBe("0.0.1");
  });

  it("should add the frontend line when it is missing", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));
    fs.writeFileSync(path.join(directory, "deploy.env"), "API_IMAGE_TAG=0.0.1\n");

    await file().writeTag("frontend", "0.1.1");

    expect(fs.readFileSync(path.join(directory, "deploy.env"), "utf8")).toBe("API_IMAGE_TAG=0.0.1\nFRONTEND_IMAGE_TAG=0.1.1\n");
  });

  it("should refuse to write an invalid tag", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-env-"));

    await expect(file().writeTag("api", "0.0.3\nEVIL=1")).rejects.toThrow("Refusing to write the invalid tag");
    expect(fs.existsSync(path.join(directory, "deploy.env"))).toBe(false);
  });
});

describe("ProcessCommandRunner", () => {
  const runner = new ProcessCommandRunner();
  const node = process.execPath;

  it("should return exit code and output", async () => {
    const result = await runner.run(node, ["-e", "console.log('out'); console.error('err'); process.exit(3)"], {
      env: process.env,
      timeoutMs: 5000,
    });

    expect(result).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
  });

  it("should pass an argument as it is and never run it through a shell", async () => {
    const result = await runner.run(node, ["-e", "console.log(process.argv[1])", "1.2.3; echo injected"], {
      env: process.env,
      timeoutMs: 5000,
    });

    expect(result.stdout).toBe("1.2.3; echo injected\n");
  });

  it("should stop a command that runs too long", async () => {
    const result = await runner.run(node, ["-e", "setTimeout(() => {}, 60000)"], { env: process.env, timeoutMs: 200 });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  it("should report a program that does not exist", async () => {
    const result = await runner.run("this-program-does-not-exist", [], { env: process.env, timeoutMs: 5000 });

    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain("ENOENT");
  });
});
