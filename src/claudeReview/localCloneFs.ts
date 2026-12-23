import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { IRepoInspection } from "./localClone";

/** Expands a leading `~` (the form users type in settings) to the home directory. */
export function expandHome(path: string, homeDir: string): string {
  if (path === "~") {
    return homeDir;
  }
  const startsWithHome = path.startsWith("~/") || path.startsWith("~\\");
  return startsWithHome ? join(homeDir, path.slice(2)) : path;
}

async function hasGitEntry(dir: string): Promise<boolean> {
  try {
    // a linked worktree has a `.git` file, a clone a `.git` directory: existence is all that matters
    await access(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/** Immediate, non-hidden sub-folders of `root` that look like a git checkout; [] when root is unreadable. */
export async function listRepoDirs(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const candidates = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => join(root, entry.name));
    const gitFlags = await Promise.all(candidates.map(hasGitEntry));
    return candidates.filter((_candidate, index) => gitFlags[index]);
  } catch {
    return [];
  }
}

/** stdout of a git command, undefined when git exits non-zero; rejects when git itself cannot be spawned */
function runGit(gitPath: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    // execFile, never a shell: `dir` comes from settings and folder pickers
    execFile(gitPath, args, { windowsHide: true }, (error, stdout) => {
      if (!error) {
        resolve(stdout.trim());
        return;
      }
      const exitedNonZero = typeof error.code === "number";
      if (exitedNonZero) {
        resolve(undefined);
        return;
      }
      reject(error);
    });
  });
}

/** undefined = `dir` is not inside a git working tree (bare repositories included); rejects when git cannot run. */
export async function inspectRepo(gitPath: string, dir: string): Promise<IRepoInspection | undefined> {
  // --show-toplevel fails outside a working tree, so a bare repository resolves to undefined
  const output = await runGit(gitPath, ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]);
  if (output === undefined) {
    return undefined;
  }
  // the last two lines: a git older than 2.31 echoes the unknown --path-format flag as a first line
  const [commonDir, topLevel] = output.split(/\r?\n/).slice(-2);
  // the common dir is the main checkout's `.git` even from a linked worktree or a sub-folder; a
  // submodule or a --separate-git-dir repository keeps it elsewhere, and its own top level is the checkout
  const isMainCheckoutGitDir = isAbsolute(commonDir) && basename(commonDir) === ".git";
  const mainCheckout = isMainCheckoutGitDir ? dirname(commonDir) : topLevel;
  const origin = await runGit(gitPath, ["-C", dir, "remote", "get-url", "origin"]);
  return { mainCheckout, origin };
}
