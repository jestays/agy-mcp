import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface TaskRecord {
  id: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  conversationId?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
}

const TASK_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

export class TaskStore {
  constructor(readonly stateDir: string) {}

  newId(now: Date = new Date()): string {
    const iso = now.toISOString();
    const stamp = `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`;
    return `${stamp}-${randomBytes(3).toString("hex")}`;
  }

  worktreePathFor(id: string): string {
    this.assertId(id);
    return join(this.stateDir, "worktrees", id);
  }

  agyHomeFor(id: string): string {
    this.assertId(id);
    return join(this.stateDir, "homes", id);
  }

  async save(record: TaskRecord): Promise<void> {
    const file = this.fileFor(record.id);
    await mkdir(join(this.stateDir, "tasks"), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  }

  async load(id: string): Promise<TaskRecord> {
    const file = this.fileFor(id);
    try {
      return JSON.parse(await readFile(file, "utf8")) as TaskRecord;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Unknown task "${id}".`);
      throw err;
    }
  }

  async remove(id: string): Promise<void> {
    await rm(this.fileFor(id), { force: true });
  }

  private assertId(id: string): void {
    if (!TASK_ID.test(id)) throw new Error(`Invalid task id "${id}".`);
  }

  private fileFor(id: string): string {
    this.assertId(id);
    return join(this.stateDir, "tasks", `${id}.json`);
  }
}
