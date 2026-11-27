import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import {
  buildAgyArgs,
  buildBrief,
  modelEffort,
  parseEnvelope,
  selectModel,
  validateAgyOptions,
  type AgyResult,
  type Effort,
} from "./agy.js";
import type { Config } from "./config.js";
import { proxyVersionWarning, startDbusProxy, type DbusProxy, type DbusProxyOptions } from "./dbus-proxy.js";
import { runProcess, type ProcessResult } from "./process.js";
import { assertBwrapUsable, bwrapArgs, hostRootLayout, type SandboxSpec } from "./sandbox.js";
import { TaskStore, type TaskRecord } from "./tasks.js";
import {
  assertGitSupported,
  collectChanges,
  createWorktree,
  removeWorktree,
  resolveRepo,
  type Changes,
} from "./workspace.js";

const RESOLVER_DIR = "/run/systemd/resolve";

export interface StartTaskInput {
  repo: string;
  task: string;
  base?: string;
  model?: string;
  effort?: Effort;
}

export interface FollowUpInput {
  taskId: string;
  message: string;
  model?: string;
  effort?: Effort;
}

export interface CleanupInput {
  taskId: string;
  deleteBranch: boolean;
}

export interface TaskOutcome {
  task: TaskRecord;
  agy?: AgyResult;
  error?: string;
  stderrTail: string;
  warnings: string[];
  changes: Changes;
}

export interface DelegatorDeps {
  startDbusProxy: (opts: DbusProxyOptions) => Promise<DbusProxy>;
}

interface AgyHome {
  base: string;
  gemini: string;
  seed: string;
}

interface SeedEntry {
  name: string;
  target: string[];
  content?: string;
}

const PINNED_DIRS = ["config", "antigravity-cli"];

const DEFAULT_AGY_CONFIG =`${JSON.stringify({ plugins: { swarm: { enabled: true } } }, null, 2)}\n`;

const SEEDS: SeedEntry[] = [
  { name: "config.json", target: ["config", "config.json"], content: DEFAULT_AGY_CONFIG },
  { name: "mcp_config.json", target: ["config", "mcp_config.json"], content: "" },
  { name: "hooks.json", target: ["config", "hooks.json"], content: "{}\n" },
  { name: "plugins", target: ["config", "plugins"] },
  { name: "sidecars", target: ["config", "sidecars"] },
  { name: "settings.json", target: ["antigravity-cli", "settings.json"], content: "{}\n" },
];

const SHUTTING_DOWN = "agy-mcp is shutting down; the agy run was stopped.";

export class RunError extends Error {
  constructor(
    message: string,
    readonly agyStarted: boolean,
  ) {
    super(message);
    this.name = "RunError";
  }
}

async function removeIfSymlink(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export class Delegator {
  private readonly store: TaskStore;
  private readonly running = new Set<string>();
  private readonly deps: DelegatorDeps;
  private readonly controllers = new Set<AbortController>();
  private readonly activeRuns = new Set<Promise<unknown>>();
  private sandboxChecked = false;
  private closing = false;
  private warnings?: string[];

  constructor(
    private readonly cfg: Config,
    deps: Partial<DelegatorDeps> = {},
  ) {
    this.store = new TaskStore(cfg.stateDir);
    this.deps = { startDbusProxy, ...deps };
  }

  startTask(input: StartTaskInput): Promise<TaskOutcome> {
    return this.track(this.doStartTask(input));
  }

  followUp(input: FollowUpInput): Promise<TaskOutcome> {
    return this.track(this.doFollowUp(input));
  }

  cleanup(input: CleanupInput): Promise<void> {
    return this.track(this.doCleanup(input));
  }

  private track<T>(pending: Promise<T>): Promise<T> {
    this.activeRuns.add(pending);
    pending.finally(() => this.activeRuns.delete(pending)).catch(() => undefined);
    return pending;
  }

  private async doStartTask(input: StartTaskInput): Promise<TaskOutcome> {
    const repoRoot = await resolveRepo(input.repo, this.cfg.allowedRoots);
    const { model, effort } = this.selectModel(input, this.cfg.defaultModel);
    await this.preflight({ model, effort });
    const id = this.store.newId();
    const worktreePath = this.store.worktreePathFor(id);
    const branch = `agy/${id}`;
    const baseCommit = await createWorktree({ repoRoot, worktreePath, branch, base: input.base ?? "HEAD" });
    const now = new Date().toISOString();
    const record: TaskRecord = { id, repoRoot, worktreePath, branch, baseCommit, model, createdAt: now, updatedAt: now };
    try {
      await this.store.save(record);
      if (this.closing) throw new Error(SHUTTING_DOWN);
      return await this.run(record, buildBrief(input.task, worktreePath, "task"), effort);
    } catch (err) {
      if (err instanceof RunError && err.agyStarted) throw err;
      throw await this.rollBack(record, err as Error);
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.activeRuns]);
  }

  private async rollBack(record: TaskRecord, cause: Error): Promise<Error> {
    const problems: string[] = [];
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (err) {
        problems.push((err as Error).message);
      }
    };
    await attempt(() =>
      removeWorktree({
        repoRoot: record.repoRoot,
        worktreePath: record.worktreePath,
        branch: record.branch,
        deleteBranch: true,
      }),
    );
    await attempt(() => rm(this.agyHome(record.id).base, { recursive: true, force: true }));
    await attempt(() => this.store.remove(record.id));
    if (problems.length === 0) return cause;
    return new Error(
      `${cause.message} (rolling back task ${record.id} also failed: ${problems.join("; ")}; remove ${record.worktreePath} and branch ${record.branch} by hand)`,
    );
  }

  private async doFollowUp(input: FollowUpInput): Promise<TaskOutcome> {
    const record = await this.store.load(input.taskId);
    const { model, effort } = this.selectModel(input, record.model);
    await this.preflight({ model, effort });
    return this.run({ ...record, model }, buildBrief(input.message, record.worktreePath, "follow_up"), effort);
  }

  private selectModel(input: { model?: string; effort?: Effort }, fallbackModel: string | undefined) {
    const effort = input.effort ?? (modelEffort(input.model) ? undefined : this.cfg.defaultEffort);
    return selectModel(input.model ?? fallbackModel, effort);
  }

  private async doCleanup(input: CleanupInput): Promise<void> {
    const record = await this.store.load(input.taskId);
    if (this.running.has(record.id)) throw new Error(`Task ${record.id} is still running.`);
    await removeWorktree({
      repoRoot: record.repoRoot,
      worktreePath: record.worktreePath,
      branch: record.branch,
      deleteBranch: input.deleteBranch,
    });
    await rm(this.agyHome(record.id).base, { recursive: true, force: true });
    await this.store.remove(record.id);
  }

  private async preflight(opts: { model?: string; effort?: string }): Promise<void> {
    if (this.closing) throw new Error(SHUTTING_DOWN);
    validateAgyOptions(opts);
    if (!this.sandboxChecked) {
      assertBwrapUsable(this.cfg.bwrapPath);
      await assertGitSupported();
      this.sandboxChecked = true;
    }
    if (!this.cfg.busAddress) {
      throw new Error(
        "DBUS_SESSION_BUS_ADDRESS is not set and no session bus socket was found. agy reads its sign-in from the Secret Service keyring.",
      );
    }
    if (!this.cfg.busAddress.split(";").every((entry) => entry.startsWith("unix:path="))) {
      throw new Error(
        `The session bus address ${this.cfg.busAddress} is not a unix:path socket. Abstract and TCP buses are reachable from the sandbox's shared network namespace and would bypass the D-Bus filter, so agy-mcp refuses to run.`,
      );
    }
    if (!existsSync(this.cfg.dbusProxyPath)) {
      throw new Error(`xdg-dbus-proxy was not found at ${this.cfg.dbusProxyPath}. agy-mcp refuses to run agy without it.`);
    }
    if (this.warnings === undefined) {
      const proxyWarning = this.cfg.dbusProxyPatched ? undefined : await proxyVersionWarning(this.cfg.dbusProxyPath);
      this.warnings = proxyWarning ? [proxyWarning] : [];
      for (const warning of this.warnings) console.error(`[agy-mcp] warning: ${warning}`);
    }
    await realpath(this.cfg.agyPath);
  }

  private agyHome(id: string): AgyHome {
    const base = this.store.agyHomeFor(id);
    return { base, gemini: join(base, "gemini"), seed: join(base, "seed") };
  }

  private async prepareAgyHome(id: string): Promise<AgyHome> {
    const home = this.agyHome(id);
    await mkdir(home.gemini, { recursive: true, mode: 0o700 });
    for (const dir of PINNED_DIRS) {
      await removeIfSymlink(join(home.gemini, dir));
      await mkdir(join(home.gemini, dir), { recursive: true, mode: 0o700 });
    }
    await mkdir(home.seed, { recursive: true, mode: 0o700 });
    for (const seed of SEEDS) {
      await removeIfSymlink(join(home.gemini, ...seed.target));
      const source = join(home.seed, seed.name);
      if (seed.content === undefined) await mkdir(source, { recursive: true, mode: 0o700 });
      else if (!existsSync(source)) await writeFile(source, seed.content, { mode: 0o600 });
    }
    return home;
  }

  private sandboxSpec(record: TaskRecord, agyPath: string, dbusSocket: string, agyHome: AgyHome): SandboxSpec {
    const gemini = join(this.cfg.homeDir, ".gemini");
    return {
      homeDir: this.cfg.homeDir,
      agyPath,
      workspace: record.worktreePath,
      mounts: [
        { source: agyHome.gemini, target: gemini, readOnly: false },
        ...PINNED_DIRS.map((dir) => ({ source: join(agyHome.gemini, dir), target: join(gemini, dir), readOnly: false })),
        ...SEEDS.map((seed) => ({
          source: join(agyHome.seed, seed.name),
          target: join(gemini, ...seed.target),
          readOnly: true,
        })),
      ],
      rootLayout: hostRootLayout(),
      env: { LANG: process.env.LANG || "C.UTF-8", USER: userInfo().username, TERM: "dumb" },
      dbusSocket,
      resolverDir: existsSync(RESOLVER_DIR) ? RESOLVER_DIR : undefined,
    };
  }

  private async run(record: TaskRecord, prompt: string, effort?: Effort): Promise<TaskOutcome> {
    if (this.running.has(record.id)) throw new RunError(`Task ${record.id} is already running.`, false);
    this.running.add(record.id);
    const controller = new AbortController();
    this.controllers.add(controller);
    let started = false;
    try {
      const agyPath = await realpath(this.cfg.agyPath);
      const args = buildAgyArgs({
        prompt,
        workspace: record.worktreePath,
        timeoutSec: this.cfg.timeoutSec,
        model: record.model,
        effort,
        conversationId: record.conversationId,
      });
      const agyHome = await this.prepareAgyHome(record.id);
      if (this.closing) throw new Error(SHUTTING_DOWN);
      const proxy = await this.deps.startDbusProxy({
        proxyPath: this.cfg.dbusProxyPath,
        busAddress: this.cfg.busAddress,
      });
      let result: ProcessResult;
      try {
        result = await runProcess(
          this.cfg.bwrapPath,
          bwrapArgs(this.sandboxSpec(record, agyPath, proxy.socketPath, agyHome), [agyPath, ...args]),
          { timeoutMs: (this.cfg.timeoutSec + 60) * 1000, signal: controller.signal },
        );
        started = true;
      } finally {
        await proxy.stop();
      }

      let agy: AgyResult | undefined;
      let error: string | undefined;
      try {
        agy = parseEnvelope(result.stdout);
      } catch (err) {
        const exit = result.timedOut ? "timed out" : `exit code ${result.exitCode ?? result.signal}`;
        error = result.cancelled ? SHUTTING_DOWN : `${(err as Error).message} (${exit})`;
      }

      const updated: TaskRecord = {
        ...record,
        conversationId: agy?.conversationId ?? record.conversationId,
        updatedAt: new Date().toISOString(),
      };
      await this.store.save(updated);
      const changes = await collectChanges(updated.worktreePath, updated.baseCommit, this.cfg.maxDiffChars);
      return {
        task: updated,
        agy,
        error,
        stderrTail: result.stderr.slice(-4000),
        warnings: [...(this.warnings ?? [])],
        changes,
      };
    } catch (err) {
      const message = (err as Error).message;
      if (!started) throw new RunError(message, false);
      throw new RunError(
        `agy ran for task ${record.id}, but finishing the run failed: ${message}. The worktree is kept at ${record.worktreePath}; inspect it, then call agy_cleanup.`,
        true,
      );
    } finally {
      this.controllers.delete(controller);
      this.running.delete(record.id);
    }
  }
}
