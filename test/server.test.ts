import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { TaskOutcome } from "../src/delegate.js";
import { formatOutcome } from "../src/format.js";
import { createServer, type DelegatorLike } from "../src/server.js";

const outcome: TaskOutcome = {
  task: {
    id: "20261126-120000-abcdef",
    repoRoot: "/r",
    worktreePath: "/s/worktrees/20261126-120000-abcdef",
    branch: "agy/20261126-120000-abcdef",
    baseCommit: "abc123",
    conversationId: "conv-1",
    model: "gemini-4-neon-medium",
    createdAt: "t",
    updatedAt: "t",
  },
  agy: {
    status: "SUCCESS",
    response: "",
    conversationId: "conv-1",
    deniedActions: [{ action: "command", displayName: "Bash" }],
  },
  stderrTail: "",
  warnings: [],
  changes: {
    files: [{ status: "M", path: "README.md" }],
    ignored: [".env"],
    embedded: ["vendor/lib"],
    stat: " README.md | 1 +",
    diff: "+edited",
    truncated: false,
  },
};

async function connect(delegator: DelegatorLike) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(delegator).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
}

describe("formatOutcome", () => {
  it("tells the reviewer about an empty response, denied actions, ignored files and next steps", () => {
    const text = formatOutcome(outcome);
    expect(text).toContain("task_id: 20261126-120000-abcdef");
    expect(text).toContain("branch: agy/20261126-120000-abcdef");
    expect(text).toContain("denied_actions: command (Bash)");
    expect(text).toMatch(/no final response/);
    expect(text).toContain("M README.md");
    expect(text).toContain("ignored files written: .env");
    expect(text).toMatch(/embedded git repositories .*: vendor\/lib/);
    expect(text).toContain("+edited");
    expect(text).toMatch(/agy_cleanup/);
    expect(text).not.toMatch(/warning:/);
  });

  it("puts warnings at the top of the result", () => {
    const text = formatOutcome({ ...outcome, warnings: ["xdg-dbus-proxy 0.1.7 is unpatched"] });
    expect(text.split("\n")[0]).toBe("warning: xdg-dbus-proxy 0.1.7 is unpatched");
  });
});

describe("formatOutcome for a failed agy run", () => {
  it("shows agy's own error and the stderr tail", () => {
    const failed: TaskOutcome = {
      ...outcome,
      agy: { status: "ERROR", response: "", error: "read-only file system", deniedActions: [] },
      stderrTail: "error: failed to start conversation",
    };
    const text = formatOutcome(failed);
    expect(text).toContain("agy_status: ERROR");
    expect(text).toContain("agy_error: read-only file system");
    expect(text).toContain("error: failed to start conversation");
  });
});

const hasSandbox =
  existsSync("/usr/bin/bwrap") && existsSync("/usr/bin/xdg-dbus-proxy") && Boolean(process.env.DBUS_SESSION_BUS_ADDRESS);

describe.skipIf(!hasSandbox)("server process lifecycle", () => {
  it("stops a running agy and exits soon after the client disconnects", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-mcp-lifecycle-")));
    try {
      const home = join(root, "home");
      const repo = join(root, "repo");
      const agy = join(root, "fake-agy");
      mkdirSync(home);
      mkdirSync(repo);
      writeFileSync(agy, "#!/bin/sh\nsleep 30\n");
      chmodSync(agy, 0o755);
      writeFileSync(join(repo, "README.md"), "x\n");
      for (const args of [["init", "-q"], ["add", "."], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "i"]]) {
        execFileSync("git", args, { cwd: repo });
      }
      const server = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "src", "index.ts")], {
        cwd: join(import.meta.dirname, ".."),
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          HOME: home,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS as string,
          AGY_MCP_AGY_PATH: agy,
          AGY_MCP_ALLOWED_ROOTS: root,
          AGY_MCP_STATE_DIR: join(root, "state"),
        },
      });
      const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
      const send = (message: object) => server.stdin.write(`${JSON.stringify(message)}\n`);
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agy_task", arguments: { repo, task: "wait" } } });
      await new Promise((resolve) => setTimeout(resolve, 2000));

      const closedAt = Date.now();
      server.stdin.end();
      const result = await Promise.race([exited.then(() => "exited"), new Promise((r) => setTimeout(() => r("alive"), 12_000))]);
      if (result === "alive") server.kill("SIGKILL");

      expect(result).toBe("exited");
      expect(Date.now() - closedAt).toBeLessThan(12_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("MCP server", () => {
  it("exposes exactly agy_task, agy_follow_up and agy_cleanup", async () => {
    const client = await connect({
      startTask: async () => outcome,
      followUp: async () => outcome,
      cleanup: async () => undefined,
    });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["agy_cleanup", "agy_follow_up", "agy_task"]);
  });

  it("passes tool arguments to the delegator and returns the formatted outcome", async () => {
    const calls: unknown[] = [];
    const client = await connect({
      startTask: async (input) => {
        calls.push(input);
        return outcome;
      },
      followUp: async () => outcome,
      cleanup: async () => undefined,
    });

    const result = await client.callTool({
      name: "agy_task",
      arguments: { repo: "/r", task: "do it", model: "gemini-4-neon-medium", effort: "high" },
    });

    expect(calls).toEqual([{ repo: "/r", task: "do it", model: "gemini-4-neon-medium", effort: "high" }]);
    expect(textOf(result)).toContain("task_id: 20261126-120000-abcdef");
  });

  it("returns delegator errors as tool errors", async () => {
    const client = await connect({
      startTask: async () => {
        throw new Error("outside the allowed roots");
      },
      followUp: async () => outcome,
      cleanup: async () => undefined,
    });

    const result = await client.callTool({ name: "agy_task", arguments: { repo: "/x", task: "t" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("outside the allowed roots");
  });
});
