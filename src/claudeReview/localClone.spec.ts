import { describe, expect, it, vi } from "vitest";
import { findLocalClone, matchesRepo, type ILocalCloneDeps, type IRepoInspection } from "./localClone";

const REPO = "owner/repo";
const MATCHING_ORIGIN = "https://github.com/owner/repo.git";
const OTHER_ORIGIN = "https://github.com/other/x.git";

type InspectionOutcome = IRepoInspection | undefined | Error;

interface IBuildDepsOptions {
  workspace?: string[];
  roots?: Record<string, string[]>;
  inspections?: Record<string, InspectionOutcome>;
  remembered?: string;
  pickedAmong?: string;
  pickedFolder?: string;
}

function matching(mainCheckout: string): IRepoInspection {
  return { mainCheckout, origin: MATCHING_ORIGIN };
}

function buildDeps(options: IBuildDepsOptions = {}) {
  const roots = options.roots ?? {};
  const inspections = options.inspections ?? {};
  return {
    workspaceRepoPaths: vi.fn(() => options.workspace ?? []),
    roots: vi.fn(() => Object.keys(roots)),
    listRepoDirs: vi.fn(async (root: string) => roots[root] ?? []),
    inspectRepo: vi.fn(async (dir: string) => {
      const outcome = inspections[dir];
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome;
    }),
    getRemembered: vi.fn(() => options.remembered),
    setRemembered: vi.fn(async () => undefined),
    pickAmong: vi.fn(async () => options.pickedAmong),
    pickFolder: vi.fn(async () => options.pickedFolder),
    log: vi.fn(),
  } satisfies ILocalCloneDeps;
}

describe("matchesRepo", () => {
  it.each([
    ["https://github.com/owner/repo.git", true],
    ["https://github.com/owner/repo/", true],
    ["git@github.com:owner/repo.git", true],
    ["git@github-work:Owner/Repo.git", true],
    ["ssh://git@github.com/owner/repo", true],
    ["ssh://git@github-work/owner/repo", true],
    ["https://GitHub.com/owner/repo", true],
    ["https://user@github.com/owner/repo.git", true],
    ["https://gitea.internal/owner/repo.git", false],
    ["http://github.com.evil.example/owner/repo.git", false],
    ["/mnt/share/owner/repo", false],
    ["file:///mnt/share/owner/repo", false],
    ["C:/mirrors/owner/repo", false],
    ["C:\\mirrors\\owner\\repo", false],
    ["https://github.com/owner/repo-extra.git", false],
    ["https://github.com/other/repo.git", false],
    ["https://github.com/prefix-owner/repo.git", false],
    ["", false],
  ])("matches %j against owner/repo → %s", (originUrl, expected) => {
    expect(matchesRepo(originUrl, REPO)).toBe(expected);
  });
});

describe("findLocalClone", () => {
  it("returns the main checkout of a workspace repository whose origin matches", async () => {
    const deps = buildDeps({ workspace: ["/ws/wt"], inspections: { "/ws/wt": matching("/code/repo") } });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/code/repo" });
    expect(deps.pickFolder).not.toHaveBeenCalled();
  });

  it("ignores a workspace repository matching only by name", async () => {
    const deps = buildDeps({
      workspace: ["/ws/repo"],
      inspections: { "/ws/repo": { mainCheckout: "/ws/repo", origin: "https://github.com/other/repo.git" } },
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "cancelled" });
    expect(deps.pickFolder).toHaveBeenCalledWith(REPO);
  });

  it("uses the remembered path when its origin still matches", async () => {
    const deps = buildDeps({ remembered: "/code/repo", inspections: { "/code/repo": matching("/code/repo") } });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/code/repo" });
    expect(deps.getRemembered).toHaveBeenCalledWith(REPO);
    expect(deps.pickFolder).not.toHaveBeenCalled();
  });

  it("drops a remembered path whose origin no longer matches", async () => {
    const deps = buildDeps({
      remembered: "/code/old",
      inspections: { "/code/old": { mainCheckout: "/code/old", origin: OTHER_ORIGIN } },
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "cancelled" });
    expect(deps.setRemembered).toHaveBeenCalledWith(REPO, undefined);
    expect(deps.pickFolder).toHaveBeenCalled();
  });

  it("keeps a remembered path when git cannot run", async () => {
    const deps = buildDeps({ remembered: "/code/repo", inspections: { "/code/repo": new Error("spawn git ENOENT") } });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "cancelled" });
    expect(deps.setRemembered).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("spawn git ENOENT"));
    expect(deps.pickFolder).toHaveBeenCalled();
  });

  it("remembers a single scan hit", async () => {
    const deps = buildDeps({
      roots: { "/rootA": ["/rootA/x"], "/rootB": ["/rootB/repo"] },
      inspections: { "/rootA/x": { mainCheckout: "/rootA/x", origin: OTHER_ORIGIN }, "/rootB/repo": matching("/rootB/repo") },
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/rootB/repo" });
    expect(deps.setRemembered).toHaveBeenCalledWith(REPO, "/rootB/repo");
    expect(deps.pickAmong).not.toHaveBeenCalled();
  });

  it("deduplicates scan hits by main checkout", async () => {
    const deps = buildDeps({
      roots: { "/root": ["/root/repo", "/root/repo-wt"] },
      inspections: { "/root/repo": matching("/root/repo"), "/root/repo-wt": matching("/root/repo") },
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/root/repo" });
    expect(deps.pickAmong).not.toHaveBeenCalled();
  });

  it("asks which clone to use when the scan finds several", async () => {
    const deps = buildDeps({
      roots: { "/root": ["/root/a", "/root/b"] },
      inspections: { "/root/a": matching("/root/a"), "/root/b": matching("/root/b") },
      pickedAmong: "/root/b",
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/root/b" });
    expect(deps.pickAmong).toHaveBeenCalledWith(REPO, ["/root/a", "/root/b"]);
    expect(deps.setRemembered).toHaveBeenCalledWith(REPO, "/root/b");
  });

  it("returns cancelled when the scan pick is dismissed", async () => {
    const deps = buildDeps({
      roots: { "/root": ["/root/a", "/root/b"] },
      inspections: { "/root/a": matching("/root/a"), "/root/b": matching("/root/b") },
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "cancelled" });
    expect(deps.pickFolder).not.toHaveBeenCalled();
    expect(deps.setRemembered).not.toHaveBeenCalled();
  });

  it("skips a scan directory when its inspection fails", async () => {
    const deps = buildDeps({
      roots: { "/root": ["/root/broken", "/root/repo"] },
      inspections: { "/root/broken": new Error("boom"), "/root/repo": matching("/root/repo") },
    });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/root/repo" });
  });

  it("scans more directories than one batch holds", async () => {
    const directories = Array.from({ length: 20 }, (_unused, index) => `/root/dir${index}`);
    const deps = buildDeps({ roots: { "/root": directories }, inspections: { "/root/dir19": matching("/root/dir19") } });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/root/dir19" });
    expect(deps.inspectRepo).toHaveBeenCalledTimes(20);
  });

  it("returns cancelled when the folder picker is dismissed", async () => {
    const deps = buildDeps();

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "cancelled" });
    expect(deps.pickFolder).toHaveBeenCalledWith(REPO);
  });

  it("remembers a picked folder whose origin matches", async () => {
    const deps = buildDeps({ pickedFolder: "/code/repo/src", inspections: { "/code/repo/src": matching("/code/repo") } });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "found", path: "/code/repo" });
    expect(deps.setRemembered).toHaveBeenCalledWith(REPO, "/code/repo");
  });

  it("returns mismatch for a picked folder with another origin", async () => {
    const deps = buildDeps({ pickedFolder: "/x/y", inspections: { "/x/y": { mainCheckout: "/x/y", origin: OTHER_ORIGIN } } });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "mismatch", path: "/x/y", origin: OTHER_ORIGIN });
    expect(deps.setRemembered).not.toHaveBeenCalled();
  });

  it("returns mismatch with undefined origin for a picked folder that is not a repository", async () => {
    const deps = buildDeps({ pickedFolder: "/plain" });

    await expect(findLocalClone(REPO, deps)).resolves.toEqual({ kind: "mismatch", path: "/plain", origin: undefined });
  });

  it("rejects when git cannot run on the picked folder", async () => {
    const deps = buildDeps({ pickedFolder: "/code/repo", inspections: { "/code/repo": new Error("spawn git ENOENT") } });

    await expect(findLocalClone(REPO, deps)).rejects.toThrow("spawn git ENOENT");
  });
});
