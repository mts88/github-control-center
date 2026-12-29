/** One live Claude Code session, as far as the overview needs it. The source file is internal to Claude Code and undocumented. */
export interface IClaudeSession {
  pid: number;
  cwd: string;
  /** raw value ("busy" and "idle" observed); "unknown" when the file carries none */
  status: string;
  statusUpdatedAt: number | undefined;
  startedAt: number | undefined;
  /** the process start time as `TZ=UTC ps -o lstart=` prints it */
  procStart: string | undefined;
}

/** A session whose working directory is a `pr-<n>` worktree, the folder `claude --worktree "#<n>"` creates. */
export interface IReviewSession extends IClaudeSession {
  clonePath: string;
  worktreePath: string;
  prNumber: number;
}

const UNKNOWN_STATUS = "unknown";
// a sub-folder of the worktree still counts: nothing guarantees the file's cwd stays at the worktree root
const REVIEW_WORKTREE_PATTERN = /^((.*)[/\\]\.claude[/\\]worktrees[/\\]pr-(\d+))(?:[/\\].*)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** undefined for anything that is not a usable session of this machine (`platform` is `process.platform`). */
export function parseSession(raw: unknown, platform: string): IClaudeSession | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const { pid, cwd, pidDomain } = raw;
  const hasIdentity = typeof pid === "number" && Number.isInteger(pid) && typeof cwd === "string";
  // a session directory mounted from another machine (dev container, NFS home) names pids of a foreign process table
  const isForeignPidDomain = typeof pidDomain === "string" && pidDomain !== platform;
  if (!hasIdentity || isForeignPidDomain) {
    return undefined;
  }
  return {
    pid,
    cwd,
    status: optionalString(raw.status) ?? UNKNOWN_STATUS,
    statusUpdatedAt: optionalNumber(raw.statusUpdatedAt),
    startedAt: optionalNumber(raw.startedAt),
    procStart: optionalString(raw.procStart),
  };
}

/** undefined when the session does not run in a `pr-<n>` worktree. */
export function toReviewSession(session: IClaudeSession): IReviewSession | undefined {
  const match = REVIEW_WORKTREE_PATTERN.exec(session.cwd);
  if (!match) {
    return undefined;
  }
  const [, worktreePath, clonePath, prNumber] = match;
  return { ...session, clonePath, worktreePath, prNumber: Number(prNumber) };
}
