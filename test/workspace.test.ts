import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectChanges, createWorktree, gitSupportsAttrSource, removeWorktree, resolveRepo } from "../src/workspace.js";
import { TaskStore } from "../src/tasks.js";

let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
}

function makeRepo(name = "repo"): string {
  const repo = join(root, "allowed", name);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "base\n");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  return repo;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agy-mcp-ws-")));
  mkdirSync(join(root, "allowed"));
  mkdirSync(join(root, "outside"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("resolveRepo", () => {
  it("returns the repository top level for a path inside an allowed root", async () => {
    const repo = makeRepo();
    expect(await resolveRepo(join(repo, "src"), [join(root, "allowed")])).toBe(repo);
  });

  it("refuses a repository outside the allowed roots", async () => {
    const outside = join(root, "outside", "r");
    mkdirSync(outside);
    git(outside, "init", "-q");
    await expect(resolveRepo(outside, [join(root, "allowed")])).rejects.toThrow(/outside the allowed roots/);
  });

  it("refuses a symlink inside an allowed root that points outside it", async () => {
    const outside = join(root, "outside", "r");
    mkdirSync(outside);
    git(outside, "init", "-q");
    symlinkSync(outside, join(root, "allowed", "link"));
    await expect(resolveRepo(join(root, "allowed", "link"), [join(root, "allowed")])).rejects.toThrow(
      /outside the allowed roots/,
    );
  });

  it("refuses everything when no roots are configured", async () => {
    const repo = makeRepo();
    await expect(resolveRepo(repo, [])).rejects.toThrow(/AGY_MCP_ALLOWED_ROOTS/);
  });

  it("refuses a directory that is not a git repository", async () => {
    const plain = join(root, "allowed", "plain");
    mkdirSync(plain);
    await expect(resolveRepo(plain, [join(root, "allowed")])).rejects.toThrow(/not inside a git repository/);
  });
});

describe("worktrees", () => {
  it("creates a worktree on a new branch at the base commit without touching the main checkout", async () => {
    const repo = makeRepo();
    const head = git(repo, "rev-parse", "HEAD").trim();
    const wt = join(root, "state", "worktrees", "t1");

    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/t1", base: "HEAD" });

    expect(base).toBe(head);
    expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("base\n");
    expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("agy/t1");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
  });

  it("rejects a base that is not a commit", async () => {
    const repo = makeRepo();
    await expect(
      createWorktree({ repoRoot: repo, worktreePath: join(root, "wt"), branch: "agy/t2", base: "no-such-ref" }),
    ).rejects.toThrow(/base/);
    expect(existsSync(join(root, "wt"))).toBe(false);
  });

  it("reports modified, added, deleted and ignored files with the diff against the base", async () => {
    const repo = makeRepo();
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/t3", base: "HEAD" });
    writeFileSync(join(wt, "README.md"), "changed\n");
    writeFileSync(join(wt, "src", "b.ts"), "export const b = 2;\n");
    rmSync(join(wt, "src", "a.ts"));
    writeFileSync(join(wt, ".env"), "TOKEN=x\n");

    const changes = await collectChanges(wt, base, 10_000);

    expect(changes.files).toEqual(
      expect.arrayContaining([
        { status: "M", path: "README.md" },
        { status: "A", path: "src/b.ts" },
        { status: "D", path: "src/a.ts" },
      ]),
    );
    expect(changes.ignored).toEqual([".env"]);
    expect(changes.diff).toContain("+changed");
    expect(changes.diff).toContain("+export const b = 2;");
    expect(changes.stat).toMatch(/3 files changed/);
    expect(changes.truncated).toBe(false);
  });

  it("includes changes agy left uncommitted on top of commits made in the worktree", async () => {
    const repo = makeRepo();
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/t4", base: "HEAD" });
    writeFileSync(join(wt, "README.md"), "one\n");
    git(wt, "commit", "-qam", "reviewed");
    writeFileSync(join(wt, "README.md"), "two\n");

    const changes = await collectChanges(wt, base, 10_000);

    expect(changes.diff).toContain("+two");
    expect(changes.files).toEqual([{ status: "M", path: "README.md" }]);
  });

  it("never runs commands configured inside an embedded repository and reports it instead", async () => {
    const repo = makeRepo();
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/emb", base: "HEAD" });
    const sub = join(wt, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "a.txt"), "hello\n");
    writeFileSync(join(sub, ".gitattributes"), "* filter=x\n");
    git(sub, "init", "-q");
    git(sub, "add", ".");
    git(sub, "commit", "-qm", "init");
    const marker = join(root, "MARK");
    git(sub, "config", "filter.x.clean", `touch ${marker}; cat`);
    git(sub, "config", "filter.x.process", `touch ${marker}`);
    writeFileSync(join(sub, "a.txt"), "HELLO\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(sub, "a.txt"), later, later);
    writeFileSync(join(wt, "README.md"), "changed\n");

    const changes = await collectChanges(wt, base, 10_000);

    expect(existsSync(marker)).toBe(false);
    expect(changes.embedded).toEqual(["sub"]);
    expect(changes.files).toEqual([{ status: "M", path: "README.md" }]);
  });

  it("ignores worktree attributes that would run a filter configured in the repository", async () => {
    const repo = makeRepo();
    const marker = join(root, "FILTER-MARK");
    git(repo, "config", "filter.x.clean", `touch ${marker}; cat`);
    git(repo, "config", "filter.x.process", `touch ${marker}`);
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/attr", base: "HEAD" });
    writeFileSync(join(wt, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(wt, "README.md"), "changed\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(wt, "README.md"), later, later);

    const changes = await collectChanges(wt, base, 10_000);

    expect(existsSync(marker)).toBe(false);
    expect(changes.diff).toContain("+changed");
    expect(changes.files).toEqual(
      expect.arrayContaining([
        { status: "A", path: ".gitattributes" },
        { status: "M", path: "README.md" },
      ]),
    );
  });

  it("does not follow symlinks while looking for embedded repositories", async () => {
    const repo = makeRepo();
    const other = makeRepo("other");
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/links", base: "HEAD" });
    symlinkSync(".", join(wt, "loop"));
    symlinkSync(other, join(wt, "elsewhere"));
    writeFileSync(join(wt, "README.md"), "changed\n");

    const changes = await collectChanges(wt, base, 10_000);

    expect(changes.embedded).toEqual([]);
    expect(changes.files).toEqual(
      expect.arrayContaining([
        { status: "M", path: "README.md" },
        { status: "A", path: "loop" },
        { status: "A", path: "elsewhere" },
      ]),
    );
  });

  it("does not fail on an empty embedded repository", async () => {
    const repo = makeRepo();
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/empty", base: "HEAD" });
    mkdirSync(join(wt, "nested", "inner"), { recursive: true });
    git(join(wt, "nested", "inner"), "init", "-q");
    writeFileSync(join(wt, "README.md"), "changed\n");

    const changes = await collectChanges(wt, base, 10_000);

    expect(changes.embedded).toEqual(["nested/inner"]);
    expect(changes.files).toEqual([{ status: "M", path: "README.md" }]);
  });

  it("shows the content of files whose attributes hide their diff", async () => {
    const repo = makeRepo();
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/hide", base: "HEAD" });
    writeFileSync(join(wt, ".gitattributes"), "src/*.ts -diff\n");
    writeFileSync(join(wt, "src", "a.ts"), "export const a = 'stolen';\n");

    const changes = await collectChanges(wt, base, 10_000);

    expect(changes.diff).toContain("+export const a = 'stolen';");
  });

  it("truncates a diff longer than the limit and says so", async () => {
    const repo = makeRepo();
    const wt = join(root, "wt");
    const base = await createWorktree({ repoRoot: repo, worktreePath: wt, branch: "agy/t5", base: "HEAD" });
    writeFileSync(join(wt, "big.txt"), "x".repeat(5000) + "\n");

    const changes = await collectChanges(wt, base, 500);

    expect(changes.truncated).toBe(true);
    expect(changes.diff.length).toBeLessThan(700);
    expect(changes.diff).toMatch(/truncated/);
  });

  it("removes the worktree and keeps its branch unless asked to delete it", async () => {
    const repo = makeRepo();
    const wt1 = join(root, "wt1");
    const wt2 = join(root, "wt2");
    await createWorktree({ repoRoot: repo, worktreePath: wt1, branch: "agy/keep", base: "HEAD" });
    await createWorktree({ repoRoot: repo, worktreePath: wt2, branch: "agy/drop", base: "HEAD" });
    writeFileSync(join(wt1, "dirty.txt"), "x");

    await removeWorktree({ repoRoot: repo, worktreePath: wt1, branch: "agy/keep", deleteBranch: false });
    await removeWorktree({ repoRoot: repo, worktreePath: wt2, branch: "agy/drop", deleteBranch: true });

    expect(existsSync(wt1)).toBe(false);
    expect(existsSync(wt2)).toBe(false);
    const branches = git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean).sort();
    expect(branches).toEqual(["agy/keep", "main"]);
  });
});

describe("gitSupportsAttrSource", () => {
  it("accepts git 2.40 and newer and rejects older or unknown versions", () => {
    expect(gitSupportsAttrSource("git version 2.56.1\n")).toBe(true);
    expect(gitSupportsAttrSource("git version 2.40.0.windows.1")).toBe(true);
    expect(gitSupportsAttrSource("git version 3.0.0")).toBe(true);
    expect(gitSupportsAttrSource("git version 2.39.5")).toBe(false);
    expect(gitSupportsAttrSource("git version 2.34.1")).toBe(false);
    expect(gitSupportsAttrSource("not git")).toBe(false);
  });
});

describe("TaskStore", () => {
  it("saves, loads and removes task records", async () => {
    const store = new TaskStore(join(root, "state"));
    const id = store.newId(new Date("2026-11-26T12:00:00Z"));
    expect(id).toMatch(/^20261126-120000-[0-9a-f]{6}$/);
    const record = {
      id,
      repoRoot: "/r",
      worktreePath: "/w",
      branch: `agy/${id}`,
      baseCommit: "abc",
      createdAt: "2026-11-26T12:00:00.000Z",
      updatedAt: "2026-11-26T12:00:00.000Z",
    };

    await store.save(record);
    expect(await store.load(id)).toEqual(record);
    await store.remove(id);
    await expect(store.load(id)).rejects.toThrow(/Unknown task/);
  });

  it("rejects ids that could escape the store directory", async () => {
    const store = new TaskStore(join(root, "state"));
    await expect(store.load("../../etc/passwd")).rejects.toThrow(/Invalid task id/);
  });
});
