import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expandHome, inspectRepo, listRepoDirs } from "./localCloneFs";

const ORIGIN = "https://github.com/owner/repo.git";

let root: string;
let repo: string;
let linkedWorktree: string;
let repoWithoutOrigin: string;
let plainFolder: string;
let separateGitDirRepo: string;
let bareRepo: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
}

beforeAll(() => {
  // realpath: git reports resolved paths, and the OS temp directory is a symlink on macOS
  root = realpathSync(mkdtempSync(join(tmpdir(), "ghcc-clone-")));
  repo = join(root, "repo");
  linkedWorktree = join(root, "linked");
  repoWithoutOrigin = join(root, "no-origin");
  plainFolder = join(root, "plain");
  const hiddenRepo = join(root, ".cache");
  for (const dir of [repo, join(repo, "src"), repoWithoutOrigin, plainFolder, hiddenRepo]) {
    mkdirSync(dir, { recursive: true });
  }
  git(repo, "init", "--quiet");
  git(repo, "commit", "--allow-empty", "--quiet", "-m", "initial");
  git(repo, "remote", "add", "origin", ORIGIN);
  git(repo, "worktree", "add", "--quiet", linkedWorktree);
  git(repoWithoutOrigin, "init", "--quiet");
  git(hiddenRepo, "init", "--quiet");
  // kept one level down so listRepoDirs(root) does not see them
  const nested = join(root, "nested");
  separateGitDirRepo = join(nested, "separate");
  bareRepo = join(nested, "bare.git");
  mkdirSync(nested);
  git(nested, "init", "--quiet", "--separate-git-dir", join(nested, "gitdir"), separateGitDirRepo);
  git(nested, "init", "--quiet", "--bare", bareRepo);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("expandHome", () => {
  it("expands a leading tilde segment", () => {
    expect(expandHome("~/Projects", "/home/u")).toBe(join("/home/u", "Projects"));
  });

  it("expands a bare tilde", () => {
    expect(expandHome("~", "/home/u")).toBe("/home/u");
  });

  it("leaves a tilde elsewhere in the path alone", () => {
    expect(expandHome("/abs/~x", "/home/u")).toBe("/abs/~x");
  });
});

describe("listRepoDirs", () => {
  it("lists repositories and linked worktrees, skipping plain and hidden folders", async () => {
    const dirs = await listRepoDirs(root);

    expect([...dirs].sort()).toEqual([linkedWorktree, repoWithoutOrigin, repo].sort());
  });

  it("returns nothing for a root that does not exist", async () => {
    await expect(listRepoDirs(join(root, "missing"))).resolves.toEqual([]);
  });
});

describe("inspectRepo", () => {
  it("reports the root and origin of a repository", async () => {
    await expect(inspectRepo("git", repo)).resolves.toEqual({ mainCheckout: repo, origin: ORIGIN });
  });

  it("resolves a linked worktree to the main checkout", async () => {
    await expect(inspectRepo("git", linkedWorktree)).resolves.toEqual({ mainCheckout: repo, origin: ORIGIN });
  });

  it("resolves a sub-folder to the main checkout", async () => {
    await expect(inspectRepo("git", join(repo, "src"))).resolves.toEqual({ mainCheckout: repo, origin: ORIGIN });
  });

  it("reports an undefined origin for a repository without one", async () => {
    await expect(inspectRepo("git", repoWithoutOrigin)).resolves.toEqual({ mainCheckout: repoWithoutOrigin, origin: undefined });
  });

  it("resolves a repository whose git directory lives elsewhere to its working tree", async () => {
    await expect(inspectRepo("git", separateGitDirRepo)).resolves.toEqual({ mainCheckout: separateGitDirRepo, origin: undefined });
  });

  it("returns undefined for a bare repository, which has no working tree to review in", async () => {
    await expect(inspectRepo("git", bareRepo)).resolves.toBeUndefined();
  });

  it("returns undefined for a folder that is not a repository", async () => {
    await expect(inspectRepo("git", plainFolder)).resolves.toBeUndefined();
  });

  it("rejects when the git binary cannot run", async () => {
    await expect(inspectRepo(join(root, "no-such-git"), repo)).rejects.toThrow();
  });
});
