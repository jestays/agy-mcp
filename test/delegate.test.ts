import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Delegator } from "../src/delegate.js";

const BWRAP = "/usr/bin/bwrap";
const hasBwrap = existsSync(BWRAP) && spawnSync(BWRAP, ["--ro-bind", "/", "/", "true"]).status === 0;

let root: string;
let home: string;
let repo: string;
let cfg: Config;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
}

function writeFakeAgy(body: string): void {
  const agy = join(home, ".local", "bin", "agy");
  writeFileSync(agy, `#!/bin/sh\nprintf '%s\\0' "$@" > "$HOME/.gemini/antigravity-cli/args.bin"\n${body}\n`);
  chmodSync(agy, 0o755);
}

function taskGemini(taskId: string): string {
  return join(cfg.stateDir, "homes", taskId, "gemini");
}

function lastArgs(taskId: string): string[] {
  return readFileSync(join(taskGemini(taskId), "antigravity-cli", "args.bin"), "utf8").split("\0").slice(0, -1);
}

const OK_JSON =
  '{"conversation_id":"conv-1","status":"SUCCESS","response":"","num_turns":2,"denied_actions":[{"action":"command","display_name":"Bash"}]}';

function fakeProxy() {
  const socketPath = join(root, "fake-bus");
  writeFileSync(socketPath, "");
  let stopped = 0;
  return {
    start: async () => ({ socketPath, stop: async () => void stopped++ }),
    stopped: () => stopped,
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agy-mcp-delegate-")));
  home = join(root, "home");
  for (const dir of [".gemini/antigravity-cli", ".config/antigravity", ".local/bin"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  repo = join(root, "allowed", "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  cfg = {
    homeDir: home,
    agyPath: join(home, ".local", "bin", "agy"),
    bwrapPath: BWRAP,
    dbusProxyPath: "/usr/bin/xdg-dbus-proxy",
    dbusProxyPatched: false,
    busAddress: "unix:path=/nonexistent",
    stateDir: join(home, ".local", "state", "agy-mcp"),
    allowedRoots: [join(root, "allowed")],
    timeoutSec: 60,
    maxDiffChars: 10_000,
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(!hasBwrap)("Delegator with a fake agy in the real sandbox", () => {
  it("runs a task in a fresh worktree, without the permission bypass, and returns the diff", async () => {
    writeFakeAgy(`echo "edited" >> README.md\necho '${OK_JSON}'`);
    const proxy = fakeProxy();
    const delegator = new Delegator(cfg, { startDbusProxy: proxy.start });

    const outcome = await delegator.startTask({ repo, task: "Add a line to README" });

    expect(outcome.task.branch).toBe(`agy/${outcome.task.id}`);
    expect(outcome.task.worktreePath).toBe(join(cfg.stateDir, "worktrees", outcome.task.id));
    expect(outcome.task.conversationId).toBe("conv-1");
    expect(outcome.agy?.deniedActions).toEqual([{ action: "command", displayName: "Bash" }]);
    expect(outcome.changes.files).toEqual([{ status: "M", path: "README.md" }]);
    expect(outcome.changes.diff).toContain("+edited");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("base\n");

    const args = lastArgs(outcome.task.id);
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.slice(0, 2)).toEqual(["--mode", "accept-edits"]);
    expect(args.join("\n")).toContain("Add a line to README");
    expect(proxy.stopped()).toBe(1);
  });

  it("continues the same conversation in the same worktree on follow-up", async () => {
    writeFakeAgy(`echo "edited" >> README.md\necho '${OK_JSON}'`);
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });
    const first = await delegator.startTask({ repo, task: "first" });

    const second = await delegator.followUp({ taskId: first.task.id, message: "also this" });

    const args = lastArgs(first.task.id);
    expect(args).toEqual(expect.arrayContaining(["--conversation", "conv-1"]));
    expect(args.join("\n")).toContain("Follow-up from the reviewer:\nalso this");
    expect(second.changes.diff).toMatch(/\+edited\n\+edited/);
  });

  it("runs the model variant for the requested effort instead of passing a conflicting --effort", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const delegator = new Delegator({ ...cfg, defaultModel: "gemini-4-neon-medium" }, { startDbusProxy: fakeProxy().start });

    const first = await delegator.startTask({ repo, task: "first", effort: "high" });

    expect(lastArgs(first.task.id)).toEqual(expect.arrayContaining(["--model", "gemini-4-neon-high"]));
    expect(lastArgs(first.task.id)).not.toContain("--effort");
    expect(first.task.model).toBe("gemini-4-neon-high");

    const second = await delegator.followUp({ taskId: first.task.id, message: "again", effort: "low" });

    expect(lastArgs(first.task.id)).toEqual(expect.arrayContaining(["--model", "gemini-4-neon-low"]));
    expect(lastArgs(first.task.id)).not.toContain("--effort");
    expect(second.task.model).toBe("gemini-4-neon-low");
  });

  it("passes --effort for a model id without a level, and keeps a per-call model's level over AGY_MCP_EFFORT", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const delegator = new Delegator({ ...cfg, defaultEffort: "low" }, { startDbusProxy: fakeProxy().start });

    const plain = await delegator.startTask({ repo, task: "plain", model: "gemini-4-neon", effort: "high" });
    expect(lastArgs(plain.task.id)).toEqual(expect.arrayContaining(["--model", "gemini-4-neon", "--effort", "high"]));

    const leveled = await delegator.startTask({ repo, task: "leveled", model: "gemini-4-neon-high" });
    expect(lastArgs(leveled.task.id)).toEqual(expect.arrayContaining(["--model", "gemini-4-neon-high"]));
    expect(lastArgs(leveled.task.id)).not.toContain("--effort");
  });

  it("keeps the saved conversation when a later run fails with an empty conversation id", async () => {
    writeFakeAgy(
      [
        'n=$(cat "$HOME/.gemini/antigravity-cli/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$HOME/.gemini/antigravity-cli/n"',
        `if [ "$n" = 2 ]; then echo '{"conversation_id":"","status":"ERROR","response":"","error":"boom"}'; else echo '${OK_JSON}'; fi`,
      ].join("\n"),
    );
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });
    const first = await delegator.startTask({ repo, task: "x" });

    const failed = await delegator.followUp({ taskId: first.task.id, message: "y" });
    const third = await delegator.followUp({ taskId: first.task.id, message: "z" });

    expect(failed.agy?.status).toBe("ERROR");
    expect(failed.task.conversationId).toBe("conv-1");
    expect(lastArgs(first.task.id)).toEqual(expect.arrayContaining(["--conversation", "conv-1"]));
    expect(third.task.conversationId).toBe("conv-1");
  });

  it("still returns the diff when agy prints no JSON result", async () => {
    writeFakeAgy(`echo "edited" >> README.md\necho "Error: Please sign in"\nexit 1`);
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });

    const outcome = await delegator.startTask({ repo, task: "x" });

    expect(outcome.agy).toBeUndefined();
    expect(outcome.error).toMatch(/Please sign in/);
    expect(outcome.error).toMatch(/exit code 1/);
    expect(outcome.changes.files).toEqual([{ status: "M", path: "README.md" }]);
  });

  it("rolls back everything when the start fails before agy runs", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const delegator = new Delegator(cfg, {
      startDbusProxy: async () => {
        throw new Error("xdg-dbus-proxy failed to start: bus gone");
      },
    });

    await expect(delegator.startTask({ repo, task: "x" })).rejects.toThrow(/bus gone/);

    for (const dir of ["worktrees", "homes", "tasks"]) {
      const path = join(cfg.stateDir, dir);
      expect(existsSync(path) ? readdirSync(path) : []).toEqual([]);
    }
    expect(git(repo, "branch", "--format=%(refname:short)").trim()).toBe("main");
  });

  it("keeps the worktree and names the task when a failure happens after agy ran", async () => {
    writeFakeAgy(`mkdir locked && chmod 000 locked\necho '${OK_JSON}'`);
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });

    const error = await delegator.startTask({ repo, task: "x" }).catch((err: Error) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    const id = /task (\d{8}-\d{6}-[0-9a-f]{6})/.exec(message)?.[1] as string;
    expect(id).toBeTruthy();
    const worktree = join(cfg.stateDir, "worktrees", id);
    expect(message).toContain(worktree);
    expect(existsSync(worktree)).toBe(true);
    chmodSync(join(worktree, "locked"), 0o755);
  });

  it("leaves nothing behind when shutdown arrives while the worktree is being created", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    git(repo, "config", "filter.slow.smudge", "sleep 2; cat");
    git(repo, "config", "filter.slow.clean", "cat");
    writeFileSync(join(repo, ".gitattributes"), "* filter=slow\n");
    git(repo, "add", ".gitattributes");
    git(repo, "commit", "-qm", "slow");
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });
    const pending = delegator.startTask({ repo, task: "x" }).catch((err: Error) => err);
    await new Promise((resolve) => setTimeout(resolve, 500));

    await delegator.shutdown();

    for (const dir of ["worktrees", "homes", "tasks"]) {
      const path = join(cfg.stateDir, dir);
      expect(existsSync(path) ? readdirSync(path) : []).toEqual([]);
    }
    expect(git(repo, "branch", "--format=%(refname:short)").trim()).toBe("main");
    expect(await pending).toBeInstanceOf(Error);
  }, 20_000);

  it("stops running agy processes on shutdown and refuses new tasks afterwards", async () => {
    writeFakeAgy("sleep 30");
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });
    const started = Date.now();
    const pending = delegator.startTask({ repo, task: "x" });
    await new Promise((resolve) => setTimeout(resolve, 700));

    await delegator.shutdown();
    const outcome = await pending;

    expect(outcome.error).toMatch(/shutting down/);
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect(delegator.startTask({ repo, task: "y" })).rejects.toThrow(/shutting down/);
  });

  it("removes the worktree and record on cleanup, keeping the branch unless asked", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });
    const keep = await delegator.startTask({ repo, task: "x" });
    const drop = await delegator.startTask({ repo, task: "y" });

    await delegator.cleanup({ taskId: keep.task.id, deleteBranch: false });
    await delegator.cleanup({ taskId: drop.task.id, deleteBranch: true });

    expect(existsSync(keep.task.worktreePath)).toBe(false);
    expect(existsSync(drop.task.worktreePath)).toBe(false);
    expect(existsSync(join(cfg.stateDir, "homes", keep.task.id))).toBe(false);
    expect(existsSync(join(cfg.stateDir, "homes", drop.task.id))).toBe(false);
    await expect(delegator.followUp({ taskId: keep.task.id, message: "z" })).rejects.toThrow(/Unknown task/);
    const branches = git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean).sort();
    expect(branches).toEqual([keep.task.branch, "main"]);
  });
});

describe.skipIf(!hasBwrap)("Delegator agy home isolation", () => {
  it("gives agy its own home per task, never the user's agy state, with its permission config read-only", async () => {
    const userAgy = join(home, ".gemini", "antigravity");
    mkdirSync(join(userAgy, "bin"), { recursive: true });
    writeFileSync(join(userAgy, "mcp_config.json"), "{}");
    writeFileSync(join(userAgy, "bin", "agentapi"), "shim");
    writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "user");
    writeFakeAgy(
      [
        'try() { if eval "$2" 2>/dev/null; then echo "$1=yes"; else echo "$1=no"; fi; }',
        "{",
        `try read_user_mcp 'cat "$HOME/.gemini/antigravity/mcp_config.json"'`,
        `try write_user_shim 'echo pwn >> "$HOME/.gemini/antigravity/bin/agentapi"'`,
        `try write_settings 'echo pwn > "$HOME/.gemini/antigravity-cli/settings.json"'`,
        `try write_config 'echo pwn > "$HOME/.gemini/config/config.json"'`,
        `try write_mcp 'echo pwn > "$HOME/.gemini/config/mcp_config.json"'`,
        `try write_hooks 'echo pwn > "$HOME/.gemini/config/hooks.json"'`,
        `try add_plugin 'mkdir "$HOME/.gemini/config/plugins/evil"'`,
        `try add_sidecar 'mkdir "$HOME/.gemini/config/sidecars/evil"'`,
        `try write_projects 'mkdir -p "$HOME/.gemini/config/projects" && echo p > "$HOME/.gemini/config/projects/p.json"'`,
        `try write_state 'echo s > "$HOME/.gemini/antigravity-cli/conv.db"'`,
        `try rename_config 'mv "$HOME/.gemini/config" "$HOME/.gemini/config.old"'`,
        `try rename_cli 'mv "$HOME/.gemini/antigravity-cli" "$HOME/.gemini/cli.old"'`,
        `try rename_hooks 'mv "$HOME/.gemini/config/hooks.json" "$HOME/.gemini/config/hooks.old"'`,
        `} > "$HOME/.gemini/antigravity-cli/probe.txt"`,
        `echo '${OK_JSON}'`,
      ].join("\n"),
    );
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });

    const first = await delegator.startTask({ repo, task: "x" });
    const second = await delegator.startTask({ repo, task: "y" });

    const probe = readFileSync(join(taskGemini(first.task.id), "antigravity-cli", "probe.txt"), "utf8");
    expect(Object.fromEntries(probe.trim().split("\n").map((l) => l.split("=")))).toEqual({
      read_user_mcp: "no",
      write_user_shim: "no",
      write_settings: "no",
      write_config: "no",
      write_mcp: "no",
      write_hooks: "no",
      add_plugin: "no",
      add_sidecar: "no",
      write_projects: "yes",
      write_state: "yes",
      rename_config: "no",
      rename_cli: "no",
      rename_hooks: "no",
    });
    expect(readFileSync(join(userAgy, "mcp_config.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(userAgy, "bin", "agentapi"), "utf8")).toBe("shim");
    expect(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")).toBe("user");
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "conv.db"))).toBe(false);
    expect(taskGemini(first.task.id)).not.toBe(taskGemini(second.task.id));
    expect(existsSync(join(taskGemini(second.task.id), "antigravity-cli", "conv.db"))).toBe(true);
  });
});

describe.skipIf(!hasBwrap)("Delegator xdg-dbus-proxy version warning", () => {
  function proxyReporting(version: string): string {
    const path = join(root, `proxy-${version}`);
    writeFileSync(path, `#!/bin/sh\necho "xdg-dbus-proxy ${version}"\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("warns in every result when the proxy is older than 0.1.9, unless declared patched", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const old = proxyReporting("0.1.7");

    const warned = await new Delegator({ ...cfg, dbusProxyPath: old }, { startDbusProxy: fakeProxy().start }).startTask({
      repo,
      task: "x",
    });
    const current = await new Delegator(
      { ...cfg, dbusProxyPath: proxyReporting("0.1.9") },
      { startDbusProxy: fakeProxy().start },
    ).startTask({ repo, task: "x" });
    const declared = await new Delegator(
      { ...cfg, dbusProxyPath: old, dbusProxyPatched: true },
      { startDbusProxy: fakeProxy().start },
    ).startTask({ repo, task: "x" });

    expect(warned.warnings).toEqual([expect.stringMatching(/0\.1\.7.*CVE-2026-93676.*CVE-2026-94422.*AGY_MCP_DBUS_PROXY_PATCHED/s)]);
    expect(current.warnings).toEqual([]);
    expect(declared.warnings).toEqual([]);
  });
});

describe("Delegator guards", () => {
  it("rejects an invalid model, a missing bus or a missing proxy without leaving a worktree behind", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const worktrees = join(cfg.stateDir, "worktrees");
    const cases: [Partial<Config>, Record<string, string>, RegExp][] = [
      [{}, { model: "--bad" }, /model/],
      [{ busAddress: "" }, {}, /DBUS_SESSION_BUS_ADDRESS/],
      [{ busAddress: "unix:abstract=/tmp/dbus-x,guid=1" }, {}, /unix:path/],
      [{ busAddress: "unix:path=/run/user/1/bus;unix:abstract=/tmp/dbus-x" }, {}, /unix:path/],
      [{ busAddress: "tcp:host=127.0.0.1,port=5555" }, {}, /unix:path/],
      [{ dbusProxyPath: "/nonexistent/xdg-dbus-proxy" }, {}, /xdg-dbus-proxy/],
    ];
    for (const [override, extra, error] of cases) {
      const delegator = new Delegator({ ...cfg, ...override }, { startDbusProxy: fakeProxy().start });
      await expect(delegator.startTask({ repo, task: "x", ...extra })).rejects.toThrow(error);
      expect(existsSync(worktrees) ? readdirSync(worktrees) : []).toEqual([]);
    }
    expect(git(repo, "branch", "--format=%(refname:short)").trim()).toBe("main");
  });

  it("refuses a repository outside the allowed roots before creating anything", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    git(outside, "init", "-q");
    const delegator = new Delegator(cfg, { startDbusProxy: fakeProxy().start });

    await expect(delegator.startTask({ repo: outside, task: "x" })).rejects.toThrow(/outside the allowed roots/);
    expect(existsSync(join(cfg.stateDir, "worktrees"))).toBe(false);
  });

  it("refuses to run when the sandbox is unavailable, before creating a worktree", async () => {
    writeFakeAgy(`echo '${OK_JSON}'`);
    const delegator = new Delegator({ ...cfg, bwrapPath: "/nonexistent/bwrap" }, { startDbusProxy: fakeProxy().start });

    await expect(delegator.startTask({ repo, task: "x" })).rejects.toThrow(/bubblewrap/);
    const worktrees = join(cfg.stateDir, "worktrees");
    expect(existsSync(worktrees) ? readdirSync(worktrees) : []).toEqual([]);
  });
});
