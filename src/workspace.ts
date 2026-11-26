import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_HARDENING = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "submodule.recurse=false",
  "-c",
  "diff.ignoreSubmodules=all",
];

export interface ChangedFile {
  status: string;
  path: string;
}

export interface Changes {
  files: ChangedFile[];
  ignored: string[];
  embedded: string[];
  stat: string;
  diff: string;
  truncated: boolean;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...GIT_HARDENING, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

export function gitSupportsAttrSource(versionOutput: string): boolean {
  const match = /git version (\d+)\.(\d+)/.exec(versionOutput);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 2 || (major === 2 && minor >= 40);
}

export async function assertGitSupported(): Promise<void> {
  const { stdout } = await execFileAsync("git", ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (!gitSupportsAttrSource(stdout)) {
    throw new Error(`agy-mcp needs git 2.40 or newer for --attr-source; found "${stdout.trim()}".`);
  }
}

export function isWithin(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertWithin(path: string, roots: string[]): void {
  if (!roots.some((root) => isWithin(path, root))) {
    throw new Error(`"${path}" is outside the allowed roots (${roots.join(", ")}). Set AGY_MCP_ALLOWED_ROOTS to change them.`);
  }
}

export async function resolveRepo(path: string, allowedRoots: string[]): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error("AGY_MCP_ALLOWED_ROOTS is not set. Configure the directories agy-mcp may delegate work in.");
  }
  if (!isAbsolute(path)) throw new Error(`repo must be an absolute path, got "${path}".`);
  const roots = await Promise.all(allowedRoots.map((root) => realpath(root).catch(() => root)));
  const real = await realpath(path);
  assertWithin(real, roots);

  let top: string;
  try {
    top = (await git(real, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new Error(`"${path}" is not inside a git repository.`);
  }
  const realTop = await realpath(top);
  assertWithin(realTop, roots);
  return realTop;
}

export async function createWorktree(opts: {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  base: string;
}): Promise<string> {
  let baseCommit: string;
  try {
    baseCommit = (await git(opts.repoRoot, ["rev-parse", "--verify", "--end-of-options", `${opts.base}^{commit}`])).trim();
  } catch {
    throw new Error(`base "${opts.base}" is not a commit in ${opts.repoRoot}.`);
  }
  await mkdir(dirname(opts.worktreePath), { recursive: true, mode: 0o700 });
  await git(opts.repoRoot, ["worktree", "add", "--quiet", "-b", opts.branch, opts.worktreePath, baseCommit]);
  return baseCommit;
}

function truncate(text: string, max: number, hint: string): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return {
    text: `${text.slice(0, max)}\n[diff truncated: showing ${max} of ${text.length} characters; ${hint}]`,
    truncated: true,
  };
}

function parseNameStatus(raw: string): ChangedFile[] {
  const parts = raw.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i], path: parts[i + 1] });
  return files;
}

function parseIgnored(raw: string): string[] {
  return raw
    .split("\0")
    .filter((entry) => entry.startsWith("!! "))
    .map((entry) => entry.slice(3));
}

export async function findEmbeddedRepos(worktreePath: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name === ".git") {
        if (rel) found.push(rel);
      } else if (entry.isDirectory()) {
        await walk(join(dir, entry.name), child);
      }
    }
  };
  await walk(worktreePath, "");
  return [...new Set(found)].sort();
}

export async function collectChanges(worktreePath: string, baseCommit: string, maxChars: number): Promise<Changes> {
  const embedded = await findEmbeddedRepos(worktreePath);
  const exclusions = embedded.map((path) => `:(top,literal,exclude)${path}`);
  const trusted = (args: string[]) => git(worktreePath, [`--attr-source=${baseCommit}`, ...args]);
  await trusted(["add", "--intent-to-add", "--", ".", ...exclusions]);
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-color"];
  const [nameStatus, stat, diff, status] = await Promise.all([
    trusted([...diffArgs, "--no-renames", "--name-status", "-z", baseCommit]),
    trusted([...diffArgs, "--stat", baseCommit]),
    trusted([...diffArgs, "--text", baseCommit]),
    trusted([
      "status",
      "--porcelain=v1",
      "-z",
      "--ignore-submodules=all",
      "--ignored=matching",
      "--untracked-files=all",
    ]),
  ]);
  const cut = truncate(diff, maxChars, `run git -C ${worktreePath} diff ${baseCommit} to see all of it`);
  return {
    files: parseNameStatus(nameStatus),
    ignored: parseIgnored(status),
    embedded,
    stat: stat.trim(),
    diff: cut.text,
    truncated: cut.truncated,
  };
}

export async function removeWorktree(opts: {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  deleteBranch: boolean;
}): Promise<void> {
  if (existsSync(opts.worktreePath)) {
    await git(opts.repoRoot, ["worktree", "remove", "--force", opts.worktreePath]);
  } else {
    await git(opts.repoRoot, ["worktree", "prune"]);
  }
  if (opts.deleteBranch) await git(opts.repoRoot, ["branch", "-D", opts.branch]);
}
