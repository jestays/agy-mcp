import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

export const SECRETS_SERVICE = "org.freedesktop.secrets";

const MAX_STDERR_CHARS = 16 * 1024;

export interface DbusProxy {
  socketPath: string;
  stop(): Promise<void>;
}

export interface DbusProxyOptions {
  proxyPath: string;
  busAddress: string;
  timeoutMs?: number;
  killGraceMs?: number;
}

export async function startDbusProxy(opts: DbusProxyOptions): Promise<DbusProxy> {
  if (!opts.busAddress) {
    throw new Error(
      "DBUS_SESSION_BUS_ADDRESS is not set. agy reads its sign-in from the Secret Service keyring over the session bus.",
    );
  }

  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-dbus-"));
  const socketPath = join(dir, "bus");
  const child = spawn(
    opts.proxyPath,
    ["--fd=3", opts.busAddress, socketPath, "--filter", `--talk=${SECRETS_SERVICE}`],
    { stdio: ["ignore", "ignore", "pipe", "pipe"] },
  );
  const syncFd = child.stdio[3] as Duplex | null;

  let stderr = "";
  child.stderr?.on("data", (chunk) => (stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS)));
  let failure: string | undefined;
  const finished = new Promise<void>((resolve) => {
    child.once("error", (err) => {
      failure = err.message;
      resolve();
    });
    child.once("exit", (code, signal) => {
      failure ??= `exited with ${signal ?? `code ${code}`}`;
      resolve();
    });
  });
  const running = () => child.exitCode === null && child.signalCode === null && failure === undefined;
  const cleanup = () => rmSync(dir, { recursive: true, force: true });

  const stop = async (graceMs: number) => {
    syncFd?.destroy();
    if (running()) {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), graceMs);
      await finished;
      clearTimeout(killer);
    }
    cleanup();
  };

  let ready = false;
  syncFd?.once("data", () => (ready = true));
  syncFd?.on("error", () => undefined);

  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  while (!ready || !existsSync(socketPath)) {
    if (!running() || Date.now() > deadline) {
      const reason = running()
        ? ready
          ? "its socket never appeared"
          : "timed out waiting for its readiness signal"
        : failure;
      await stop(0);
      const detail = [reason, stderr.trim()].filter(Boolean).join(": ");
      throw new Error(`xdg-dbus-proxy (${opts.proxyPath}) failed to start: ${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  return { socketPath, stop: () => stop(opts.killGraceMs ?? 3000) };
}
