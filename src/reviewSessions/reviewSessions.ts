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
 * borrow the identity of whatever reused its pid. Without a process table (`undefined`: Windows, a ps that
 * failed) only `isProcessAlive` is left: it drops the file of a dead process, not one whose pid was reused.
 */
export function isSameProcess(session: IClaudeSession, processTable: ProcessTable | undefined, isProcessAlive: (pid: number) => boolean): boolean {
  if (processTable === undefined) {
    return isProcessAlive(session.pid);
  }
  const running = processTable.get(session.pid);
  if (running === undefined) {
    return false;
  }
  const hasNoStartTime = session.procStart === undefined;
  return hasNoStartTime || collapseSpaces(running.startedAt) === collapseSpaces(session.procStart ?? "");
}

/** A session's terminal, and how many processes up from the session its shell is (0 when matched by folder). */
interface ITerminalOwnership {
  terminal: IReviewTerminal;
  depth: number;
}

function findByAncestry(session: IReviewSession, terminals: readonly IReviewTerminal[], processTable: ProcessTable): ITerminalOwnership | undefined {
  let ancestorPid = processTable.get(session.pid)?.ppid;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && ancestorPid !== undefined; depth += 1) {
    const shellPid = ancestorPid;
    const terminal = terminals.find((candidate) => candidate.shellPid === shellPid);
    if (terminal) {
      return { terminal, depth };
    }
    ancestorPid = processTable.get(shellPid)?.ppid;
  }
  return undefined;
}

function toComparableFolder(folder: string, platform: string): string {
  const withoutTrailingSeparator = folder.replace(/[/\\]+$/, "");
  return platform === WINDOWS_PLATFORM ? withoutTrailingSeparator.replace(/\\/g, "/").toLowerCase() : withoutTrailingSeparator;
}

function findByFolder(session: IReviewSession, terminals: readonly IReviewTerminal[], platform: string): ITerminalOwnership | undefined {
  const clone = toComparableFolder(session.clonePath, platform);
  const candidates = terminals.filter(
    (terminal) => terminal.prNumber === session.prNumber && terminal.cwd !== undefined && toComparableFolder(terminal.cwd, platform) === clone,
  );
  return candidates.length === 1 ? { terminal: candidates[0], depth: 0 } : undefined;
}

function findOwnership(
  session: IReviewSession,
  terminals: readonly IReviewTerminal[],
  processTable: ProcessTable | undefined,
  platform: string,
): ITerminalOwnership | undefined {
  return processTable ? findByAncestry(session, terminals, processTable) : findByFolder(session, terminals, platform);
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
  return findOwnership(session, terminals, processTable, platform)?.terminal;
}

/**
 * True for a Claude started below a review session of the same worktree (a hook or a plugin running `claude -p`):
 * it registers a session too, and is not a review of its own. Only ancestry can tell, so never without a process table.
 */
function isHelperSession(session: IReviewSession, worktreeByPid: ReadonlyMap<number, string>, processTable: ProcessTable | undefined): boolean {
  let ancestorPid = processTable?.get(session.pid)?.ppid;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && ancestorPid !== undefined; depth += 1) {
    if (worktreeByPid.get(ancestorPid) === session.worktreePath) {
      return true;
    }
    ancestorPid = processTable?.get(ancestorPid)?.ppid;
  }
  return false;
}

/** One line of the review overview. `key` stays inside the extension: the webview only ever sees a token minted for it. */
export interface IReviewOverviewRow {
  key: string;
  /** "terminal": a review shell of this window. "session": a live review session with no terminal here. */
  group: "terminal" | "session";
  label: string;
  /** the PR title, or why the row cannot be opened */
  detail: string | undefined;
  status: string;
  statusSince: number | undefined;
  worktreePath: string | undefined;
  isFocusable: boolean;
}

export interface IOverviewInput {
  terminals: readonly IReviewTerminal[];
  sessions: readonly IReviewSession[];
  processTable: ProcessTable | undefined;
  platform: string;
  /** whether a pid names a running process; only asked when there is no process table */
  isProcessAlive(pid: number): boolean;
  /** the last poll snapshot, only read for titles */
  prs: ReadonlyArray<{ repo: string; number: number; title: string }>;
}

export const NO_SESSION_STATUS = "no session";
const ELSEWHERE_DETAIL = "not launched from this window";
const HOSTED_DETAIL = "running in the terminal of another review";
const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

function defaultWorktreePath(terminal: IReviewTerminal, platform: string): string | undefined {
  if (terminal.cwd === undefined) {
    return undefined;
  }
  const separator = platform === WINDOWS_PLATFORM ? "\\" : "/";
  return [terminal.cwd.replace(/[/\\]+$/, ""), ".claude", "worktrees", `pr-${terminal.prNumber}`].join(separator);
}

function toTerminalRow(terminal: IReviewTerminal, session: IReviewSession | undefined, input: IOverviewInput): IReviewOverviewRow {
  const repo = terminal.repo.toLowerCase();
  const pr = input.prs.find((candidate) => candidate.number === terminal.prNumber && candidate.repo.toLowerCase() === repo);
  return {
    key: terminal.key,
    group: "terminal",
    label: `${terminal.repo} #${terminal.prNumber}`,
    detail: pr?.title,
    status: session?.status ?? NO_SESSION_STATUS,
    statusSince: session?.statusUpdatedAt,
    worktreePath: session?.worktreePath ?? defaultWorktreePath(terminal, input.platform),
    isFocusable: true,
  };
}

function toSessionRow(session: IReviewSession, detail: string): IReviewOverviewRow {
  const cloneFolder = session.clonePath.split(/[/\\]/).pop() ?? session.clonePath;
  return {
    key: `session:${session.pid}`,
    group: "session",
    // the folder name, never a repository or a PR title: nothing proves a hand-made pr-<n> worktree is that pull request
    label: `${cloneFolder} pr-${session.prNumber}`,
    detail,
    status: session.status,
    statusSince: session.statusUpdatedAt,
    worktreePath: session.worktreePath,
    isFocusable: false,
  };
}

/** Review terminals of this window first, each with its session's status, then the live review sessions that run elsewhere. */
export function buildOverviewRows(input: IOverviewInput): IReviewOverviewRow[] {
  const { terminals, processTable, platform } = input;
  const runningSessions = input.sessions.filter((session) => isSameProcess(session, processTable, input.isProcessAlive));
  const worktreeByPid = new Map(runningSessions.map((session) => [session.pid, session.worktreePath]));
  const liveSessions = runningSessions
    .filter((session) => !isHelperSession(session, worktreeByPid, processTable))
    .sort((first, second) => (first.startedAt ?? 0) - (second.startedAt ?? 0));
  const closestByTerminalKey = new Map<string, { session: IReviewSession; depth: number }>();
  const sessionRows: IReviewOverviewRow[] = [];
  for (const session of liveSessions) {
    const ownership = findOwnership(session, terminals, processTable, platform);
    if (ownership === undefined) {
      sessionRows.push(toSessionRow(session, ELSEWHERE_DETAIL));
      continue;
    }
    // Ancestry says where a session runs, not what it reviews: a review of another pull request started in a
    // review terminal (by hand, or from inside its session) keeps a row of its own. Only the PR number is
    // compared: the same number in another clone would still pass.
    const isReviewOfTerminal = ownership.terminal.prNumber === session.prNumber;
    if (!isReviewOfTerminal) {
      sessionRows.push(toSessionRow(session, HOSTED_DETAIL));
      continue;
    }
    // The session closest to the shell is the review itself: a Claude started below it (a hook or a plugin
    // running `claude -p` in the worktree) registers a session too. Sorted by start time, so at the same
    // distance the newest wins — except without a process table, where every folder match has the same
    // distance and the helper is the newer one: there the oldest stays.
    const closest = closestByTerminalKey.get(ownership.terminal.key);
    const isCloser = closest !== undefined && ownership.depth < closest.depth;
    const isNewerAtSameDistance = closest !== undefined && ownership.depth === closest.depth && processTable !== undefined;
    if (closest === undefined || isCloser || isNewerAtSameDistance) {
      closestByTerminalKey.set(ownership.terminal.key, { session, depth: ownership.depth });
    }
  }
  const terminalRows = terminals
    .map((terminal) => toTerminalRow(terminal, closestByTerminalKey.get(terminal.key)?.session, input))
    .sort((first, second) => first.label.localeCompare(second.label));
  return [...terminalRows, ...sessionRows.sort((first, second) => first.label.localeCompare(second.label))];
}

/** "<1m", "12m", "3h", "2d" — how long ago `since` was; "" without a timestamp. */
export function formatAge(since: number | undefined, now: number): string {
  if (since === undefined) {
    return "";
  }
  const minutes = Math.floor(Math.max(0, now - since) / MINUTE_MS);
  if (minutes < 1) {
    return "<1m";
  }
  if (minutes < MINUTES_PER_HOUR) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return hours < HOURS_PER_DAY ? `${hours}h` : `${Math.floor(hours / HOURS_PER_DAY)}d`;
}
