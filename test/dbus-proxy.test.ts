import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { proxyVersionIsPatched, SECRETS_SERVICE, startDbusProxy } from "../src/dbus-proxy.js";

function fakeProxy(body: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-fakeproxy-"));
  const path = join(dir, "proxy.sh");
  writeFileSync(path, ["#!/bin/sh", ...body, ""].join("\n"));
  chmodSync(path, 0o755);
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

const PROXY = "/usr/bin/xdg-dbus-proxy";
const BUS = process.env.DBUS_SESSION_BUS_ADDRESS;
const live = existsSync(PROXY) && Boolean(BUS);

describe("proxyVersionIsPatched", () => {
  it("accepts 0.1.9 and newer and rejects older or unknown versions", () => {
    expect(proxyVersionIsPatched("xdg-dbus-proxy 0.1.9\n")).toBe(true);
    expect(proxyVersionIsPatched("xdg-dbus-proxy 0.1.12")).toBe(true);
    expect(proxyVersionIsPatched("xdg-dbus-proxy 0.2.0")).toBe(true);
    expect(proxyVersionIsPatched("xdg-dbus-proxy 1.0")).toBe(true);
    expect(proxyVersionIsPatched("xdg-dbus-proxy 0.1.8")).toBe(false);
    expect(proxyVersionIsPatched("xdg-dbus-proxy 0.1.5")).toBe(false);
    expect(proxyVersionIsPatched("unknown")).toBe(false);
  });
});

describe("startDbusProxy", () => {
  it("fails with the proxy's error instead of hanging when the proxy cannot start", async () => {
    await expect(
      startDbusProxy({ proxyPath: "/nonexistent/xdg-dbus-proxy", busAddress: "unix:path=/nonexistent", timeoutMs: 2000 }),
    ).rejects.toThrow(/xdg-dbus-proxy/);
  });

  it("waits for the proxy's readiness byte, not just for its socket file", async () => {
    const fake = fakeProxy([': > "$3"', "while :; do sleep 0.2; done"]);
    try {
      await expect(startDbusProxy({ proxyPath: fake.path, busAddress: "unix:path=/x", timeoutMs: 600 })).rejects.toThrow(
        /readiness/,
      );
    } finally {
      fake.remove();
    }
  });

  it("kills a proxy that ignores SIGTERM and removes its socket directory", async () => {
    const fake = fakeProxy(["trap '' TERM", ': > "$3"', "printf x >&3", "while :; do sleep 0.2; done"]);
    try {
      const proxy = await startDbusProxy({ proxyPath: fake.path, busAddress: "unix:path=/x", killGraceMs: 200 });
      const started = Date.now();
      await proxy.stop();
      expect(Date.now() - started).toBeLessThan(3000);
      expect(existsSync(dirname(proxy.socketPath))).toBe(false);
    } finally {
      fake.remove();
    }
  });

  it("refuses to start without a session bus address", async () => {
    await expect(startDbusProxy({ proxyPath: PROXY, busAddress: "" })).rejects.toThrow(/DBUS_SESSION_BUS_ADDRESS/);
  });

  it.skipIf(!live)("serves a private socket that only reaches the secrets service, and cleans up on stop", async () => {
    const proxy = await startDbusProxy({ proxyPath: PROXY, busAddress: BUS as string });
    try {
      expect(existsSync(proxy.socketPath)).toBe(true);
      expect(statSync(dirname(proxy.socketPath)).mode & 0o077).toBe(0);
      const reply = execFileSync(
        "dbus-send",
        [
          `--bus=unix:path=${proxy.socketPath}`,
          "--print-reply",
          "--dest=org.freedesktop.DBus",
          "/org/freedesktop/DBus",
          "org.freedesktop.DBus.ListNames",
        ],
        { encoding: "utf8" },
      );
      const names = [...reply.matchAll(/string "([^"]+)"/g)].map((m) => m[1]).filter((name) => !name.startsWith(":"));
      expect(names).toContain("org.freedesktop.DBus");
      expect(names.filter((name) => name !== "org.freedesktop.DBus" && name !== SECRETS_SERVICE)).toEqual([]);
    } finally {
      await proxy.stop();
    }
    expect(existsSync(dirname(proxy.socketPath))).toBe(false);
  });
});
