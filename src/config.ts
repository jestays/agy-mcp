import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { EFFORTS, type Effort } from "./agy.js";

export interface Config {
  homeDir: string;
  agyPath: string;
  bwrapPath: string;
  dbusProxyPath: string;
  busAddress: string;
  stateDir: string;
  allowedRoots: string[];
  timeoutSec: number;
  maxDiffChars: number;
  defaultModel?: string;
  defaultEffort?: Effort;
  dbusProxyPatched: boolean;
}

function flag(name: string, raw: string | undefined): boolean {
  if (raw === undefined || raw === "" || raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  throw new Error(`${name} must be 1, true, 0 or false, got "${raw}".`);
}

type Env = Record<string, string | undefined>;

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer, got "${raw}".`);
  return value;
}

function roots(raw: string | undefined): string[] {
  if (!raw) return [];
  const list = raw
    .split(/[:,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const relative = list.find((entry) => !isAbsolute(entry));
  if (relative) throw new Error(`AGY_MCP_ALLOWED_ROOTS entries must be absolute paths, got "${relative}".`);
  return list;
}

function effort(raw: string | undefined): Effort | undefined {
  if (!raw) return undefined;
  if (!(EFFORTS as readonly string[]).includes(raw)) {
    throw new Error(`AGY_MCP_EFFORT must be one of ${EFFORTS.join(", ")}, got "${raw}".`);
  }
  return raw as Effort;
}

export interface HostDefaults {
  sessionBusSocket: string;
}

function defaultSessionBusSocket(): string {
  return `/run/user/${process.getuid?.() ?? 0}/bus`;
}

export function loadConfig(env: Env = process.env, host: HostDefaults = { sessionBusSocket: defaultSessionBusSocket() }): Config {
  const homeDir = env.HOME || homedir();
  const fallbackBus = existsSync(host.sessionBusSocket) ? `unix:path=${host.sessionBusSocket}` : "";
  const stateHome = env.XDG_STATE_HOME || join(homeDir, ".local", "state");
  return {
    homeDir,
    agyPath: env.AGY_MCP_AGY_PATH || join(homeDir, ".local", "bin", "agy"),
    bwrapPath: env.AGY_MCP_BWRAP_PATH || "/usr/bin/bwrap",
    dbusProxyPath: env.AGY_MCP_DBUS_PROXY_PATH || "/usr/bin/xdg-dbus-proxy",
    busAddress: env.DBUS_SESSION_BUS_ADDRESS || fallbackBus,
    stateDir: env.AGY_MCP_STATE_DIR || join(stateHome, "agy-mcp"),
    allowedRoots: roots(env.AGY_MCP_ALLOWED_ROOTS),
    timeoutSec: positiveInt("AGY_MCP_TIMEOUT_SEC", env.AGY_MCP_TIMEOUT_SEC, 1800),
    maxDiffChars: positiveInt("AGY_MCP_MAX_DIFF_CHARS", env.AGY_MCP_MAX_DIFF_CHARS, 60_000),
    defaultModel: env.AGY_MCP_MODEL || undefined,
    defaultEffort: effort(env.AGY_MCP_EFFORT),
    dbusProxyPatched: flag("AGY_MCP_DBUS_PROXY_PATCHED", env.AGY_MCP_DBUS_PROXY_PATCHED),
  };
}
