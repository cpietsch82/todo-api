import fs from "node:fs/promises";
import { RELEASE_TAG_PATTERN } from "@/modules/admin/DeploymentService";
import type { ManagedService } from "@/modules/admin/schema/deployment.schema";

/** the variable of deploy.env that holds the image tag of each service the updater manages */
export const TAG_KEYS: Record<ManagedService, string> = {
  api: "API_IMAGE_TAG",
  frontend: "FRONTEND_IMAGE_TAG",
};

const tagLine = (service: ManagedService) => new RegExp(`^\\s*${TAG_KEYS[service]}\\s*=(.*)$`);

/**
 * The file deploy.env next to docker-compose.yml. It holds the versions of the api (API_IMAGE_TAG) and of the
 * frontend (FRONTEND_IMAGE_TAG), both written by the updater, and the version of the updater itself
 * (UPDATER_IMAGE_TAG, only changed by hand). Only the tag line of the requested service is ever changed here, every
 * other line is kept as it is.
 */
export class DeployEnvFile {
  constructor(readonly path: string) {}

  async readTag(service: ManagedService): Promise<string | undefined> {
    const content = await this.readContent();
    if (content === undefined) return undefined;

    for (const line of content.split("\n")) {
      const match = tagLine(service).exec(line);
      if (match) return match[1].trim().replace(/^["']|["']$/g, "") || undefined;
    }
    return undefined;
  }

  /** Replaces (or adds) the tag of the service. Only released versions are written. */
  async writeTag(service: ManagedService, tag: string): Promise<void> {
    if (!RELEASE_TAG_PATTERN.test(tag)) throw new Error(`Refusing to write the invalid tag ${JSON.stringify(tag)}`);

    const lines = (await this.readContent())?.replace(/\n$/, "").split("\n") ?? [];
    const newLine = `${TAG_KEYS[service]}=${tag}`;
    const index = lines.findIndex((line) => tagLine(service).test(line));
    if (index === -1) lines.push(newLine);
    else lines[index] = newLine;

    await this.writeContent(`${lines.join("\n")}\n`);
  }

  /**
   * The new content is written to a temporary file that replaces the old one in one step, so a crash never leaves a
   * half written file behind. The temporary file gets the mode and the owner of the old one first: the updater runs
   * as root, the file would belong to root afterwards and could no longer be edited on the host without sudo.
   */
  private async writeContent(content: string): Promise<void> {
    const original = await fs.stat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });

    const temporaryPath = `${this.path}.tmp`;
    await fs.writeFile(temporaryPath, content, "utf8");
    if (original) {
      await fs.chmod(temporaryPath, original.mode & 0o7777);
      await fs.chown(temporaryPath, original.uid, original.gid).catch((error: NodeJS.ErrnoException) => {
        // without root only the own files can be given away; the file then belongs to the updater, as before
        if (error.code !== "EPERM") throw error;
      });
    }
    await fs.rename(temporaryPath, this.path);
  }

  private async readContent(): Promise<string | undefined> {
    try {
      return await fs.readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}
