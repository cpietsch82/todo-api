import fs from "node:fs/promises";
import path from "node:path";
import type { ManagedService } from "@/modules/admin/schema/deployment.schema";

/** the folder (relative to the project folder) that the gateway reads, mounted read-only at /etc/nginx/targets */
export const GATEWAY_TARGETS_DIR = path.join("gateway", "targets");

// the port the service listens on inside of the compose network (see gateway/nginx.conf)
const TARGET_PORTS: Record<ManagedService, number> = { api: 3000, frontend: 8080 };

// what docker allows in a container name; nothing else is ever written into an nginx config
export const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

// also reads the older format without max_fails=0, so a file written by an earlier version still names its container
const targetLine = /^server ([^:\s;]+):\d+ resolve(?: max_fails=0)?;$/m;

/**
 * The files gateway/targets/<service>.conf: each names the one container the gateway forwards a service to (see
 * gateway/nginx.conf). Without a file, or with a container that does not exist, the gateway falls back to the service
 * name, so a missing or stale file never breaks it. Only the updater writes these files, the container name comes from
 * docker (see DockerCompose.getContainerName) and is checked again here.
 */
export class GatewayTargets {
  constructor(readonly directory: string) {}

  /** the raw content of the file of the service, undefined when there is none */
  async read(service: ManagedService): Promise<string | undefined> {
    try {
      return await fs.readFile(this.fileOf(service), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** the container the file of the service names, undefined when there is no file or it has no target */
  async readContainerName(service: ManagedService): Promise<string | undefined> {
    return targetLine.exec((await this.read(service)) ?? "")?.[1];
  }

  /** true when the file of the service is exactly what write() would write for the container (older formats are not) */
  async isCurrent(service: ManagedService, containerName: string): Promise<boolean> {
    return (await this.read(service)) === this.contentFor(service, containerName);
  }

  /** makes the service point to the container (the new file replaces the old one in one step) */
  async write(service: ManagedService, containerName: string): Promise<void> {
    if (!CONTAINER_NAME_PATTERN.test(containerName)) {
      throw new Error(`Refusing to use the invalid container name ${JSON.stringify(containerName)}`);
    }
    await this.writeContent(service, this.contentFor(service, containerName));
  }

  // max_fails=0: with only this container (the backup entry of the upstream is the same one) nginx must never mark it
  // as failed, a single reset would otherwise leave "no live upstreams" for fail_timeout (see gateway/nginx.conf)
  private contentFor(service: ManagedService, containerName: string): string {
    return `# written by the updater, do not edit\nserver ${containerName}:${TARGET_PORTS[service]} resolve max_fails=0;\n`;
  }

  /** puts the content from before back (read), or removes the file when there was none (undefined) */
  async restore(service: ManagedService, content: string | undefined): Promise<void> {
    if (content === undefined) {
      await fs.rm(this.fileOf(service), { force: true });
      return;
    }
    await this.writeContent(service, content);
  }

  private async writeContent(service: ManagedService, content: string): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
    const temporaryPath = `${this.fileOf(service)}.tmp`;
    // nginx runs as an unprivileged user, the updater as root: the file has to be readable for everybody
    await fs.writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o644 });
    await fs.chmod(temporaryPath, 0o644);
    await fs.rename(temporaryPath, this.fileOf(service));
  }

  private fileOf(service: ManagedService): string {
    return path.join(this.directory, `${service}.conf`);
  }
}
