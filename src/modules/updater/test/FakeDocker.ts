import fs from "node:fs";
import type { CommandOptions, CommandResult, CommandRunner } from "@/modules/updater/CommandRunner";

export interface RecordedCall {
  args: string[];
  /** the API_IMAGE_TAG the command got in its environment */
  apiTag: string | undefined;
  /** the FRONTEND_IMAGE_TAG the command got in its environment */
  frontendTag: string | undefined;
}

export interface FakeContainer {
  id: string;
  /** the container name, e.g. todo-api-api-3 (the number counts up per service like in compose) */
  name: string;
  service: string;
  tag: string;
  startedAt: string;
  /** stopped with docker stop */
  stopped: boolean;
}

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const fail = (stderr: string): CommandResult => ({ exitCode: 1, stdout: "", stderr, timedOut: false });

const TAG_VARIABLE: Record<string, string> = { api: "API_IMAGE_TAG", frontend: "FRONTEND_IMAGE_TAG" };

/**
 * Simulates the docker commands of the updater for the tests: which tags can be pulled, which versions become healthy,
 * which containers of a service exist. "up" with --scale adds a container next to the existing ones like compose does,
 * "stop" and "rm" work on container ids.
 */
export class FakeDocker implements CommandRunner {
  calls: RecordedCall[] = [];
  /** tags that do not exist on the registry */
  missingTags = new Set<string>();
  /** versions whose container becomes unhealthy */
  unhealthyTags = new Set<string>();
  /** versions whose container exits right after the start */
  crashingTags = new Set<string>();
  /** versions whose image has no healthcheck */
  withoutHealthcheck = new Set<string>();
  /** versions for which docker compose up fails without creating a container */
  failingUpTags = new Set<string>();
  /** false: docker compose exec gateway fails like it does for a gateway that is not running */
  gatewayRunning = true;
  /** nginx -t of the gateway reports an invalid configuration */
  failGatewayTest = false;
  /** nginx -s reload fails */
  failGatewayReload = false;
  /** the folder with the target files of the gateway; set it to have the files recorded at each reload */
  targetsDir: string | undefined;
  /** the target files (service to content) as they were at each reload of the gateway */
  reloads: Record<string, string | undefined>[] = [];
  failStop = false;
  failRemove = false;
  /** versions whose container applies this many database migrations when it starts (its entrypoint) */
  migrationsByTag = new Map<string, number>();
  /** the migrations applied so far, read by the fake MigrationLedger of the tests */
  appliedMigrations = 17;
  /** every container of the services api and frontend that exists, running or stopped */
  serviceContainers: FakeContainer[] = [];
  private counter = 0;
  private numbers = new Map<string, number>();
  /** what "docker compose ps --all --format json" reports (one JSON object per line, like compose v2.21+ and v5) */
  containers: Record<string, unknown>[] = [
    {
      Command: '"docker-entrypoint.s…"',
      ExitCode: 0,
      Health: "healthy",
      Image: "postgres:16-alpine",
      Labels: "com.docker.compose.project.working_dir=/volume1/docker/todo-api,com.docker.compose.service=postgres",
      Name: "todo-database",
      Service: "postgres",
      State: "running",
      Status: "Up 2 hours (healthy)",
    },
    {
      ExitCode: 0,
      Health: "",
      Image: "ghcr.io/cpietsch82/todo-api-updater:0.0.4",
      Name: "todo-updater",
      Service: "updater",
      State: "running",
      Status: "Up 2 hours",
    },
  ];
  /** the logs per service as docker writes them: what the container printed to stdout and to stderr */
  serviceLogs: Record<string, { stdout: string; stderr: string }> = {};

  constructor(runningApiTag?: string, runningFrontendTag?: string) {
    if (runningApiTag) this.addContainer("api", runningApiTag);
    if (runningFrontendTag) this.addContainer("frontend", runningFrontendTag);
  }

  /** the version of the (first) running container of the service */
  runningTagOf(service: string): string | undefined {
    return this.serviceContainers.find((container) => container.service === service && this.isRunning(container))?.tag;
  }

  get runningTag(): string | undefined {
    return this.runningTagOf("api");
  }

  containersOf(service: string): FakeContainer[] {
    return this.serviceContainers.filter((container) => container.service === service);
  }

  /** adds a container like a rollout that was interrupted or a manual one would leave it */
  addContainer(service: string, tag: string): FakeContainer {
    const number = (this.numbers.get(service) ?? 0) + 1;
    this.numbers.set(service, number);
    const container: FakeContainer = {
      id: `${(++this.counter).toString(16).padStart(4, "0")}${"c0ffee".repeat(10)}`.slice(0, 64),
      name: `todo-api-${service}-${number}`,
      service,
      tag,
      startedAt: new Date().toISOString(),
      stopped: false,
    };
    this.serviceContainers.push(container);
    this.appliedMigrations += service === "api" ? (this.migrationsByTag.get(tag) ?? 0) : 0;
    // a migration is applied once, starting the version again finds nothing new
    if (service === "api") this.migrationsByTag.delete(tag);
    return container;
  }

  async run(_command: string, args: readonly string[], { env }: CommandOptions): Promise<CommandResult> {
    const apiTag = env.API_IMAGE_TAG;
    const frontendTag = env.FRONTEND_IMAGE_TAG;
    this.calls.push({ args: [...args], apiTag, frontendTag });

    switch (args[0]) {
      case "inspect": {
        const container = this.serviceContainers.find((candidate) => candidate.id === args[args.length - 1]);
        if (!container) return fail("Error: No such object");
        return ok(args.includes("{{.Name}}") ? `/${container.name}` : JSON.stringify(this.state(container)));
      }
      case "stop": {
        if (this.failStop) return fail("cannot stop the container");
        const ids = args.slice(args.indexOf("-t") + 2);
        for (const container of this.serviceContainers) if (ids.includes(container.id)) container.stopped = true;
        return ok(ids.join("\n"));
      }
      case "rm": {
        if (this.failRemove) return fail("cannot remove the container");
        const ids = args.slice(1);
        this.serviceContainers = this.serviceContainers.filter((container) => !ids.includes(container.id));
        return ok(ids.join("\n"));
      }
    }

    // the arguments after the global options "compose --project-directory x -f y --env-file z"
    const command = args.slice(args.indexOf("--env-file") + 2);
    const service = command[command.length - 1];
    const tagOf = (name: string) => env[TAG_VARIABLE[name]];
    switch (command[0]) {
      case "pull": {
        const tag = tagOf(service);
        return tag && this.missingTags.has(tag) ? fail(`manifest for todo-${service}:${tag} not found`) : ok(`pulled ${service} ${tag}`);
      }
      case "up": {
        // like compose: the variable of the environment wins, otherwise the one of the env file
        const tag = tagOf(service) ?? this.tagOfEnvFile(args, service);
        if (!tag) return fail(`required variable ${TAG_VARIABLE[service]} is missing a value: ${TAG_VARIABLE[service]} is not set`);
        if (this.failingUpTags.has(tag)) return fail(`failed to start ${service} ${tag}`);

        if (command.includes("--scale")) {
          this.addContainer(service, tag);
        } else {
          // without --scale the only container is recreated
          this.serviceContainers = this.serviceContainers.filter((container) => container.service !== service);
          this.addContainer(service, tag);
        }
        return ok(`started ${service} ${tag}`);
      }
      case "exec": {
        // docker compose exec -T gateway nginx -t | nginx -s reload
        if (!this.gatewayRunning) return fail('service "gateway" is not running');
        if (!command.includes("reload")) {
          return this.failGatewayTest ? fail("nginx: configuration file /etc/nginx/nginx.conf test failed") : ok("test is successful");
        }
        if (this.failGatewayReload) return fail("nginx: [error] invalid PID number");
        this.reloads.push({ api: this.readTarget("api"), frontend: this.readTarget("frontend") });
        return ok("signal process started");
      }
      case "ps":
        if (command.includes("--all") && command.includes("--format")) {
          return ok(this.containers.map((container) => JSON.stringify(container)).join("\n"));
        }
        if (command.includes("-q")) {
          const wanted = this.containersOf(service).filter((container) => command.includes("--all") || this.isRunning(container));
          return ok(wanted.map((container) => container.id).join("\n"));
        }
        return fail(`unexpected command ${command.join(" ")}`);
      case "logs": {
        const logs = this.serviceLogs[service];
        return logs
          ? { exitCode: 0, stdout: logs.stdout, stderr: logs.stderr, timedOut: false }
          : fail(`no such service: ${service}`);
      }
      default:
        return fail(`unexpected command ${command.join(" ")}`);
    }
  }

  /** the compose sub commands in the order they were run, e.g. ["pull api", "up -d --no-deps --no-recreate --scale api=2 api"] */
  composeCommands(): string[] {
    return this.calls
      .filter((call) => call.args[0] === "compose")
      .map((call) => call.args.slice(call.args.indexOf("--env-file") + 2).join(" "))
      .filter((command) => !command.startsWith("ps") && !command.startsWith("logs") && !command.startsWith("exec"));
  }

  /** the commands run in the gateway, as "nginx -t" or "nginx -s reload" */
  gatewayCommands(): string[] {
    return this.calls
      .filter((call) => call.args[0] === "compose")
      .map((call) => call.args.slice(call.args.indexOf("--env-file") + 2))
      .filter((command) => command[0] === "exec")
      .map((command) => command.slice(command.indexOf("nginx")).join(" "));
  }

  /** the changes in the order they were made: compose commands, "nginx -t", "nginx -s reload", "stop", "rm" */
  timeline(): string[] {
    return this.calls
      .filter((call) => call.args[0] !== "inspect")
      .map((call) => (call.args[0] === "compose" ? call.args.slice(call.args.indexOf("--env-file") + 2) : call.args))
      .filter((command) => !["ps", "logs"].includes(command[0]))
      .map((command) => (command[0] === "exec" ? command.slice(command.indexOf("nginx")).join(" ") : command[0] === "up" ? "up" : command[0] === "pull" ? "pull" : command[0]));
  }

  private readTarget(service: string): string | undefined {
    if (!this.targetsDir) return undefined;
    try {
      return fs.readFileSync(`${this.targetsDir}/${service}.conf`, "utf8");
    } catch {
      return undefined;
    }
  }

  /** the docker commands of containers (stop, rm) in the order they were run */
  containerCommands(): string[] {
    return this.calls.filter((call) => ["stop", "rm"].includes(call.args[0])).map((call) => call.args.join(" "));
  }

  private isRunning(container: FakeContainer): boolean {
    return !container.stopped && !this.crashingTags.has(container.tag);
  }

  /** the variable of the service in the file after --env-file, read the way compose reads it (quotes removed) */
  private tagOfEnvFile(args: readonly string[], service: string): string | undefined {
    try {
      const content = fs.readFileSync(args[args.indexOf("--env-file") + 1], "utf8");
      const match = new RegExp(`^\\s*${TAG_VARIABLE[service]}\\s*=(.*)$`, "m").exec(content);
      return match?.[1].trim().replace(/^["']|["']$/g, "") || undefined;
    } catch {
      return undefined;
    }
  }

  private state(container: FakeContainer) {
    const { tag, startedAt } = container;
    if (container.stopped || this.crashingTags.has(tag)) return { Status: "exited", StartedAt: startedAt };
    if (this.withoutHealthcheck.has(tag)) return { Status: "running", StartedAt: startedAt };
    return {
      Status: "running",
      StartedAt: startedAt,
      Health: { Status: this.unhealthyTags.has(tag) ? "unhealthy" : "healthy" },
    };
  }
}
