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

/** A review terminal of this window, recognised by the name `startClaudeReview` gave it. */
export interface IReviewTerminal {
  /** stable for the life of the terminal, minted by the extension */
  key: string;
  repo: string;
  prNumber: number;
  /** undefined until VSCode reports the shell's pid */
  shellPid: number | undefined;
  /** the folder the terminal was opened in: the local clone */
  cwd: string | undefined;
}

export interface IProcessInfo {
  pid: number;
  ppid: number;
  /** `lstart` as ps prints it under TZ=UTC */
  startedAt: string;
}

export type ProcessTable = ReadonlyMap<number, IProcessInfo>;

// a shim, `script`, `sudo` or a nested shell can sit between the terminal's shell and claude
const MAX_ANCESTOR_DEPTH = 8;
const WINDOWS_PLATFORM = "win32";

function collapseSpaces(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * True when the session's pid is still the process that wrote the file: a stale file left by a crash must not
 * borrow the identity of whatever reused its pid. An unreadable process table (`undefined`) proves nothing, so
 * the session is kept.
 */
export function isSameProcess(session: IClaudeSession, processTable: ProcessTable | undefined): boolean {
  if (processTable === undefined) {
    return true;
  }
  const running = processTable.get(session.pid);
  if (running === undefined) {
    return false;
  }
  const hasNoStartTime = session.procStart === undefined;
  return hasNoStartTime || collapseSpaces(running.startedAt) === collapseSpaces(session.procStart ?? "");
}

function findByAncestry(session: IReviewSession, terminals: readonly IReviewTerminal[], processTable: ProcessTable): IReviewTerminal | undefined {
  let ancestorPid = processTable.get(session.pid)?.ppid;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && ancestorPid !== undefined; depth += 1) {
    const shellPid = ancestorPid;
    const owner = terminals.find((terminal) => terminal.shellPid === shellPid);
    if (owner) {
      return owner;
    }
    ancestorPid = processTable.get(shellPid)?.ppid;
  }
  return undefined;
}

function toComparableFolder(folder: string, platform: string): string {
  const withoutTrailingSeparator = folder.replace(/[/\\]+$/, "");
  return platform === WINDOWS_PLATFORM ? withoutTrailingSeparator.replace(/\\/g, "/").toLowerCase() : withoutTrailingSeparator;
}

function findByFolder(session: IReviewSession, terminals: readonly IReviewTerminal[], platform: string): IReviewTerminal | undefined {
  const clone = toComparableFolder(session.clonePath, platform);
  const candidates = terminals.filter(
    (terminal) => terminal.prNumber === session.prNumber && terminal.cwd !== undefined && toComparableFolder(terminal.cwd, platform) === clone,
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * The review terminal a session runs in. With a process table the answer comes from ancestry alone — a session
 * in another window must never be pinned on a same-PR terminal here. Without one (Windows, a ps that failed)
 * the only terminal opened in the session's clone for the same PR is taken.
 */
export function findOwningTerminal(
  session: IReviewSession,
  terminals: readonly IReviewTerminal[],
  processTable: ProcessTable | undefined,
  platform: string,
): IReviewTerminal | undefined {
  return processTable ? findByAncestry(session, terminals, processTable) : findByFolder(session, terminals, platform);
}
