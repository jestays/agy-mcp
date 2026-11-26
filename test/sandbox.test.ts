import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bwrapArgs, DBUS_SOCKET_IN_SANDBOX, hostRootLayout, type SandboxSpec } from "../src/sandbox.js";

const BWRAP = "/usr/bin/bwrap";
const hasBwrap = existsSync(BWRAP) && spawnSync(BWRAP, ["--ro-bind", "/", "/", "true"]).status === 0;

function spec(overrides: Partial<SandboxSpec> = {}): SandboxSpec {
  return {
    homeDir: "/home/u",
    agyPath: "/home/u/.local/bin/agy",
    workspace: "/home/u/.local/state/agy-mcp/worktrees/t1",
    mounts: [
      { source: "/state/homes/t1/gemini", target: "/home/u/.gemini", readOnly: false },
      { source: "/state/homes/t1/seed/config", target: "/home/u/.gemini/config", readOnly: true },
    ],
    rootLayout: [{ path: "/bin", linkTarget: "usr/bin" }],
    env: { LANG: "C.UTF-8" },
    ...overrides,
  };
}

function indexOfPair(args: string[], flag: string, value: string): number {
  return args.findIndex((a, i) => a === flag && args[i + 1] === value);
}

describe("bwrapArgs", () => {
  it("hides the host home behind a tmpfs before mounting anything under it", () => {
    const s = spec();
    const args = bwrapArgs(s, ["agy"]);
    const home = indexOfPair(args, "--tmpfs", s.homeDir);
    expect(home).toBeGreaterThan(-1);
    for (const path of [s.agyPath, s.workspace]) {
      const mount = args.findIndex((a, i) => a.includes("bind") && args[i + 1] === path);
      expect(mount).toBeGreaterThan(home);
    }
    for (const m of s.mounts) {
      const mount = args.findIndex((a, i) => a.includes("bind") && args[i + 1] === m.source);
      expect(mount).toBeGreaterThan(home);
    }
  });

  it("clears the environment and sets only the given variables plus HOME and PATH", () => {
    const args = bwrapArgs(spec(), ["agy"]);
    expect(args).toContain("--clearenv");
    const set = args.flatMap((a, i) => (a === "--setenv" ? [args[i + 1]] : []));
    expect(set.sort()).toEqual(["HOME", "LANG", "PATH"]);
  });

  it("mounts the workspace read-write and its .git file read-only after it", () => {
    const s = spec();
    const args = bwrapArgs(s, ["agy"]);
    const ws = indexOfPair(args, "--bind", s.workspace);
    const git = indexOfPair(args, "--ro-bind", join(s.workspace, ".git"));
    expect(ws).toBeGreaterThan(-1);
    expect(git).toBeGreaterThan(ws);
  });

  it("mounts each entry at its target, read-only ones after the writable tree they cover, and agy read-only", () => {
    const s = spec();
    const args = bwrapArgs(s, ["agy"]);
    const rw = indexOfPair(args, "--bind", "/state/homes/t1/gemini");
    const ro = indexOfPair(args, "--ro-bind", "/state/homes/t1/seed/config");
    expect(args[rw + 2]).toBe("/home/u/.gemini");
    expect(args[ro + 2]).toBe("/home/u/.gemini/config");
    expect(ro).toBeGreaterThan(rw);
    expect(args).not.toContain("--ro-bind-try");
    expect(indexOfPair(args, "--ro-bind", s.agyPath)).toBeGreaterThan(-1);
    expect(indexOfPair(args, "--bind", s.agyPath)).toBe(-1);
  });

  it("exposes D-Bus only through the proxy socket when one is given", () => {
    const without = bwrapArgs(spec(), ["agy"]);
    expect(without.join(" ")).not.toContain("DBUS_SESSION_BUS_ADDRESS");
    expect(without.join(" ")).not.toContain("/run/user");

    const withProxy = bwrapArgs(spec({ dbusSocket: "/tmp/p/bus" }), ["agy"]);
    expect(indexOfPair(withProxy, "--ro-bind", "/tmp/p/bus")).toBeGreaterThan(-1);
    expect(withProxy[indexOfPair(withProxy, "--ro-bind", "/tmp/p/bus") + 2]).toBe(DBUS_SOCKET_IN_SANDBOX);
    const env = withProxy.indexOf("DBUS_SESSION_BUS_ADDRESS");
    expect(withProxy[env + 1]).toBe(`unix:path=${DBUS_SOCKET_IN_SANDBOX}`);
  });

  it("isolates every namespace except the network and runs the command last", () => {
    const args = bwrapArgs(spec(), ["agy", "-p", "x"]);
    for (const flag of ["--unshare-all", "--share-net", "--die-with-parent", "--new-session"]) {
      expect(args).toContain(flag);
    }
    expect(args.slice(-4)).toEqual(["--", "agy", "-p", "x"]);
    expect(args[args.indexOf("--chdir") + 1]).toBe(spec().workspace);
  });

  it("recreates root symlinks and binds real root directories", () => {
    const args = bwrapArgs(
      spec({ rootLayout: [{ path: "/bin", linkTarget: "usr/bin" }, { path: "/lib64" }] }),
      ["agy"],
    );
    expect(indexOfPair(args, "--symlink", "usr/bin")).toBeGreaterThan(-1);
    expect(args[indexOfPair(args, "--symlink", "usr/bin") + 2]).toBe("/bin");
    expect(indexOfPair(args, "--ro-bind", "/lib64")).toBeGreaterThan(-1);
  });
});

describe("hostRootLayout", () => {
  it("describes /bin as a symlink or a directory, matching the host", () => {
    const bin = hostRootLayout().find((e) => e.path === "/bin");
    expect(bin).toBeDefined();
  });
});

describe.skipIf(!hasBwrap)("sandbox with real bwrap", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("lets the command write the workspace and its own agy home, and nothing else on the host", () => {
    root = mkdtempSync(join(tmpdir(), "agy-mcp-sandbox-"));
    const home = join(root, "home");
    const userAgy = join(home, ".gemini", "antigravity");
    const taskHome = join(home, ".local", "state", "agy-mcp", "homes", "t1");
    const gemini = join(taskHome, "gemini");
    const seedConfig = join(taskHome, "seed", "config");
    const seedSettings = join(taskHome, "seed", "settings.json");
    const workspace = join(home, ".local", "state", "agy-mcp", "worktrees", "t1");
    const agy = join(home, ".local", "bin", "agy");
    for (const dir of [userAgy, join(gemini, "antigravity-cli"), seedConfig, workspace, join(home, ".local", "bin"), join(home, ".ssh")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(home, ".ssh", "id_ed25519"), "SECRET");
    writeFileSync(join(userAgy, "mcp_config.json"), "{}");
    writeFileSync(seedSettings, "{}");
    writeFileSync(join(workspace, ".git"), "gitdir: /elsewhere");
    writeFileSync(
      agy,
      [
        "#!/bin/sh",
        'try() { if eval "$2" 2>/dev/null; then echo "$1=yes"; else echo "$1=no"; fi; }',
        `try read_ssh 'cat "$HOME/.ssh/id_ed25519"'`,
        `try read_user_agy 'cat "$HOME/.gemini/antigravity/mcp_config.json"'`,
        `try write_workspace 'echo hi > "${workspace}/out.txt"'`,
        `try write_state 'echo s > "$HOME/.gemini/antigravity-cli/conv.db"'`,
        `try write_settings 'echo pwn > "$HOME/.gemini/antigravity-cli/settings.json"'`,
        `try create_config 'echo pwn > "$HOME/.gemini/config/config.json"'`,
        `try write_git 'echo pwn > "${workspace}/.git"'`,
        `try write_agy 'echo pwn > "${agy}"'`,
        `try write_host_tmp 'echo pwn > "${root}/escape.txt"'`,
        "",
      ].join("\n"),
    );
    chmodSync(agy, 0o755);

    const args = bwrapArgs(
      {
        homeDir: home,
        agyPath: agy,
        workspace,
        mounts: [
          { source: gemini, target: join(home, ".gemini"), readOnly: false },
          { source: seedConfig, target: join(home, ".gemini", "config"), readOnly: true },
          { source: seedSettings, target: join(home, ".gemini", "antigravity-cli", "settings.json"), readOnly: true },
        ],
        rootLayout: hostRootLayout(),
        env: { LANG: "C.UTF-8" },
      },
      [agy],
    );
    const out = execFileSync(BWRAP, args, { encoding: "utf8" });
    const result = Object.fromEntries(out.trim().split("\n").map((l) => l.split("=")));

    expect(result).toMatchObject({
      read_ssh: "no",
      read_user_agy: "no",
      write_workspace: "yes",
      write_state: "yes",
      write_settings: "no",
      create_config: "no",
      write_git: "no",
      write_agy: "no",
    });
    expect(readFileSync(join(workspace, "out.txt"), "utf8")).toBe("hi\n");
    expect(readFileSync(join(gemini, "antigravity-cli", "conv.db"), "utf8")).toBe("s\n");
    expect(readFileSync(seedSettings, "utf8")).toBe("{}");
    expect(existsSync(join(seedConfig, "config.json"))).toBe(false);
    expect(readFileSync(join(workspace, ".git"), "utf8")).toBe("gitdir: /elsewhere");
    expect(existsSync(join(root, "escape.txt"))).toBe(false);
  });
});
