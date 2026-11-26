import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("uses safe defaults under the user's home", () => {
    const cfg = loadConfig({ HOME: "/home/u", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus" });
    expect(cfg).toMatchObject({
      homeDir: "/home/u",
      agyPath: "/home/u/.local/bin/agy",
      bwrapPath: "/usr/bin/bwrap",
      dbusProxyPath: "/usr/bin/xdg-dbus-proxy",
      busAddress: "unix:path=/run/user/1/bus",
      stateDir: "/home/u/.local/state/agy-mcp",
      allowedRoots: [],
      timeoutSec: 1800,
      maxDiffChars: 60000,
    });
    expect(cfg.defaultModel).toBeUndefined();
    expect(cfg.defaultEffort).toBeUndefined();
    expect(cfg.dbusProxyPatched).toBe(false);
  });

  it("lets the user declare a distribution-patched xdg-dbus-proxy", () => {
    expect(loadConfig({ HOME: "/h", AGY_MCP_DBUS_PROXY_PATCHED: "1" }).dbusProxyPatched).toBe(true);
    expect(loadConfig({ HOME: "/h", AGY_MCP_DBUS_PROXY_PATCHED: "0" }).dbusProxyPatched).toBe(false);
    expect(() => loadConfig({ HOME: "/h", AGY_MCP_DBUS_PROXY_PATCHED: "maybe" })).toThrow(/AGY_MCP_DBUS_PROXY_PATCHED/);
  });

  it("reads overrides, XDG_STATE_HOME and roots separated by colons or commas", () => {
    const cfg = loadConfig({
      HOME: "/home/u",
      XDG_STATE_HOME: "/var/state",
      AGY_MCP_ALLOWED_ROOTS: "/home/u/workspace:/home/u/personal, /srv/code",
      AGY_MCP_AGY_PATH: "/opt/agy",
      AGY_MCP_TIMEOUT_SEC: "600",
      AGY_MCP_MAX_DIFF_CHARS: "1000",
      AGY_MCP_MODEL: "gemini-4-neon-medium",
      AGY_MCP_EFFORT: "high",
    });
    expect(cfg.stateDir).toBe("/var/state/agy-mcp");
    expect(cfg.allowedRoots).toEqual(["/home/u/workspace", "/home/u/personal", "/srv/code"]);
    expect(cfg).toMatchObject({ agyPath: "/opt/agy", timeoutSec: 600, maxDiffChars: 1000 });
    expect(cfg).toMatchObject({ defaultModel: "gemini-4-neon-medium", defaultEffort: "high" });
  });

  it("falls back to the user's session bus socket when DBUS_SESSION_BUS_ADDRESS is not passed", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-mcp-bus-"));
    const socket = join(dir, "bus");
    writeFileSync(socket, "");
    try {
      expect(loadConfig({ HOME: "/h" }, { sessionBusSocket: socket }).busAddress).toBe(`unix:path=${socket}`);
      expect(loadConfig({ HOME: "/h" }, { sessionBusSocket: join(dir, "missing") }).busAddress).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects relative roots and invalid numbers or effort", () => {
    expect(() => loadConfig({ HOME: "/h", AGY_MCP_ALLOWED_ROOTS: "workspace" })).toThrow(/absolute/);
    expect(() => loadConfig({ HOME: "/h", AGY_MCP_TIMEOUT_SEC: "soon" })).toThrow(/AGY_MCP_TIMEOUT_SEC/);
    expect(() => loadConfig({ HOME: "/h", AGY_MCP_MAX_DIFF_CHARS: "0" })).toThrow(/AGY_MCP_MAX_DIFF_CHARS/);
    expect(() => loadConfig({ HOME: "/h", AGY_MCP_EFFORT: "turbo" })).toThrow(/AGY_MCP_EFFORT/);
  });
});
