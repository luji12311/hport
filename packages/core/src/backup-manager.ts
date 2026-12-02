import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalize, sha256 } from "@harnessbridge/protocol";
import type { BackupRecord, CoreStore } from "./types.js";

export class BackupManager {
  private readonly contents = new Map<string, unknown>();

  constructor(private readonly store: CoreStore, private readonly root?: string) {}

  async create(input: { operationId: string; kind: BackupRecord["kind"]; data: unknown; path?: string; metadata?: Record<string, unknown> }): Promise<BackupRecord> {
    const id = randomUUID();
    const bytes = Buffer.from(canonicalize(input.data), "utf8");
    let path = input.path;
    if (!path && this.root) {
      await mkdir(this.root, { recursive: true });
      path = join(this.root, `${id}.json`);
      const temporary = `${path}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, bytes, { flag: "wx" });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    const backup: BackupRecord = {
      id,
      operationId: input.operationId,
      kind: input.kind,
      path,
      size: bytes.byteLength,
      sha256: sha256(bytes),
      createdAt: new Date().toISOString(),
      metadata: input.metadata,
    };
    this.contents.set(id, structuredClone(input.data));
    await this.store.saveBackup(backup);
    return backup;
  }

  get(id: string): Promise<BackupRecord | undefined> {
    return this.store.getBackup(id);
  }

  list(filter: { operationId?: string; limit?: number } = {}): Promise<BackupRecord[]> {
    return this.store.listBackups(filter);
  }

  async read(id: string): Promise<unknown> {
    const backup = await this.store.getBackup(id);
    if (!backup) throw new Error(`backup ${id} was not found`);
    if (!backup.path) {
      const value = this.contents.get(id);
      if (value === undefined) throw new Error(`backup content ${id} was not found`);
      return structuredClone(value);
    }
    const bytes = await readFile(backup.path);
    if (bytes.byteLength !== backup.size || sha256(bytes) !== backup.sha256) {
      throw new Error(`backup ${id} failed integrity verification`);
    }
    return JSON.parse(bytes.toString("utf8")) as unknown;
  }

  async delete(id: string): Promise<void> {
    this.contents.delete(id);
    const backup = await this.store.getBackup(id);
    if (backup?.path) await rm(backup.path, { force: true });
    await this.store.deleteBackup(id);
  }
}
