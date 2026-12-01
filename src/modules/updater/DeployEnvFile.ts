import fs from "node:fs/promises";
import { RELEASE_TAG_PATTERN } from "@/modules/admin/DeploymentService";

export const API_TAG_KEY = "API_IMAGE_TAG";

const API_TAG_LINE = new RegExp(`^\\s*${API_TAG_KEY}\\s*=(.*)$`);

/**
 * The file deploy.env next to docker-compose.yml. It holds the version of the api (API_IMAGE_TAG, written by the
 * updater) and the version of the updater itself (UPDATER_IMAGE_TAG, only changed by hand). Only the api line is
 * ever changed here, every other line is kept as it is.
 */
export class DeployEnvFile {
  constructor(public readonly path: string) {}

  async readApiTag(): Promise<string | undefined> {
    const content = await this.readContent();
    if (content === undefined) return undefined;

    for (const line of content.split("\n")) {
      const match = API_TAG_LINE.exec(line);
      if (match) return match[1].trim().replace(/^["']|["']$/g, "") || undefined;
    }
    return undefined;
  }

  /** the api line exactly as it is in the file (e.g. API_IMAGE_TAG="latest"), so a rollback can put it back */
  async readApiLine(): Promise<string | undefined> {
    const content = await this.readContent();
    return content?.split("\n").find((line) => API_TAG_LINE.test(line));
  }

  /** Replaces (or adds) the api tag. Only released versions are written. */
  async writeApiTag(tag: string): Promise<void> {
    if (!RELEASE_TAG_PATTERN.test(tag)) throw new Error(`Refusing to write the invalid tag ${JSON.stringify(tag)}`);
    await this.replaceApiLine(`${API_TAG_KEY}=${tag}`);
  }

  /**
   * Puts back an api line read by readApiLine before, whatever tag it holds (a tag written by hand, e.g. "latest").
   * Without a line, the api line is removed, as it was missing before.
   */
  async restoreApiLine(line: string | undefined): Promise<void> {
    if (line !== undefined && (line.includes("\n") || line.includes("\r") || !API_TAG_LINE.test(line))) {
      throw new Error(`Refusing to restore ${JSON.stringify(line)}, it is no single ${API_TAG_KEY} line`);
    }
    await this.replaceApiLine(line);
  }

  private async replaceApiLine(newLine: string | undefined): Promise<void> {
    const lines = (await this.readContent())?.replace(/\n$/, "").split("\n") ?? [];
    const index = lines.findIndex((line) => API_TAG_LINE.test(line));
    if (newLine === undefined) {
      if (index !== -1) lines.splice(index, 1);
    } else if (index === -1) lines.push(newLine);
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
