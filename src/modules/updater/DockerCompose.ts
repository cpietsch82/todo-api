import path from "node:path";
import type { CommandResult, CommandRunner } from "./CommandRunner";
import { RELEASE_TAG_PATTERN } from "@/modules/admin/DeploymentService";
import { DEPLOYMENT_SERVICES, type ManagedService } from "@/modules/admin/schema/deployment.schema";
import { TAG_KEYS } from "./DeployEnvFile";
import { CONTAINER_NAME_PATTERN } from "./GatewayTargets";
import { MAX_LOG_TAIL, SERVICE_NAME_PATTERN } from "@/modules/admin/ContainerService";

// the services the updater may change (api and frontend); postgres, the gateway and the updater itself are never touched
export const MANAGED_SERVICES: readonly ManagedService[] = DEPLOYMENT_SERVICES;
export const COMPOSE_FILE_NAME = "docker-compose.yml";
export const DEPLOY_ENV_FILE_NAME = "deploy.env";

// variables of the compose file that must only come from deploy.env (or explicitly from the updater)
const TAG_VARIABLES = [...Object.values(TAG_KEYS), "UPDATER_IMAGE_TAG"];

// docker ids as "docker compose ps -q" prints them (full ids, but short ones are accepted); nothing else is ever
// handed to docker stop / docker rm
const CONTAINER_ID_PATTERN = /^[0-9a-f]{12,64}$/;

// how long docker stop waits after SIGTERM before it kills the container (the api shuts down gracefully)
export const STOP_TIMEOUT_SECONDS = 30;

export interface DockerComposeConfig {
  /** absolute path, the same as on the host, so the relative bind mounts of the compose file stay correct */
  projectDir: string;
  commandTimeoutMs: number;
}

/** the state of a container as docker inspect reports it (only the fields the updater needs) */
export interface ContainerState {
  Status: string;
  StartedAt?: string;
  Health?: { Status: string };
}

export interface CommandStep {
  /** the command line for the output of the operation */
  command: string;
  /** short name for error messages, e.g. "docker compose pull api" (without the long project paths) */
  label: string;
  result: CommandResult;
}

export const isSuccess = (step: CommandStep) => step.result.exitCode === 0 && !step.result.timedOut;

/** a short reason of a failed command for error messages */
export function describeStep(step: CommandStep): string {
  const { exitCode, stderr, timedOut } = step.result;
  if (timedOut) return `${step.label} timed out`;
  const lastLine = stderr.trim().split("\n").pop();
  return `${step.label} failed with exit code ${exitCode}${lastLine ? `: ${lastLine}` : ""}`;
}

/** a container as "docker compose ps --format json" reports it (only the fields that are used) */
export interface ComposeContainer {
  Service: string;
  Name: string;
  Image: string;
  State: string;
  Health: string;
  Status: string;
  ExitCode: number;
}

/**
 * Parses the output of "docker compose ps --format json": one JSON object per line (current versions) or one JSON
 * array (older versions of compose v2).
 */
export function parseComposePs(stdout: string): ComposeContainer[] {
  const text = stdout.trim();
  if (!text) return [];
  if (text.startsWith("[")) return JSON.parse(text) as ComposeContainer[];
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ComposeContainer);
}

// "2026-11-18T12:31:34.092411883Z ..." - docker cuts trailing zeros of the fraction, so it is padded for sorting
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z/;

/**
 * Docker writes what a container printed to stdout to its own stdout and stderr to stderr. With --timestamps both
 * can be merged into one log in the right order. A line without a timestamp stays behind the line before it.
 */
export function mergeLogStreams(stdout: string, stderr: string): string {
  const keyed: { key: string; index: number; line: string }[] = [];
  let index = 0;

  for (const stream of [stdout, stderr]) {
    let lastKey = "";
    for (const line of stream.split("\n")) {
      if (!line.trim()) continue;
      const match = TIMESTAMP.exec(line);
      if (match) lastKey = `${match[1]}.${(match[2] ?? "").padEnd(9, "0")}`;
      keyed.push({ key: lastKey, index: index++, line });
    }
  }

  return keyed
    .sort((a, b) => (a.key === b.key ? a.index - b.index : a.key < b.key ? -1 : 1))
    .map((entry) => entry.line)
    .join("\n");
}

function assertManagedService(service: string): asserts service is ManagedService {
  if (!(MANAGED_SERVICES as readonly string[]).includes(service)) {
    throw new Error(`Refusing to change the service ${JSON.stringify(service)}`);
  }
}

function assertContainerIds(ids: readonly string[]): void {
  for (const id of ids) {
    if (!CONTAINER_ID_PATTERN.test(id)) throw new Error(`Refusing to use the invalid container id ${JSON.stringify(id)}`);
  }
}

/**
 * A fixed set of docker commands for the services api and frontend, plus "nginx -t" and "nginx -s reload" in the
 * gateway to switch it to a container. There is no way to run any other command, and container ids are only ever taken
 * from the output of "docker compose ps" of such a service.
 */
export class DockerCompose {
  constructor(
    private readonly runner: CommandRunner,
    private readonly config: DockerComposeConfig,
  ) {}

  /** pulls the image of the service in the given version without changing the running container */
  pull(service: ManagedService, tag: string): Promise<CommandStep> {
    assertManagedService(service);
    return this.compose(["pull", service], { service, tag });
  }

  /**
   * Starts a container of the service with the given version (the version of deploy.env without a tag).
   * additional = true adds a second container next to the running one (scale 2, nothing is recreated or stopped),
   * so the running one keeps serving. false (re)creates the only container, for a service that is not running.
   */
  up(service: ManagedService, { tag, additional }: { tag?: string; additional: boolean }): Promise<CommandStep> {
    assertManagedService(service);
    const args = additional
      ? ["up", "-d", "--no-deps", "--no-recreate", "--scale", `${service}=2`, service]
      : ["up", "-d", "--no-deps", service];
    return this.compose(args, { service, tag });
  }

  /**
   * The ids of the containers of the service. Only running ones by default, with all = true also stopped ones.
   * @throws Error when docker fails, an unknown answer would otherwise look like "no container"
   */
  async listContainerIds(service: ManagedService, { all }: { all: boolean }): Promise<string[]> {
    assertManagedService(service);
    const step = await this.compose(all ? ["ps", "--all", "-q", service] : ["ps", "-q", service]);
    if (!isSuccess(step)) throw new Error(describeStep(step));

    const ids = step.result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    assertContainerIds(ids);
    return ids;
  }

  /** stops containers (SIGTERM, SIGKILL after STOP_TIMEOUT_SECONDS) */
  stop(ids: readonly string[]): Promise<CommandStep> {
    assertContainerIds(ids);
    return this.run(["stop", "-t", String(STOP_TIMEOUT_SECONDS), ...ids]);
  }

  /** removes stopped containers */
  remove(ids: readonly string[]): Promise<CommandStep> {
    assertContainerIds(ids);
    return this.run(["rm", ...ids]);
  }

  /** all containers of the compose project, also stopped ones */
  async listContainers(): Promise<ComposeContainer[]> {
    const step = await this.compose(["ps", "--all", "--format", "json"]);
    if (!isSuccess(step)) {
      throw new Error(`${step.label} failed: ${step.result.stderr.trim().split("\n").pop() ?? "unknown error"}`);
    }
    return parseComposePs(step.result.stdout);
  }

  /** the last lines of the log of one service of the compose project, read only */
  async logs(service: string, tail: number): Promise<CommandStep> {
    if (!SERVICE_NAME_PATTERN.test(service)) throw new Error(`Refusing to read the logs of ${JSON.stringify(service)}`);
    if (!Number.isInteger(tail) || tail < 1 || tail > MAX_LOG_TAIL) throw new Error(`Refusing the tail ${tail}`);

    return this.compose(["logs", "--no-color", "--no-log-prefix", "--timestamps", "--tail", String(tail), service]);
  }

  /**
   * The name of the container (e.g. todo-api-api-3), which the gateway can reach through the Docker DNS.
   * @throws Error when docker fails or the name is not a plain container name
   */
  async getContainerName(containerId: string): Promise<string> {
    assertContainerIds([containerId]);
    const inspect = await this.run(["inspect", "--format", "{{.Name}}", containerId]);
    if (!isSuccess(inspect)) throw new Error(describeStep(inspect));

    const name = inspect.result.stdout.trim().replace(/^\//, "");
    if (!CONTAINER_NAME_PATTERN.test(name)) throw new Error(`Refusing to use the invalid container name ${JSON.stringify(name)}`);
    return name;
  }

  /** checks the configuration of the running gateway; it also fails when the gateway is not running */
  testGateway(): Promise<CommandStep> {
    return this.compose(["exec", "-T", "gateway", "nginx", "-t"]);
  }

  /** makes the gateway read its configuration again; old workers finish their requests first (graceful) */
  reloadGateway(): Promise<CommandStep> {
    return this.compose(["exec", "-T", "gateway", "nginx", "-s", "reload"]);
  }

  /** the state of one container, undefined when it does not exist */
  async getContainerState(containerId: string): Promise<ContainerState | undefined> {
    assertContainerIds([containerId]);
    const inspect = await this.run(["inspect", "--format", "{{json .State}}", containerId]);
    if (!isSuccess(inspect)) return undefined;

    try {
      return JSON.parse(inspect.result.stdout) as ContainerState;
    } catch {
      return undefined;
    }
  }

  private async compose(args: string[], tagFor?: { service: ManagedService; tag?: string }): Promise<CommandStep> {
    if (tagFor?.tag !== undefined && !RELEASE_TAG_PATTERN.test(tagFor.tag)) {
      throw new Error(`Refusing to use the invalid tag ${JSON.stringify(tagFor.tag)}`);
    }

    const { projectDir } = this.config;
    return this.run(
      [
        "compose",
        "--project-directory",
        projectDir,
        "-f",
        path.join(projectDir, COMPOSE_FILE_NAME),
        "--env-file",
        path.join(projectDir, DEPLOY_ENV_FILE_NAME),
        ...args,
      ],
      tagFor?.tag === undefined ? undefined : { [TAG_KEYS[tagFor.service]]: tagFor.tag },
      `docker compose ${args.join(" ")}`,
    );
  }

  private async run(args: string[], tags?: Record<string, string>, label = `docker ${args.join(" ")}`): Promise<CommandStep> {
    // A tag variable in the environment would win over deploy.env, so all are removed and only the explicit one is set.
    const env = { ...process.env };
    for (const variable of TAG_VARIABLES) delete env[variable];
    Object.assign(env, tags);

    const result = await this.runner.run("docker", args, { env, timeoutMs: this.config.commandTimeoutMs });
    return { command: `docker ${args.join(" ")}`, label, result };
  }
}
