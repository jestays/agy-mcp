import { spawnSync } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export const DBUS_SOCKET_IN_SANDBOX = "/run/dbus-proxy/bus";

const ROOT_ENTRIES = ["/bin", "/lib", "/lib32", "/lib64", "/libx32", "/sbin"];

export interface RootEntry {
  path: string;
  linkTarget?: string;
}

export interface Mount {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface SandboxSpec {
  homeDir: string;
  agyPath: string;
  workspace: string;
  mounts: Mount[];
  rootLayout: RootEntry[];
  env: Record<string, string>;
  dbusSocket?: string;
  resolverDir?: string;
}

export function hostRootLayout(entries: string[] = ROOT_ENTRIES): RootEntry[] {
  const layout: RootEntry[] = [];
  for (const path of entries) {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) layout.push({ path, linkTarget: readlinkSync(path) });
      else if (stat.isDirectory()) layout.push({ path });
    } catch {
      continue;
    }
  }
  return layout;
}

export function bwrapArgs(spec: SandboxSpec, command: string[]): string[] {
  const args = ["--unshare-all", "--share-net", "--die-with-parent", "--new-session", "--clearenv"];

  for (const [name, value] of Object.entries(spec.env)) args.push("--setenv", name, value);
  args.push("--setenv", "HOME", spec.homeDir, "--setenv", "PATH", "/usr/bin:/bin");
  if (spec.dbusSocket) {
    args.push("--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${DBUS_SOCKET_IN_SANDBOX}`);
  }

  args.push("--ro-bind", "/usr", "/usr");
  for (const entry of spec.rootLayout) {
    if (entry.linkTarget) args.push("--symlink", entry.linkTarget, entry.path);
    else args.push("--ro-bind", entry.path, entry.path);
  }
  args.push("--ro-bind", "/etc", "/etc", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run");
  if (spec.resolverDir) args.push("--ro-bind", spec.resolverDir, spec.resolverDir);

  args.push("--tmpfs", spec.homeDir);
  for (const mount of spec.mounts) args.push(mount.readOnly ? "--ro-bind" : "--bind", mount.source, mount.target);
  args.push("--ro-bind", spec.agyPath, spec.agyPath);

  const gitFile = join(spec.workspace, ".git");
  args.push("--bind", spec.workspace, spec.workspace, "--ro-bind", gitFile, gitFile);
  if (spec.dbusSocket) args.push("--ro-bind", spec.dbusSocket, DBUS_SOCKET_IN_SANDBOX);

  args.push("--chdir", spec.workspace, "--", ...command);
  return args;
}

export function assertBwrapUsable(bwrapPath: string): void {
  const probe = spawnSync(bwrapPath, ["--ro-bind", "/", "/", "--unshare-all", "--die-with-parent", "true"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (probe.error || probe.status !== 0) {
    const reason = probe.error?.message || probe.stderr.trim() || `exit ${probe.status}`;
    throw new Error(
      `bubblewrap is not usable at ${bwrapPath} (${reason}). agy-mcp refuses to run agy without its sandbox.`,
    );
  }
}
