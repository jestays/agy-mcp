import { spawn } from "node:child_process";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
}

export interface ProcessOptions {
  timeoutMs: number;
  cwd?: string;
  killGraceMs?: number;
  maxStdoutChars?: number;
  maxStderrChars?: number;
  signal?: AbortSignal;
}

export function runProcess(file: string, args: string[], opts: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const maxStdout = opts.maxStdoutChars ?? 32 * 1024 * 1024;
    const maxStderr = opts.maxStderrChars ?? 64 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    const terminate = () => {
      if (killTimer) return;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), opts.killGraceMs ?? 5000);
    };
    const onAbort = () => {
      cancelled = true;
      terminate();
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < maxStdout) stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-maxStderr);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.once("error", (err) => {
      finish();
      reject(err);
    });
    child.once("close", (exitCode, signal) => {
      finish();
      resolve({ stdout, stderr, exitCode, signal, timedOut, cancelled });
    });
  });
}
