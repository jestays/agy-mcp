import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe.runIf(process.env.AGY_MCP_REQUIRE_SANDBOX === "1")("sandbox test environment", () => {
  it("can run the real bwrap and xdg-dbus-proxy tests instead of skipping them", () => {
    expect(spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--unshare-all", "true"]).status).toBe(0);
    expect(existsSync("/usr/bin/xdg-dbus-proxy")).toBe(true);
    expect(process.env.DBUS_SESSION_BUS_ADDRESS ?? "").toMatch(/^unix:path=/);
  });
});
