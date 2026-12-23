import { toErrorMessage } from "../core/errors";

export interface IRepoInspection {
  /** absolute path of the main checkout (linked worktrees and sub-folders resolve to it) */
  mainCheckout: string;
  /** undefined when the repository has no origin remote */
  origin: string | undefined;
}

export interface ILocalCloneDeps {
  workspaceRepoPaths(): string[];
  roots(): string[];
  /** immediate, non-hidden sub-folders of root that contain a .git entry; [] when root is unreadable */
  listRepoDirs(root: string): Promise<string[]>;
  /** undefined = not a git repository; rejects when git itself cannot run */
  inspectRepo(dir: string): Promise<IRepoInspection | undefined>;
  getRemembered(repo: string): string | undefined;
  setRemembered(repo: string, path: string | undefined): PromiseLike<void>;
  pickAmong(repo: string, paths: string[]): Promise<string | undefined>;
  pickFolder(repo: string): Promise<string | undefined>;
  log(message: string): void;
}

export type LocalCloneResult =
  | { kind: "found"; path: string }
  | { kind: "cancelled" }
  | { kind: "mismatch"; path: string; origin: string | undefined };

const SCAN_BATCH_SIZE = 8;

const GITHUB_HOST = "github.com";
const HTTP_HOST_PATTERN = /^https?:\/\/(?:[^/@]*@)?([^/:]+)/i;
const SSH_URL_PATTERN = /^ssh:\/\//i;
// user@host:path — a one-letter "host" is a Windows drive, not a remote
const SCP_LIKE_PATTERN = /^[^/\\:]{2,}:(?!\/\/)/;

/**
 * True when the URL can only reach GitHub: an http(s) URL must name github.com, while SSH forms
 * keep any host because aliases (`git@github-work:owner/repo.git`) are common. Local paths and
 * other schemes are mirrors at best — Claude would fetch the pull request from the wrong place.
 */
function isGithubRemote(url: string): boolean {
  const httpHost = HTTP_HOST_PATTERN.exec(url)?.[1];
  if (httpHost !== undefined) {
    return httpHost.toLowerCase() === GITHUB_HOST;
  }
  return SSH_URL_PATTERN.test(url) || SCP_LIKE_PATTERN.test(url);
}

/** True when a remote URL points at `owner/repo` on GitHub (see `isGithubRemote` for the host rule). */
export function matchesRepo(originUrl: string, repo: string): boolean {
  const url = originUrl.trim();
  const segments = url
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split(/[/:]/);
  const ownerAndName = segments.slice(-2).join("/");
  return isGithubRemote(url) && ownerAndName.toLowerCase() === repo.toLowerCase();
}

/** the main checkout of an inspected directory when its origin is `repo`, undefined otherwise */
function matchingCheckout(inspection: IRepoInspection | undefined, repo: string): string | undefined {
  const isCloneOfRepo = inspection?.origin !== undefined && matchesRepo(inspection.origin, repo);
  return isCloneOfRepo ? inspection.mainCheckout : undefined;
}

async function inspectOrLog(dir: string, deps: ILocalCloneDeps): Promise<IRepoInspection | undefined> {
  try {
    return await deps.inspectRepo(dir);
  } catch (error) {
    deps.log(`Local clone lookup: could not inspect ${dir}: ${toErrorMessage(error)}`);
    return undefined;
  }
}

async function findMatchingCheckouts(dirs: string[], repo: string, deps: ILocalCloneDeps): Promise<string[]> {
  const checkouts = new Set<string>();
  for (let start = 0; start < dirs.length; start += SCAN_BATCH_SIZE) {
    const batch = dirs.slice(start, start + SCAN_BATCH_SIZE);
    const inspections = await Promise.all(batch.map((dir) => inspectOrLog(dir, deps)));
    for (const inspection of inspections) {
      const checkout = matchingCheckout(inspection, repo);
      if (checkout !== undefined) {
        checkouts.add(checkout);
      }
    }
  }
  return [...checkouts];
}

async function findInWorkspace(repo: string, deps: ILocalCloneDeps): Promise<LocalCloneResult | undefined> {
  const [checkout] = await findMatchingCheckouts(deps.workspaceRepoPaths(), repo, deps);
  return checkout === undefined ? undefined : { kind: "found", path: checkout };
}

async function findRemembered(repo: string, deps: ILocalCloneDeps): Promise<LocalCloneResult | undefined> {
  const remembered = deps.getRemembered(repo);
  if (remembered === undefined) {
    return undefined;
  }
  // a failed read (git missing, drive unmounted) keeps the entry: only a readable, different origin drops it
  const inspection = await inspectOrLog(remembered, deps);
  const checkout = matchingCheckout(inspection, repo);
  if (checkout !== undefined) {
    return { kind: "found", path: checkout };
  }
  const pointsElsewhere = inspection?.origin !== undefined;
  if (pointsElsewhere) {
    await deps.setRemembered(repo, undefined);
  }
  return undefined;
}

async function findUnderRoots(repo: string, deps: ILocalCloneDeps): Promise<LocalCloneResult | undefined> {
  const dirsPerRoot = await Promise.all(deps.roots().map((root) => deps.listRepoDirs(root)));
  const checkouts = await findMatchingCheckouts(dirsPerRoot.flat(), repo, deps);
  if (checkouts.length === 0) {
    return undefined;
  }
  const chosen = checkouts.length === 1 ? checkouts[0] : await deps.pickAmong(repo, checkouts);
  if (chosen === undefined) {
    return { kind: "cancelled" };
  }
  await deps.setRemembered(repo, chosen);
  return { kind: "found", path: chosen };
}

async function askForFolder(repo: string, deps: ILocalCloneDeps): Promise<LocalCloneResult> {
  const picked = await deps.pickFolder(repo);
  if (picked === undefined) {
    return { kind: "cancelled" };
  }
  // the user's own pick: a git failure here must surface instead of being logged away
  const inspection = await deps.inspectRepo(picked);
  const checkout = matchingCheckout(inspection, repo);
  if (checkout === undefined) {
    return { kind: "mismatch", path: picked, origin: inspection?.origin };
  }
  await deps.setRemembered(repo, checkout);
  return { kind: "found", path: checkout };
}

/** Resolves the local clone of `owner/repo`: workspace → remembered path → configured roots → folder picker. */
export async function findLocalClone(repo: string, deps: ILocalCloneDeps): Promise<LocalCloneResult> {
  const automatic =
    (await findInWorkspace(repo, deps)) ?? (await findRemembered(repo, deps)) ?? (await findUnderRoots(repo, deps));
  return automatic ?? askForFolder(repo, deps);
}
