import { describe, expect, it } from "vitest";
import { buildAgyArgs, buildBrief, parseEnvelope } from "../src/agy.js";
import { runProcess } from "../src/process.js";

const base = { prompt: "You are working in /w.\nTask: x", workspace: "/w", timeoutSec: 600 };

describe("buildAgyArgs", () => {
  it("lets agy edit files but never grants the permission bypass", () => {
    const args = buildAgyArgs({ ...base, model: "gemini-4-neon-medium", effort: "high", conversationId: "conv-1234-abcd" });
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.slice(0, 2)).toEqual(["--mode", "accept-edits"]);
    expect(args).toEqual(expect.arrayContaining(["--output-format", "json", "--disable-slash-commands"]));
    expect(args).toEqual(expect.arrayContaining(["--add-dir", "/w", "--model", "gemini-4-neon-medium"]));
    expect(args).toEqual(expect.arrayContaining(["--effort", "high", "--conversation", "conv-1234-abcd"]));
    expect(args.slice(-2)).toEqual(["-p", base.prompt]);
  });

  it("rejects model, effort and conversation values that could be read as flags", () => {
    expect(() => buildAgyArgs({ ...base, model: "--dangerously-skip-permissions" })).toThrow(/model/);
    expect(() => buildAgyArgs({ ...base, model: "neon medium" })).toThrow(/model/);
    expect(() => buildAgyArgs({ ...base, conversationId: "-x" })).toThrow(/conversation/);
    expect(() => buildAgyArgs({ ...base, effort: "turbo" as never })).toThrow(/effort/);
  });

  it("rejects a prompt that starts with a dash", () => {
    expect(() => buildAgyArgs({ ...base, prompt: "--dangerously-skip-permissions" })).toThrow(/prompt/);
  });
});

describe("buildBrief", () => {
  it("wraps the caller's text in fixed rules so it can never start with a flag", () => {
    const brief = buildBrief("--dangerously-skip-permissions do it", "/state/worktrees/t1");
    expect(brief.startsWith("-")).toBe(false);
    expect(brief).toContain("/state/worktrees/t1");
    expect(brief).toMatch(/terminal commands/i);
    expect(brief).toMatch(/do not commit/i);
    expect(brief.endsWith("--dangerously-skip-permissions do it")).toBe(true);
  });
});

describe("parseEnvelope", () => {
  const probe = JSON.stringify({
    conversation_id: "11111111-2222-4333-8444-555555555555",
    status: "SUCCESS",
    response: "",
    duration_seconds: 12.5,
    num_turns: 3,
    usage: { input_tokens: 10 },
    denied_actions: [{ action: "command", display_name: "Bash" }],
  });

  it("reads the agy JSON result, including denied actions and an empty response", () => {
    expect(parseEnvelope(probe)).toEqual({
      conversationId: "11111111-2222-4333-8444-555555555555",
      status: "SUCCESS",
      response: "",
      durationSeconds: 12.5,
      numTurns: 3,
      usage: { input_tokens: 10 },
      deniedActions: [{ action: "command", displayName: "Bash" }],
    });
  });

  it("keeps agy's error message when the run fails", () => {
    const failed = JSON.stringify({
      conversation_id: "",
      status: "ERROR",
      response: "",
      error: "failed to start conversation: read-only file system",
      finished_reason: "error",
    });
    expect(parseEnvelope(failed)).toMatchObject({
      status: "ERROR",
      error: "failed to start conversation: read-only file system",
      finishedReason: "error",
    });
  });

  it("ignores an empty or malformed conversation id", () => {
    expect(parseEnvelope('{"conversation_id":"","status":"ERROR"}').conversationId).toBeUndefined();
    expect(parseEnvelope('{"conversation_id":"-x y","status":"ERROR"}').conversationId).toBeUndefined();
  });

  it("finds the JSON object after log lines", () => {
    expect(parseEnvelope(`Updating...\n${probe}\n`).status).toBe("SUCCESS");
  });

  it("fails with a snippet of the output when there is no JSON result", () => {
    expect(() => parseEnvelope("Error: Please sign in")).toThrow(/Please sign in/);
  });
});

describe("runProcess", () => {
  it("captures stdout, stderr and the exit code", async () => {
    const result = await runProcess("/bin/sh", ["-c", "echo out; echo err >&2; exit 3"], { timeoutMs: 5000 });
    expect(result).toMatchObject({ stdout: "out\n", stderr: "err\n", exitCode: 3, timedOut: false });
  });

  it("kills a process that runs past its timeout", async () => {
    const started = Date.now();
    const result = await runProcess("/bin/sh", ["-c", "sleep 30"], { timeoutMs: 200, killGraceMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("stops the process group when its abort signal fires", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    const result = await runProcess("/bin/sh", ["-c", "sleep 30"], {
      timeoutMs: 60_000,
      killGraceMs: 200,
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("reports a binary that cannot be started", async () => {
    await expect(runProcess("/nonexistent/agy", [], { timeoutMs: 1000 })).rejects.toThrow(/ENOENT/);
  });
});
